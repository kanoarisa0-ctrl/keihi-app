/* 大量データでの性能とホームの「やること」の E2E テスト（Playwright/Chromium）。
   取引5,000件・領収書2,000件を IndexedDB に直接作り、起動時間・領収書画面の初回表示・検索の応答・「やること」の件数と移動先を確認する。
   実行: node test/perf-e2e.js（ポートは PERF_E2E_PORT、未指定なら E2E_PORT+50、どちらも無ければ 8770） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const { seed, EXPECT } = require('./perf-seed.js');
const OUT = path.join(__dirname, 'out-perf');
const PORT = +process.env.PERF_E2E_PORT || (process.env.E2E_PORT ? +process.env.E2E_PORT + 50 : 8770);
const PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const SHOTS = process.env.HOME_SHOTS_DIR || '';
const results = [], metrics = {};
let serverProc;

function startServer() {
  return new Promise((resolve, reject) => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    serverProc.stderr.on('data', d => console.error('[server]', String(d)));
    serverProc.on('error', reject);
    setTimeout(resolve, 1500);
  });
}
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 20).join('\n     ')); }
}
const appVisibleMs = page => page.waitForFunction(() => window.__appVisible, null, { timeout: 20000 }).then(() => page.evaluate(() => Math.round(window.__appVisible)));
async function goHome(page) {
  await page.evaluate(() => { Sheet.closeAll(); location.hash = 'home'; });
  await page.waitForSelector('#home-todo');
}
async function todoCount(page, id) { const el = await page.$('#todo-' + id); return el ? +(await el.getAttribute('data-count')) : 0; }

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  await startServer();
  const profile = path.join(OUT, 'profile');
  fs.rmSync(profile, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(profile, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium', acceptDownloads: true });
  await require('./send-ok')(ctx);
  // 起動時間の計測: #app が表示された時刻（ナビゲーション開始からの ms）を記録する
  await ctx.addInitScript(() => {
    const tick = () => {
      const a = document.getElementById('app');
      if (a && !a.hidden) { window.__appVisible = performance.now(); window.__libsAtVisible = { xlsx: typeof XLSX, pdf: typeof pdfjsLib, tess: typeof Tesseract }; return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await step('P1. データが無いときは「やること」が「すべて完了」になり、重いライブラリを起動時に読み込まない', async () => {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('#home-todo');
    assert.ok(await page.$('#todo-clear'), '「すべて完了」が表示されない');
    assert.strictEqual(await page.$$eval('.home-todo-item', x => x.length), 0);
    await page.waitForFunction(() => window.__libsAtVisible);
    const libs = await page.evaluate(() => window.__libsAtVisible);
    assert.deepStrictEqual(libs, { xlsx: 'undefined', pdf: 'undefined', tess: 'undefined' }, '起動時に Excel/PDF/OCR ライブラリが読み込まれている');
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 20000 }).catch(async () => { await page.reload({ waitUntil: 'networkidle' }); });
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'home-empty-iphone.png') });
  });

  await page.evaluate(() => caches.keys()).then(() => page.waitForTimeout(1500)); // SW の初回キャッシュ完了を待つ
  await seed(page);
  await page.evaluate(() => { const at = new Date(Date.now() - 40 * 86400000).toISOString(); localStorage.setItem('kh_last_backup', at); localStorage.setItem('kh_backup_status', JSON.stringify({ at })); });

  await step('P2. 取引5,000件・領収書2,000件でも4秒以内に起動する', async () => {
    const v = [];
    for (let i = 0; i < 3; i++) { await page.reload({ waitUntil: 'load' }); v.push(await appVisibleMs(page)); }
    v.sort((a, b) => a - b); metrics.startupMs = v;
    assert.ok(v[1] < 4000, '起動に時間がかかりすぎ: ' + v.join(', ') + 'ms');
    await page.waitForSelector('#home-todo');
    assert.strictEqual(await page.evaluate(() => Store.txs().length), EXPECT.txs);
    assert.strictEqual(await page.evaluate(() => Store.rcs().length), EXPECT.rcs);
  });

  await step('P3. ホームの「やること」の件数が正しい', async () => {
    const got = {};
    for (const id of ['receipts', 'ai-review', 'review', 'ratemissing', 'cardbill', 'unfiled', 'unsettled', 'unpaid']) got[id] = await todoCount(page, id);
    assert.deepStrictEqual(got, { receipts: EXPECT.rcTodo, 'ai-review': EXPECT.aiReview, review: EXPECT.review, ratemissing: EXPECT.ratemissing, cardbill: EXPECT.cardbill, unfiled: EXPECT.unfiled, unsettled: EXPECT.unsettled, unpaid: EXPECT.unpaid });
    assert.ok(await page.$('#todo-backup'), 'バックアップの案内が無い');
    assert.match(await page.textContent('#todo-backup'), /40日前/);
    // 確定申告の区分は申告時期（1月〜3月15日）だけ前年分を表示する
    const season = await page.evaluate(() => { const n = new Date(); return n.getMonth() <= 1 || (n.getMonth() === 2 && n.getDate() <= 15); });
    if (season) { const taxN = await page.evaluate(() => { const py = String(new Date().getFullYear() - 1); return Store.txs().filter(t => t.date.startsWith(py) && (t.tax || 'review') === 'review').length; }); assert.strictEqual(await todoCount(page, 'tax'), taxN); }
    else assert.ok(!(await page.$('#todo-tax')), '申告時期以外に確定申告の案内が出ている');
    assert.ok(!(await page.$('#todo-clear')));
    assert.ok(!(await page.$('#todo-sync')), 'Store.pendingCount()=0 なのに未同期が表示された');
    // スマホでは上位5項目だけを表示し、残りは「ほか n 項目」で開ける
    assert.strictEqual(await page.$$eval('.home-todo-item', els => els.filter(e => e.offsetParent).length), 5);
    const nItems = await page.$$eval('.home-todo-item', x => x.length);
    assert.match(await page.textContent('#todo-more'), new RegExp('ほか ' + (nItems - 5) + ' 項目'));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'home-todo-iphone.png') });
    await page.click('#todo-more');
    assert.strictEqual(await page.$$eval('.home-todo-item', els => els.filter(e => e.offsetParent).length), nItems);
    // タップしやすい大きさ（高さ56px以上）
    const minH = await page.$$eval('.home-todo-main', els => Math.min(...els.map(e => e.getBoundingClientRect().height)));
    assert.ok(minH >= 56, '項目のタップ領域が小さい: ' + minH);
    // 「やること」はホームの最上部（収支の要約より上）
    const order = await page.evaluate(() => document.getElementById('home-todo').getBoundingClientRect().top < document.getElementById('hero-year').getBoundingClientRect().top);
    assert.ok(order, '「やること」が収支の要約より下にある');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'home-todo-iphone-open-full.png'), fullPage: true });
    await page.click('#todo-more'); // 閉じておく
  });

  await step('P4. AIの読み取り方法を設定していると、未処理の領収書の項目から1タップで読み取りを始められる', async () => {
    await page.evaluate(() => { localStorage.setItem('kh_ai_cfg', JSON.stringify({ mode: 'chatgpt' })); location.hash = 'tx'; });
    await goHome(page);
    assert.ok(await page.$('#todo-act-receipts'), 'ChatGPT の読み取りボタンが無い');
    assert.match(await page.textContent('#todo-act-receipts'), /ChatGPT/);
    await page.evaluate(() => { localStorage.setItem('kh_ai_cfg', JSON.stringify({ mode: 'api' })); location.hash = 'tx'; });
    await goHome(page);
    assert.match(await page.textContent('#todo-act-receipts'), /AIで読み取る/);
    await page.evaluate(() => { localStorage.removeItem('kh_ai_cfg'); location.hash = 'tx'; });
    await goHome(page);
    assert.ok(!(await page.$('#todo-act-receipts')), '端末内OCRのみの設定でAIボタンが出ている');
  });

  await step('P5. 「やること」の各項目をタップすると、対応する画面へ正しい絞り込みで移動する', async () => {
    const tapTo = async (id, hash) => {
      await goHome(page);
      if (!(await page.isVisible('#todo-' + id))) await page.click('#todo-more'); // スマホでは優先度の低い項目は「ほか n 項目」の中
      await page.click('#todo-' + id + ' .home-todo-main');
      if (hash) await page.waitForFunction(h => location.hash === h, hash, { timeout: 5000 });
    };
    const txCount = async () => { await page.waitForSelector('#tx-chip', { timeout: 8000 }).catch(async () => { throw new Error('絞り込み表示がない: ' + JSON.stringify(await page.evaluate(() => ({ hash: location.hash, title: document.getElementById('page-title').textContent, sheets: Sheet.stack.length, chips: document.querySelectorAll('[id^=tx-]').length })))); }); return +(await page.textContent('.list-sum span')).replace(/\D/g, ''); };
    await tapTo('receipts', '#receipts?tab=todo');
    await page.waitForSelector('.tabs [aria-selected="true"]');
    assert.match(await page.textContent('.tabs [aria-selected="true"]'), /未登録/);
    await tapTo('review', '#tx?f=review'); assert.strictEqual(await txCount(), EXPECT.review);
    assert.match(await page.textContent('#tx-chip'), /要確認/);
    await tapTo('ratemissing', '#tx?f=ratemissing'); assert.strictEqual(await txCount(), EXPECT.ratemissing);
    assert.match(await page.textContent('#tx-chip'), /為替レート未確定/);
    await tapTo('cardbill', await page.evaluate(() => App.views.card ? '#card' : '#tx?f=cardbill'));
    if (!(await page.evaluate(() => !!App.views.card))) assert.strictEqual(await txCount(), EXPECT.cardbill);
    await tapTo('unpaid', '#tx?f=unpaid'); assert.strictEqual(await txCount(), EXPECT.unpaid);
    // 絞り込みの解除（✕）で通常の一覧に戻る
    await page.click('#tx-chip-clear');
    await page.waitForFunction(() => location.hash === '#tx');
    await page.waitForSelector('#tx-chip', { state: 'detached' });
    await tapTo('unfiled', '#settle');
    assert.match(await page.textContent('#view .tabs button.on'), /未申請/);
    await tapTo('unsettled', '#settle');
    assert.match(await page.textContent('#view .tabs button.on'), /申請済み/);
    await tapTo('backup', '#export');
    if (await page.$('#todo-tax')) await tapTo('tax', '#tax');
    await goHome(page);
    await page.click('#todo-ai-review .home-todo-main');
    await page.waitForSelector('#ai-review');
    assert.strictEqual(await page.$$eval('#ai-review .ai-row', x => x.length), EXPECT.aiReview);
    await page.evaluate(() => Sheet.closeAll());
    // 同期モジュールが未送信・エラーを報告したら表示され、設定画面へ移動する
    await page.evaluate(() => { window.__csStatus = CloudSync.status; window.__pc = Store.pendingCount; CloudSync.status = () => Object.assign(window.__csStatus(), { configured: true, signedIn: true, pending: 3 }); Store.pendingCount = () => 3; location.hash = 'tx'; });
    await goHome(page);
    assert.strictEqual(await todoCount(page, 'sync'), 3);
    await tapTo('sync', '#config');
    await page.evaluate(() => { CloudSync.status = window.__csStatus; Store.pendingCount = window.__pc; });
  });

  await step('P6. 領収書2,000件: 画面は1.5秒以内に表示され、最初は120枚以下だけ描画し、スクロールで続きを表示する（縮小画像を別に保存・元画像はそのまま）', async () => {
    await goHome(page);
    await page.evaluate(() => { V.rc.tab = 'all'; V.rc.q = ''; });
    const r = await page.evaluate(async () => {
      const t = performance.now(); location.hash = 'receipts';
      await new Promise(res => { const f = () => (document.querySelector('.rc-card') ? res() : requestAnimationFrame(f)); f(); });
      await new Promise(res => requestAnimationFrame(() => res()));
      return { ms: Math.round(performance.now() - t), cards: document.querySelectorAll('.rc-card').length };
    });
    metrics.receiptsFirstPaint = r;
    assert.ok(r.ms < 1500, '領収書画面の表示が遅い: ' + r.ms + 'ms');
    assert.ok(r.cards > 0 && r.cards <= 120, '最初に描画する枚数が多すぎる: ' + r.cards);
    await page.waitForFunction(() => document.querySelector('.rc-card img'), null, { timeout: 10000 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(n => document.querySelectorAll('.rc-card').length > n, r.cards, { timeout: 5000 });
    const db = await page.evaluate(async () => {
      const t = await DB.get('images', 'thumb:rperf1999'), o = await DB.get('images', 'rperf1999');
      return { thumb: !!(t && t.thumb && t.blob && t.blob.size), orig: o && o.blob && o.blob.size, origSize: o && o.size };
    });
    assert.ok(db.thumb, '縮小画像が保存されていない');
    assert.ok(db.orig > 0 && db.orig === db.origSize, '元の画像が変わっている');
  });

  const searchLatency = async label => {
    await goHome(page);
    await page.evaluate(() => { V.tx.range = 'all'; V.tx.q = ''; location.hash = 'tx'; });
    await page.waitForSelector('#tx-q');
    await page.waitForFunction(() => /5000件/.test(document.querySelector('.list-sum').textContent));
    const rows = await page.evaluate(() => document.querySelectorAll('.tx-row, tr[data-id]').length);
    assert.ok(rows <= 150, label + ': 最初に描画する行が多すぎる: ' + rows);
    const out = [];
    for (const q of ['S', 'Sh', 'Shop 49', 'Shop 4999']) {
      out.push(await page.evaluate(async q => {
        const el = document.getElementById('tx-q'), sumEl = document.querySelector('.list-sum');
        const done = new Promise(res => { const mo = new MutationObserver(() => { mo.disconnect(); res(); }); mo.observe(sumEl, { childList: true }); });
        const t = performance.now();
        el.value = q; el.dispatchEvent(new Event('input', { bubbles: true }));
        const handler = performance.now() - t;
        await done;
        await new Promise(res => requestAnimationFrame(() => res()));
        return { handler: Math.round(handler), total: Math.round(performance.now() - t) };
      }, q));
    }
    metrics['search_' + label] = out;
    assert.ok(out.every(x => x.handler < 50), label + ': 入力1回ごとの処理が重い: ' + JSON.stringify(out));
    assert.ok(out.slice(1).every(x => x.total < 300), label + ': 検索結果の表示が遅い: ' + JSON.stringify(out));
    assert.strictEqual(+(await page.textContent('.list-sum span')).replace(/\D/g, ''), 1, label + ': 「Shop 123」の検索結果が1件でない');
    await page.fill('#tx-q', '');
  };
  await step('P7. 取引5,000件の検索: 入力に即応し、300ms以内に結果を表示する（スマホ表示）', () => searchLatency('narrow'));

  await step('P8. Mac（1280×800）では「やること」を複数列で表示し、取引の表も同じく速く検索できる', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await goHome(page);
    const cols = await page.$eval('.home-todo-grid', el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    assert.ok(cols >= 2 && cols <= 3, 'Mac で複数列になっていない: ' + cols);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'home-todo-mac.png') });
    await searchLatency('wide');
    await page.setViewportSize({ width: 390, height: 844 });
  });

  await step('P9. オフラインでも、必要になった時点で Excel / PDF ライブラリを読み込んで使える', async () => {
    await ctx.setOffline(true);
    await page.evaluate(() => { location.hash = 'export'; });
    await page.reload({ waitUntil: 'load' }); // 新しいページとして（Service Worker のキャッシュから）開き直す
    await page.waitForSelector('#ex-year');
    await page.waitForFunction(() => window.__libsAtVisible);
    assert.strictEqual(await page.evaluate(() => window.__libsAtVisible.xlsx), 'undefined', '起動時に Excel ライブラリが読み込まれている');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click('#ex-year')]);
    const head = fs.readFileSync(await dl.path()).subarray(0, 2).toString();
    assert.strictEqual(head, 'PK', 'Excel ファイル（zip形式）が作られていない');
    assert.strictEqual(await page.evaluate(() => loadLib('pdf').then(() => typeof pdfjsLib.getDocument)), 'function');
    await ctx.setOffline(false);
  });

  assert.deepStrictEqual(errors, [], 'ページでエラー: ' + errors.join(' | '));
  await ctx.close();
  serverProc.kill();
  console.log('\nmetrics ' + JSON.stringify(metrics));
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n=== 結果（性能・やること） ===\n' + (results.length - fail.length) + '/' + results.length + ' PASS');
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
