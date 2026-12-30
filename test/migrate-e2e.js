/* 既存データの移行 E2E（実Chromium）。
   M1. 本番で使われていた v2.2.0 のアプリ本体（git の履歴から取り出す）でデータ・領収書画像・設定を作り、
       同じアドレスで最新版に更新しても、すべてそのまま読めて編集・保存できる（実際の公開と同じ流れ。Service Worker の更新を含む）
   M4. 公開前の版（develop）で作ったまとめ取り込みの新しい項目（txIds・shot・shotRes・payeeAlt・返金）を、
       本番 v2.14.2 に戻しても読めて、画面がすべて開き、旧版で編集しても新しい項目が消えない（公開後に戻す場合の安全確認）
   M5. PRIVATE STUDIO 用の書き出し（K-41）を公開した後に本番 v2.15.0 へ戻しても、取引・遠征・書き出しの控えが残り、旧版で作った暗号化バックアップにも控えが入る。
       もう一度新しい版にすると、旧版の間に消した費用も 0円で書き出せる
   M6〜M9. v2.15.0／v2.17.0／v2.18.0／v2.19.0 からの更新・戻し・再更新で、保存した内容が1件も変わらない（同期の開始前）
   M2. 最初期（DB version 2）の形のデータベースからでも、データを消さずに現行の形へ移行できる
   実行: node test/migrate-e2e.js   （M1 は git が使えない環境では省略して表示する） */
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const { execSync } = require('child_process');
const PORT = +process.env.MIGRATE_E2E_PORT || 8778, BASE = `http://localhost:${PORT}/keihi-app/`;
const ROOT_NEW = path.join(__dirname, '..');
const OLD_COMMIT = '1fd060b'; // 本番 v2.2.0（2026-12-02 時点の main）
const PROD_COMMIT = '7d9d2e6'; // 本番 v2.14.2（2026-12-16 公開）。公開後に戻す先
const V2170_COMMIT = '4cb6e4f'; // 本番 v2.17.0（2026-12-23 公開）
const V2180_COMMIT = 'd8e5e1b'; // v2.18.0（2026-12-28 公開予定）
const V2190_COMMIT = '0c7f8c6'; // v2.19.0（PR 45 の公開用）。v2.20.0 の公開の前の版・戻す先
const V2150_COMMIT = '9441bcb'; // 本番 v2.15.0（2026-12-22 公開。書き出しの機能を含まない）
const results = [];
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 10).join('\n     ')); }
}
/* 配信するフォルダを途中で切り替えられる静的サーバー（＝新しい版の公開を再現） */
let root = ROOT_NEW;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (!p.startsWith('/keihi-app/')) { res.writeHead(404); return res.end(); }
  p = p.slice('/keihi-app/'.length) || 'index.html';
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
});

(async () => {
  await new Promise(r => server.listen(PORT, r));
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

  let oldDir = null;
  try {
    oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v220-'));
    execSync(`git archive ${OLD_COMMIT} index.html manifest.json service-worker.js js vendor | tar -x -C "${oldDir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { oldDir = null; console.log('（git の履歴から v2.2.0 を取り出せないため M1 を省略します: ' + String(e.message).split('\n')[0] + '）'); }

  if (oldDir) await step('M1. 本番 v2.2.0 で作った取引・領収書画像・遠征・設定・端末の記憶が、同じURLで最新版に更新しても消えずに読めて、編集・保存・オフライン起動でき、v2.2.0 に戻しても読める', async () => {
    root = oldDir;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    const oldVer = await page.evaluate(() => APP_VERSION);
    // 旧版でデータを作る（旧版自身の保存処理を使う）
    const made = await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 120; c.height = 160; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 120, 160); g.fillStyle = '#000'; g.fillText('2026/11/20 ¥1,980', 5, 50);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const ref = await Store.saveImage('mig-rc1', blob);
      Store.put('rc', Object.assign({ id: 'mig-rc1', status: 'done', name: 'old.png', size: blob.size, txId: 'mig-t1' }, ref));
      Store.put('misc', { id: 'mig-trip', _t: 'trip', name: '移行テスト遠征', start: '2026-11-18', end: '2026-11-22', country: 'フランス' });
      Store.put('tx', { id: 'mig-t1', kind: 'exp', date: '2026-11-20', amount: 1980, cur: 'JPY', rate: 1, jpy: 1980, payee: '移行テスト商店', cat: '食費', method: '現金', burden: 'self', tax: 'review', taxRatio: 100, tripId: 'mig-trip', receiptIds: ['mig-rc1'] });
      Store.put('tx', { id: 'mig-t2', kind: 'exp', date: '2026-11-21', amount: 25.5, cur: 'EUR', rate: 160, jpy: 4080, payee: 'Café Migration', cat: '食費', method: 'クレジットカード', burden: 'adv_company', tax: 'review', settle: { status: 'unfiled' }, tripId: 'mig-trip', receiptIds: [] });
      Store.put('tx', { id: 'mig-t3', kind: 'inc', date: '2026-11-10', amount: 50000, cur: 'JPY', rate: 1, jpy: 50000, payee: '移行テスト講演', cat: '講演', payStatus: 'unpaid', tax: 'review', receiptIds: [] });
      Store.put('tx', { id: 'mig-del', kind: 'exp', date: '2026-11-01', amount: 100, cur: 'JPY', rate: 1, jpy: 100, payee: 'ごみ箱の取引', cat: '食費', burden: 'self', tax: 'review', receiptIds: [], del: new Date().toISOString() });
      Store.saveSettings({ company: '移行テスト会社', currencies: [...new Set(Store.st.settings.currencies.concat(['EUR']))] });
      localStorage.setItem('kh_last', JSON.stringify({ method: '現金' }));
      await new Promise(r => setTimeout(r, 800)); // IndexedDB への書き込み完了を待つ
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { size: blob.size, head: Array.from(bytes.slice(0, 16)), txs: Store.txs().length, uid: localStorage.getItem('kh_user_id') };
    });
    // Service Worker が旧版を保存し終えるまで待つ
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});

    // ---- 新しい版を公開（配信フォルダを最新版に切り替え）→ 利用者がアプリを開き直す ----
    root = ROOT_NEW;
    const end = Date.now() + 90000;
    let ver = oldVer;
    while (Date.now() < end) {
      try {
        await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
        await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
        await page.waitForTimeout(1500);
        if (await page.locator('#update-now').count()) { await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 }).catch(() => {}), page.click('#update-now')]); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 }); }
        ver = await page.evaluate(() => APP_VERSION);
        if (ver !== oldVer) break;
      } catch (e) { /* 切り替え中の再読み込みは失敗することがある */ }
    }
    const newVer = require(path.join(ROOT_NEW, 'package.json')).version;
    assert.strictEqual(ver, newVer, '最新版に切り替わらない（' + oldVer + ' のまま）');
    const after = await page.evaluate(async () => {
      const t1 = Store.st.tx.get('mig-t1'), t2 = Store.st.tx.get('mig-t2'), rc = Store.st.rc.get('mig-rc1');
      const blob = await Store.imageBlob(rc); const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : null;
      return { txs: Store.txs().length, t1: t1 && [t1.payee, t1.amount, t1.tripId, t1.receiptIds.join()], t2: t2 && [t2.cur, t2.amount, t2.rate, t2.jpy, t2.burden], inc: !!Store.st.tx.get('mig-t3'),
        trashed: !!(Store.st.tx.get('mig-del') || {}).del, trip: (Store.st.misc.get('mig-trip') || {}).name, size: blob && blob.size, head: bytes && Array.from(bytes.slice(0, 16)),
        company: Store.st.settings.company, last: localStorage.getItem('kh_last'), uid: localStorage.getItem('kh_user_id') };
    });
    assert.strictEqual(after.txs, made.txs, '取引の件数が変わった');
    assert.deepStrictEqual(after.t1, ['移行テスト商店', 1980, 'mig-trip', 'mig-rc1']);
    assert.deepStrictEqual(after.t2, ['EUR', 25.5, 160, 4080, 'adv_company']);
    assert.ok(after.inc && after.trashed, '収入・ごみ箱の取引が失われた');
    assert.strictEqual(after.trip, '移行テスト遠征');
    assert.strictEqual(after.size, made.size, '領収書画像のサイズが変わった'); assert.deepStrictEqual(after.head, made.head, '領収書画像の中身が変わった');
    assert.strictEqual(after.company, '移行テスト会社'); assert.ok(/現金/.test(after.last || ''), '端末の記憶（前回の支払方法）が消えた');
    assert.strictEqual(after.uid, made.uid, '端末のIDが変わった');
    // 最新版で旧データを開いて編集・保存できる
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('mig-t2'))); await page.waitForSelector('#f-cur');
    assert.strictEqual(await page.evaluate(() => document.querySelector('#f-cur').value), 'EUR');
    await page.locator('#f-cat .pick-btn[data-v]', { hasText: '交通費' }).first().click();
    await page.click('#tx-save'); await page.waitForTimeout(500);
    assert.deepStrictEqual(await page.evaluate(() => { const t = Store.st.tx.get('mig-t2'); return [t.cat, t.cur, t.amount]; }), ['交通費', 'EUR', 25.5]);
    for (const h of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'tax', 'export']) { await page.evaluate(x => { location.hash = x; }, h); await page.waitForTimeout(200); }
    // 最新版のままオフラインで起動でき、データが見える
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'load' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    assert.strictEqual(await page.evaluate(() => APP_VERSION), newVer);
    assert.strictEqual(await page.evaluate(() => Store.txs().length), made.txs);
    await ctx.setOffline(false);
    assert.deepStrictEqual(errors, [], '画面エラー: ' + errors.join(' / '));

    // ---- 復旧手段の確認: 公開した版を取り消して v2.2.0 に戻しても（git revert）、最新版で作ったデータごと旧版で開ける ----
    await page.evaluate(async () => { Store.put('tx', { id: 'mig-new', kind: 'exp', date: '2026-12-01', amount: 300, cur: 'JPY', rate: 1, jpy: 300, payee: '最新版で追加', cat: '食費', method: '現金', burden: 'self', tax: 'review', receiptIds: [] }); await Store.written('mig-new'); });
    root = oldDir;
    const end2 = Date.now() + 90000; ver = newVer;
    while (Date.now() < end2) {
      try {
        await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
        await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
        await page.waitForTimeout(1500);
        ver = await page.evaluate(() => APP_VERSION);
        if (ver === oldVer) break;
      } catch (e) { }
    }
    assert.strictEqual(ver, oldVer, '旧版に戻らない');
    // v2.14.1〜 は戻す版も自動で適用される（読み込み直しの直後はデータの読み込みが終わっていないことがあるので待つ）
    await page.waitForFunction(() => typeof Store !== 'undefined' && Store.st && Store.st.tx && Store.st.tx.get('mig-t2'), null, { timeout: 30000 });
    const back = await page.evaluate(async () => { const rc = Store.st.rc.get('mig-rc1'); const b = await Store.imageBlob(rc);
      return { n: Store.txs().length, added: (Store.st.tx.get('mig-new') || {}).payee, cat: Store.st.tx.get('mig-t2').cat, size: b && b.size }; });
    assert.deepStrictEqual(back, { n: made.txs + 1, added: '最新版で追加', cat: '交通費', size: made.size }, '旧版に戻したときにデータが読めない');
    root = ROOT_NEW;
    await ctx.close();
  });


  /* 公開後に不具合が出て本番 v2.14.2 に戻した場合でも、新しい版で作ったデータが読めて壊れないこと */
  let prodDir = null;
  try {
    prodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-prod-'));
    execSync(`git archive ${PROD_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${prodDir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { prodDir = null; console.log('（git の履歴から v2.14.2 を取り出せないため M4 を省略します: ' + String(e.message).split('\n')[0] + '）'); }
  if (prodDir) await step('M4. 新しい版のまとめ取り込みのデータ（txIds・shot・shotRes・payeeAlt・返金）を本番 v2.14.2 に戻しても読めて、全画面が開き、旧版で編集しても新しい項目が消えない', async () => {
    root = ROOT_NEW;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    const newVer = await page.evaluate(() => APP_VERSION);
    const made = await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 120; c.height = 160; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 120, 160);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const ref = await Store.saveImage('m4-rc', blob);
      const at = new Date().toISOString();
      Store.put('rc', Object.assign({ id: 'm4-rc', status: 'done', name: 'shot.png', size: blob.size, txId: 'm4-t1', txIds: ['m4-t1', 'm4-t2'], shot: { sess: 'M1', at },
        shotRes: { at, via: 'chatgpt', docType: 'wallet', entries: [{ date: '2026-12-10', time: '12:30', payee: '星巴克', alts: ['Starbucks'], amount: 38, cur: 'CNY' }] } }, ref));
      Store.put('tx', { id: 'm4-t1', kind: 'exp', date: '2026-12-10', time: '12:30', amount: 38, cur: 'CNY', rate: 21, jpy: 798, payee: '星巴克', payeeAlt: ['Starbucks'], cat: '食費', method: 'Alipay', burden: 'self', tax: 'review',
        src: 'shots', importId: 'M1', receiptIds: ['m4-rc'], refunds: [{ date: '2026-12-11', jpy: 200, at, imp: 'M1', line: 'r1' }], refundJpy: 200 });
      Store.put('tx', { id: 'm4-t2', kind: 'exp', date: '2026-12-10', amount: 12, cur: 'CNY', rate: 21, jpy: 252, payee: '全家', payeeAlt: ['FamilyMart'], cat: '食費', burden: 'self', tax: 'review', src: 'shots', importId: 'M1', receiptIds: ['m4-rc'] });
      await Store.written('m4-t2'); await Store.written('m4-rc');
      return { txs: Store.txs().length, size: blob.size };
    });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});
    // ---- 本番 v2.14.2 に戻す（git revert で公開を取り消したのと同じ）----
    root = prodDir;
    let ver = newVer; const end = Date.now() + 90000;
    while (Date.now() < end) {
      try {
        await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
        await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
        await page.waitForTimeout(1500);
        ver = await page.evaluate(() => APP_VERSION);
        if (ver === '2.14.2') break;
      } catch (e) { }
    }
    assert.strictEqual(ver, '2.14.2', '本番の版に戻らない');
    await page.waitForFunction(() => typeof Store !== 'undefined' && Store.st && Store.st.tx && Store.st.tx.get('m4-t1'), null, { timeout: 30000 });
    const old = await page.evaluate(async () => { const rc = Store.st.rc.get('m4-rc'); const b = await Store.imageBlob(rc); const t = Store.st.tx.get('m4-t1');
      return { n: Store.txs().length, size: b && b.size, eff: Calc.eff ? Calc.eff(t) : null }; });
    assert.strictEqual(old.n, made.txs, '旧版で取引の件数が変わった');
    assert.strictEqual(old.size, made.size, '旧版で画像が読めない');
    for (const h of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'tax', 'export', 'config']) { await page.evaluate(x => { location.hash = x; }, h); await page.waitForTimeout(250); }
    // 旧版で開いて編集・保存（新しい項目を知らない入力画面でも消さない）
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('m4-t1'))); await page.waitForSelector('#f-cur');
    await page.locator('#f-cat .pick-btn[data-v]', { hasText: '交通費' }).first().click();
    await page.click('#tx-save'); await page.waitForTimeout(500);
    await page.evaluate(() => Store.written('m4-t1'));
    // ---- もう一度新しい版を公開 ----
    root = ROOT_NEW; ver = '2.14.2'; const end2 = Date.now() + 90000;
    while (Date.now() < end2) {
      try {
        await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
        await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
        await page.waitForTimeout(1500);
        ver = await page.evaluate(() => APP_VERSION);
        if (ver === newVer) break;
      } catch (e) { }
    }
    assert.strictEqual(ver, newVer, '新しい版に戻らない');
    await page.waitForFunction(() => typeof Store !== 'undefined' && Store.st && Store.st.tx && Store.st.tx.get('m4-t1'), null, { timeout: 30000 });
    const back = await page.evaluate(() => { const t = Store.st.tx.get('m4-t1'), rc = Store.st.rc.get('m4-rc');
      return { cat: t.cat, alt: (t.payeeAlt || []).join(), refund: t.refundJpy, refunds: (t.refunds || []).length, src: t.src, txIds: (rc.txIds || []).join(), shot: !!rc.shot, res: !!rc.shotRes, n: Store.txs().length }; });
    assert.deepStrictEqual(back, { cat: '交通費', alt: 'Starbucks', refund: 200, refunds: 1, src: 'shots', txIds: 'm4-t1,m4-t2', shot: true, res: true, n: made.txs }, '旧版での編集で新しい項目が消えた');
    const pe = errors.filter(e => !/Failed to fetch|NetworkError|Load failed/.test(e));
    assert.deepStrictEqual(pe, [], '画面エラー: ' + pe.join(' / '));
    await ctx.close();
  });

  let v2150Dir = null;
  try {
    v2150Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v2150-'));
    execSync(`git archive ${V2150_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${v2150Dir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { v2150Dir = null; console.log('（git の履歴から v2.15.0 を取り出せないため M5 を省略します: ' + String(e.message).split('\n')[0] + '）'); }
  let v2170Dir = null;
  try {
    v2170Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v2170-'));
    execSync(`git archive ${V2170_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${v2170Dir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { v2170Dir = null; console.log('（git の履歴から v2.17.0 を取り出せないため M7 を省略します: ' + String(e.message).split('\n')[0] + '）'); }
  let v2180Dir = null;
  try {
    v2180Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v2180-'));
    execSync(`git archive ${V2180_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${v2180Dir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { v2180Dir = null; console.log('（git の履歴から v2.18.0 を取り出せないため M8 を省略します: ' + String(e.message).split('\n')[0] + '）'); }
  let v2190Dir = null;
  try {
    v2190Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v2190-'));
    execSync(`git archive ${V2190_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${v2190Dir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { v2190Dir = null; console.log('（git の履歴から v2.19.0 を取り出せないため M9 を省略します: ' + String(e.message).split('\n')[0] + '）'); }
  if (v2150Dir) await step('M5. PRIVATE STUDIO 用に書き出した後に本番 v2.15.0 へ戻しても、取引・遠征・控えが残り、旧版のバックアップにも入り、新しい版に戻すと旧版の間に消した費用も 0円で書き出せる', async () => {
    root = ROOT_NEW;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    /* 配信する版を切り替え、端末が自動で切り替わるのを待つ */
    const swap = async (dir, has) => {
      root = dir; const end = Date.now() + 90000; let now = !has;
      while (Date.now() < end && now !== has) {
        try {
          await page.reload({ waitUntil: 'networkidle' }); await ready();
          await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
          await page.waitForTimeout(1500); now = await page.evaluate(() => typeof StudioExport !== 'undefined');
        } catch (e) { }
      }
      assert.strictEqual(now, has, '版が切り替わらない'); await page.waitForFunction(() => Store.st && Store.st.tx && Store.st.tx.get('m5-1'), null, { timeout: 30000 });
    };
    const snap = () => page.evaluate(() => JSON.stringify([Store.txs(), Store.all('trip'), Store.all('stexp')].map(a => a.slice().sort((x, y) => x.id < y.id ? -1 : 1))));
    const exportNow = async () => {
      await page.evaluate(() => { Sheet.closeAll(); location.hash = '#export'; }); await page.click('#ex-studio'); await page.click('#st-type [data-v=all]');
      const [d] = await Promise.all([page.waitForEvent('download'), page.click('#st-go')]); await page.waitForSelector('#st-done'); const f = await d.path();
      return Object.fromEntries(JSON.parse(fs.readFileSync(f, 'utf8')).costs.map(c => [c.id, c.amount_yen]));
    };
    await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
    await page.evaluate(async () => {
      Store.put('misc', { id: 'm5-trip', _t: 'trip', name: 'テスト大会', kind: '大会', start: '2026-05-01', end: '2026-05-03' });
      for (const [id, y] of [['m5-1', 1000], ['m5-2', 2000]]) Store.put('tx', { id, kind: 'exp', tripId: 'm5-trip', date: '2026-05-01', cat: '宿泊費', cur: 'JPY', amount: y, rate: 1, jpy: y, payee: 'テスト', burden: 'self', tax: 'review', receiptIds: [] });
      await Store.flush();
    });
    assert.deepStrictEqual(await exportNow(), { 'm5-1': 1000, 'm5-2': 2000 });
    const before = await snap(); assert.ok(/stexp/.test(before));
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});
    await swap(v2150Dir, false);
    assert.strictEqual(await snap(), before, '戻した版でデータが変わった');
    for (const h of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'tax', 'export', 'config']) { await page.evaluate(x => { location.hash = x; }, h); await page.waitForTimeout(250); }
    const files = await page.evaluate(async () => {
      Store.hardDelete('tx', 'm5-2'); await Store.flush(); const out = [];
      await Backup.create('test-password-1', { onPart: async ({ blob, name }) => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); out.push({ name, b64: btoa(s) }); } });
      return out;
    });
    await swap(ROOT_NEW, true);
    assert.deepStrictEqual(await exportNow(), { 'm5-1': 1000, 'm5-2': 0 });
    assert.deepStrictEqual(errors.filter(e => !/Failed to fetch|NetworkError|Load failed/.test(e)), []);
    await ctx.close();
    // 旧版で作ったバックアップを、別の端末（新しい版）に復元しても控えが引き継がれる
    const ctx2 = await browser.newContext(), p2 = await ctx2.newPage(); await p2.goto(BASE, { waitUntil: 'networkidle' }); await p2.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await p2.evaluate(async files => { const r = await Backup.restore(files.map(f => new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name)), 'test-password-1'); if (r.apply) await r.apply(); await Store.flush(); }, files);
    assert.strictEqual(await p2.evaluate(() => StudioCore.readLedger(Store.all('stexp')).last.size), 2);
    await ctx2.close();
  });

  for (const [name, oldDir, oldVer] of [['M6', v2150Dir, '2.15.0'], ['M7', v2170Dir, '2.17.0'], ['M8', v2180Dir, '2.18.0'], ['M9', v2190Dir, '2.19.0']]) if (oldDir) await step(`${name}. 公開の予行：本番 v${oldVer} の端末が新しい版に更新され、すべての記録・画像・設定・バックアップの記録が1件も変わらない。同期を始める前なら、v${oldVer} に戻しても、もう一度更新しても失われない`, async () => {
    root = oldDir;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
    const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    const newVer = /APP_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT_NEW, 'js/core.js'), 'utf8'))[1];
    /* 保存されている内容を IndexedDB から直接読む（画像は中身のハッシュ） */
    const dump = () => page.evaluate(async () => {
      const out = {};
      for (const s of ['tx', 'rc', 'misc', 'syncQueue']) out[s] = (await DB.getAll(s)).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
      out.images = [];
      for (const r of (await DB.getAll('images')).filter(r => !String(r.id).startsWith('thumb:'))) out.images.push([r.id, r.blob.type, [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.blob.arrayBuffer()))].join()]);
      out.local = ['kh_user_id', 'kh_last', 'kh_ai_cfg', 'kh_ai_batches', 'kh_backup_status'].map(k => localStorage.getItem(k));
      return JSON.stringify(out);
    });
    const swap = async (dir, ver) => {
      root = dir; const end = Date.now() + 60000; let v = '';
      while (Date.now() < end && v !== ver) {
        try { await page.reload({ waitUntil: 'networkidle' }); await ready(); await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {}); await page.waitForTimeout(1200); v = await page.evaluate(() => APP_VERSION); } catch (e) { /* 切り替えの途中 */ }
      }
      assert.strictEqual(v, ver, '版が切り替わらない'); await page.waitForFunction(() => Store.st && Store.st.status === 'ready', null, { timeout: 20000 });
    };
    const same = (a, b, msg) => { if (a === b) return; let i = 0; while (a[i] === b[i]) i++; assert.fail(msg + '：' + a.slice(Math.max(0, i - 150), i + 120) + '\n  ← 前：' + b.slice(Math.max(0, i - 60), i + 120)); };
    const visit = async () => { for (const x of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'projects', 'tax', 'export', 'config', 'trash', 'more']) { await page.evaluate(h => { location.hash = h; }, x); await page.waitForTimeout(150); } };
    await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
    await page.evaluate(async () => {
      const png = async t => { const c = document.createElement('canvas'); c.width = 200; c.height = 120; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 200, 120); g.fillStyle = '#000'; g.fillText(t, 5, 50); return new Promise(r => c.toBlob(r, 'image/png')); };
      Store.put('misc', { id: 'm6-trip', _t: 'trip', name: '架空オープン', kind: '大会', start: '2026-12-01', end: '2026-12-03', country: '香港', ...(/^2\.19/.test(APP_VERSION) ? { fencingId: 'f1', fencingAt: '2026-12-31T00:00:00.000Z' } : {}) }); // v2.19.0 では MY FENCING の大会と結び付いている
      for (let i = 0; i < 30; i++) {
        const b = i % 5 ? await png('2026/12/01 No.' + i) : new Blob(['%PDF-1.4\n% ' + i], { type: 'application/pdf' });
        Store.put('rc', Object.assign({ id: 'm6-rc' + i, status: 'done', name: 'r' + i, size: b.size, txId: 'm6-t' + i }, await Store.saveImage('m6-rc' + i, b)));
        Store.put('tx', { id: 'm6-t' + i, kind: 'exp', date: '2026-12-01', amount: 1000 + i, cur: i % 3 ? 'JPY' : 'HKD', rate: i % 3 ? 1 : 19.5, jpy: i % 3 ? 1000 + i : Math.round((1000 + i) * 19.5), payee: '架空の店' + i, cat: '独自カテゴリー', method: '架空カード', card: 'c1', burden: 'self', tax: 'review', tripId: 'm6-trip', receiptIds: ['m6-rc' + i] });
      }
      Store.put('tx', Object.assign({}, Store.st.tx.get('m6-t1'), { payStatus: 'unpaid', dueDate: '2026-12-31', bill: { doc: 'invoice', stage: 'deposit' } }));
      Store.trash('tx', 'm6-t2');
      const S = Store.st.settings; Store.saveSettings({ expCats: S.expCats.concat([{ name: '独自カテゴリー', sport: true }]), cards: [{ id: 'c1', name: '架空カード', last4: '1234' }], cardAlias: { a: 'b' }, cardFps: { f1: 1 }, payeeLearned: { x: { cat: '食費' } }, company: '架空の会社' });
      localStorage.setItem('kh_ai_cfg', JSON.stringify({ mode: 'chatgpt', proxyUrl: 'https://example.invalid', session: null }));
      Backup.recordSuccess({ parts: 1, counts: { tx: 30, rc: 30, images: 30 } });
      await Store.flush();
    });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});
    await page.reload({ waitUntil: 'networkidle' }); await ready(); await visit();   /* 前の版自身が補う初期値を入れてから比べる */
    await page.waitForTimeout(800);
    const before = await dump();
    await swap(ROOT_NEW, newVer);
    same(await dump(), before, '更新で保存した内容が変わった');
    await visit();
    same(await dump(), before, '画面を開いただけで内容が変わった');
    await page.evaluate(async () => { Store.put('tx', { id: 'm6-new', kind: 'exp', date: '2026-12-28', amount: 1, cur: 'JPY', rate: 1, jpy: 1, payee: '更新後', receiptIds: [] }); Store.saveSettings({ rates: { USD: 150 } }); await Store.flush(); });
    const after = await dump();
    await swap(oldDir, oldVer); await visit();
    same(await dump(), after, `v${oldVer} に戻すと内容が変わった`);
    await swap(ROOT_NEW, newVer);
    same(await dump(), after, 'もう一度更新すると内容が変わった');
    assert.deepStrictEqual(errors.filter(e => !/Failed to fetch|NetworkError|Load failed/.test(e)), []);
    await ctx.close();
  });

  await step('M2. 最初期（DB version 2：misc にキー指定なし・images のキーが assetId・settings ストアあり）のデータベースからでも、データを消さずに移行して保存できる', async () => {
    root = ROOT_NEW;
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(BASE + 'manifest.json'); // アプリを起動せずに同じオリジンで v2 の形のDBを作る
    await page.evaluate(() => new Promise((res, rej) => {
      const req = indexedDB.open('keihi-app', 2);
      req.onupgradeneeded = e => { const db = e.target.result;
        db.createObjectStore('misc'); db.createObjectStore('tx', { keyPath: 'id' }); db.createObjectStore('rc', { keyPath: 'id' });
        db.createObjectStore('im', { keyPath: 'id' }); db.createObjectStore('settings', { keyPath: 'key' });
        db.createObjectStore('syncQueue', { keyPath: 'id', autoIncrement: true }); db.createObjectStore('images', { keyPath: 'assetId' }); };
      req.onsuccess = () => { const db = req.result; const t = db.transaction(['misc', 'tx', 'images', 'settings'], 'readwrite');
        t.objectStore('misc').put({ _t: 'trip', name: 'v2の遠征' }, 'v2trip');
        t.objectStore('misc').put({ id: 'v2proj', _t: 'proj', name: 'v2のプロジェクト' }, 'v2proj');
        t.objectStore('tx').put({ id: 'v2tx', kind: 'exp', date: '2026-01-02', amount: 777, cur: 'JPY', rate: 1, jpy: 777, payee: 'v2の取引', tripId: 'v2trip', receiptIds: [] });
        t.objectStore('images').put({ assetId: 'v2img', blob: new Blob(['abc'], { type: 'image/jpeg' }) });
        t.objectStore('settings').put({ key: 'legacy', value: 'keep-me' });
        t.oncomplete = () => { db.close(); res(); }; t.onerror = () => rej(t.error); };
      req.onerror = () => rej(req.error);
    }));
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    const r = await page.evaluate(async () => {
      const trip = Store.st.misc.get('v2trip'), proj = Store.st.misc.get('v2proj');
      const img = await DB.get('images', 'v2img');
      Store.put('misc', { id: 'v3trip', _t: 'trip', name: '移行後に追加' });
      await Store.written('v3trip');
      const legacy = await new Promise(res => { const q = indexedDB.open('keihi-app'); q.onsuccess = () => { const db = q.result; const names = [...db.objectStoreNames];
        if (!names.includes('settings')) { db.close(); return res({ names }); }
        const g = db.transaction('settings').objectStore('settings').get('legacy'); g.onsuccess = () => { db.close(); res({ names, value: g.result && g.result.value }); }; }; });
      return { trip: trip && trip.name, tripId: trip && trip.id, proj: proj && proj.name, tx: !!Store.st.tx.get('v2tx'), img: !!(img && img.blob), imgId: img && img.id, version: (await new Promise(res => { const q = indexedDB.open('keihi-app'); q.onsuccess = () => { res(q.result.version); q.result.close(); }; })), legacy };
    });
    assert.deepStrictEqual([r.trip, r.tripId, r.proj, r.tx, r.img, r.imgId], ['v2の遠征', 'v2trip', 'v2のプロジェクト', true, true, 'v2img']);
    assert.strictEqual(r.version, 3);
    assert.strictEqual(r.legacy.value, 'keep-me', '旧 settings ストアの中身を消した: ' + JSON.stringify(r.legacy));
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    assert.strictEqual(await page.evaluate(() => (Store.st.misc.get('v3trip') || {}).name), '移行後に追加', '移行後の保存が残らない');
    await ctx.close();
  });

  await step('M3. 完全に削除した領収書が取引から外れる／旧版のカード取り込み履歴（created に日時が入ったもの）の件数を正しく表示する', async () => {
    root = ROOT_NEW;
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await page.evaluate(async () => {
      Store.put('rc', { id: 'pg-rc', status: 'done', name: 'purge.png', txId: 'pg-t' });
      Store.put('tx', { id: 'pg-t', kind: 'exp', date: '2026-11-20', amount: 500, cur: 'JPY', rate: 1, jpy: 500, payee: '完全削除テスト', cat: '食費', burden: 'self', tax: 'review', receiptIds: ['pg-rc', 'keep-rc'] });
      Store.trash('rc', 'pg-rc');
      Store.put('misc', { id: 'cardimp_old', _t: 'cardimp', file: 'old.csv', method: 'クレジットカード', at: '2026-11-01T00:00:00.000Z', matched: 2, created: '2026-11-01T00:00:00.000Z', changes: [], fps: [] });
      Store.put('misc', { id: 'cardimp_old2', _t: 'cardimp', file: 'old2.csv', method: 'クレジットカード', at: '2026-11-02T00:00:00.000Z', matched: 1, created: 3, changes: [], fps: [] });
      await Store.written('cardimp_old2');
    });
    await page.evaluate(() => { location.hash = 'card'; }); await page.waitForTimeout(500);
    const hist = await page.evaluate(() => document.body.innerText);
    assert.ok(/照合 2件・新規 0件/.test(hist), 'created に日時が入った旧履歴の件数が 0 にならない');
    assert.ok(/照合 1件・新規 3件/.test(hist), '旧履歴の件数（数値）を表示しない');
    assert.ok(!/新規 2026/.test(hist), '日時を件数として表示している');
    await page.evaluate(() => { location.hash = 'trash'; }); await page.waitForTimeout(500);
    await page.locator('.tx-row, div', { hasText: 'purge.png' }).locator('button', { hasText: '完全に削除' }).last().click();
    await page.click('#dlg-ok'); await page.waitForTimeout(500);
    assert.deepStrictEqual(await page.evaluate(() => [!!Store.st.rc.get('pg-rc'), Store.st.tx.get('pg-t').receiptIds]), [false, ['keep-rc']]);
    assert.deepStrictEqual(errors, [], '画面エラー: ' + errors.join(' / '));
    await ctx.close();
  });

  await browser.close(); server.close();
  if (oldDir) fs.rmSync(oldDir, { recursive: true, force: true });
  if (prodDir) fs.rmSync(prodDir, { recursive: true, force: true });
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（データ移行） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
