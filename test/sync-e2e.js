/* iPhone と Mac の同期（js/cloud.js）の E2E テスト。
   本物の Supabase には接続しない。test/fake-supabase.js（schema.sql と同じ規則の偽サーバー）を同じプロセスで動かし、
   Chromium の別々のプロファイル2つ（= iPhone と Mac）で実際の画面・保存処理を動かして確かめる。
   実行: node test/sync-e2e.js（ポートは SYNC_E2E_PORT / SYNC_E2E_SB_PORT で変更可） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const { createFakeSupabase } = require('./fake-supabase.js');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.SYNC_E2E_PORT || 8903, SB_PORT = +process.env.SYNC_E2E_SB_PORT || 8904;
const PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`, SB_URL = `http://127.0.0.1:${SB_PORT}`;
const EMAIL = 'athlete@example.com', ANON = 'test-anon-key';
const results = [];
let serverProc;

function startServer() {
  return new Promise(resolve => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 14).join('\n     ')); }
}
async function launch(name) {
  const dir = path.join(OUT, 'profile-sync-' + name);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 420, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('    [pageerror ' + name + ']', e.message));
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  return { ctx, page };
}
const evalp = (page, f, arg) => page.evaluate(f, arg);
const sync = page => evalp(page, () => CloudSync.syncNow());
const status = page => evalp(page, () => CloudSync.status());
const tx = (page, id) => evalp(page, id => Store.st.tx.get(id) || null, id);
const putTx = (page, t) => evalp(page, t => Store.put('tx', Object.assign({ kind: 'exp', date: '2026-11-20', cur: 'JPY', rate: 1, cat: '消耗品費' }, t)), t);
async function idle(page) { await page.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && s.pending === 0; }, null, { timeout: 20000 }); }
async function login(page, { setup }) {
  await page.goto(BASE + '#config');
  if (setup) {
    await page.click('#cs-sb-box summary'); // Supabase は予備の同期先（2026-12-14〜 Cloudflare が推奨）
    await page.waitForSelector('#cs-url');
    await page.fill('#cs-url', SB_URL);
    await page.fill('#cs-key', ANON);
    await page.click('#cs-save');
  }
  await page.waitForSelector('#cs-email');
  await page.fill('#cs-email', EMAIL);
  await page.click('#cs-send');
  await page.waitForSelector('#cs-code');
  const code = fake.S.codes.get(EMAIL);
  assert.ok(code, 'コードが発行されていない');
  await page.fill('#cs-code', code);
  await page.click('#cs-verify');
  await page.waitForFunction(() => CloudSync.status().signedIn, null, { timeout: 10000 });
  await page.waitForFunction(() => CloudSync.status().lastSyncAt, null, { timeout: 20000 });
  await idle(page);
}
let fake;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fake = createFakeSupabase({ anonKey: ANON });
  await new Promise(r => fake.server.listen(SB_PORT, '127.0.0.1', r));
  await startServer();
  const A = await launch('iphone'), B = await launch('mac');
  const a = A.page, b = B.page;

  await step('S1. 同期を設定していない状態では、これまでどおり端末だけで動き、外部へ一切通信しない', async () => {
    const before = fake.S.requests;
    for (const p of [a, b]) {
      assert.strictEqual((await p.textContent('#sync')).trim(), 'この端末に保存');
      const st = await status(p);
      assert.strictEqual(st.configured, false); assert.strictEqual(st.pending, 0);
      assert.strictEqual(await evalp(p, () => Store.pendingCount()), 0);
    }
    // 画面から支出を登録できる
    await a.click('#q-exp'); await a.waitForSelector('#f-amount');
    await a.fill('#f-amount', '1500'); await a.fill('#f-payee', 'A端末の文房具');
    await a.locator('#f-cat .pick-btn:not(.more):not(.add)').first().click();
    await a.click('#tx-save');
    await a.waitForFunction(() => Store.txs().some(t => t.payee === 'A端末の文房具'));
    await putTx(b, { id: 'b-only', payee: 'B端末だけの取引', amount: 800, jpy: 800 });
    // 同じIDのデータが両方にある（B の方が古い）
    await putTx(b, { id: 'shared1', payee: '共通 古い版(B)', amount: 1, jpy: 1 });
    await a.waitForTimeout(30);
    await putTx(a, { id: 'shared1', payee: '共通 新しい版(A)', amount: 2, jpy: 2 });
    await evalp(b, () => Store.saveSettings({ company: 'B端末で入力した会社名' }));
    const q = await evalp(a, () => DB.getAll('syncQueue'));
    assert.strictEqual(q.length, 0, '同期未設定なのに送信待ちが記録された');
    await a.waitForTimeout(500);
    assert.strictEqual(fake.S.requests, before, '同期未設定なのに通信が発生した');
  });

  await step('S2. 初回ログイン: 両方の端末のデータを消さずに合わせる（同じデータは新しい方を残し、古い方は競合として保持）', async () => {
    await login(a, { setup: true });
    assert.strictEqual((await a.textContent('#sync')).trim(), '同期済み');
    await login(b, { setup: true });
    await sync(a); await idle(a);
    for (const p of [a, b]) {
      const names = await evalp(p, () => Store.txs().map(t => t.payee).sort());
      assert.ok(names.includes('A端末の文房具') && names.includes('B端末だけの取引'), '片方のデータが無い: ' + names);
      assert.strictEqual((await tx(p, 'shared1')).payee, '共通 新しい版(A)', '古い版で新しい版が上書きされた');
    }
    const cf = await evalp(b, () => CloudSync.conflicts());
    assert.ok(cf.some(c => c.rid === 'shared1' && c.groups.some(g => g.alts.some(x => x.v.payee === '共通 古い版(B)'))), 'B の古い版が選べるように残っていない');
    assert.strictEqual(await evalp(a, () => Store.st.settings.company), 'B端末で入力した会社名', '設定が同期されていない');
    const rows = fake.S.rows.size;
    assert.ok(rows >= 4, 'サーバーに保存されていない: ' + rows);
  });

  await step('S3. iPhone で編集した内容が Mac に届く（updated は送信元の値のまま）', async () => {
    const t = await tx(a, 'shared1');
    await evalp(a, t => Store.put('tx', Object.assign({}, t, { payee: 'iPhoneで編集', amount: 4321, jpy: 4321 })), t);
    const upd = (await tx(a, 'shared1')).updated;
    await sync(a); await idle(a); await sync(b); await idle(b);
    const got = await tx(b, 'shared1');
    assert.strictEqual(got.payee, 'iPhoneで編集'); assert.strictEqual(got.amount, 4321);
    assert.strictEqual(got.updated, upd, '受信側で updated が書き換わった');
    assert.strictEqual(await evalp(b, () => Store.pendingCount()), 0, '受信した内容が送信待ちに入った（送り返しのループ）');
  });

  await step('S4. iPhone で撮った領収書の画像・PDF が Mac で表示できる（必要になった時点で取得し、端末に保存）', async () => {
    await evalp(a, async () => {
      const c = document.createElement('canvas'); c.width = 300; c.height = 200;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 300, 200); g.fillStyle = '#000'; g.font = '24px sans-serif'; g.fillText('RECEIPT 2026-11-20 1,234', 10, 100);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const ref = await Store.saveImage('rc-sync-1', blob);
      Store.put('rc', Object.assign({ id: 'rc-sync-1', status: 'new', name: 'photo.png', size: blob.size, txId: null }, ref));
      const pdf = new Blob(['%PDF-1.4\n% test pdf for sync\n%%EOF\n'], { type: 'application/pdf' });
      const ref2 = await Store.saveImage('rc-sync-pdf', pdf);
      Store.put('rc', Object.assign({ id: 'rc-sync-pdf', status: 'new', name: 'invoice.pdf', size: pdf.size, txId: null }, ref2));
    });
    await sync(a); await idle(a);
    const sizeA = await evalp(a, async () => (await Store.imageBlob(Store.st.rc.get('rc-sync-1'))).size);
    const rcA = await evalp(a, () => Store.st.rc.get('rc-sync-1'));
    assert.ok(rcA.cloud && rcA.cloud.path, '画像の保管場所が記録されていない');
    const objs = [...fake.S.objects.keys()];
    assert.ok(objs.some(k => k.endsWith('/rc-sync-1')) && objs.some(k => k.endsWith('/rc-sync-pdf')), '画像がサーバーに保存されていない: ' + objs);
    await sync(b); await idle(b);
    const res = await evalp(b, async () => {
      const rc = Store.st.rc.get('rc-sync-1');
      const before = await DB.get('images', 'rc-sync-1');
      const blob = await Store.imageBlob(rc);
      const after = await DB.get('images', 'rc-sync-1');
      const pdf = await Store.imageBlob(Store.st.rc.get('rc-sync-pdf'));
      return { hasRc: !!rc, size: blob && blob.size, cachedAfter: !!(after && after.blob), pdfType: pdf && pdf.type, pdfSize: pdf && pdf.size, url: !!(await Store.imageUrl(rc)), hadBefore: !!before };
    });
    assert.ok(res.hasRc, '領収書のデータが届いていない');
    assert.strictEqual(res.size, sizeA, '画像の大きさが違う');
    assert.ok(res.cachedAfter, '取得した画像が端末に保存されていない');
    assert.strictEqual(res.pdfType, 'application/pdf'); assert.ok(res.pdfSize > 10); assert.ok(res.url);
    // 画像の送信で rc が再送信のループにならない
    await sync(a); assert.strictEqual((await status(a)).pending, 0);
    // 撮影直後の送信の後で、送信前の内容を元にした保存（文字読み取りの結果など）をしても、無用な競合にならない
    await evalp(a, () => { window.__stale = Object.assign({}, Store.st.rc.get('rc-sync-1')); delete window.__stale._sync; delete window.__stale.cloud; });
    await evalp(a, () => Store.put('rc', Object.assign({}, window.__stale, { ocr: { text: '読み取り結果' }, status: 'review' })));
    await sync(a); await idle(a); await sync(b); await idle(b);
    assert.strictEqual(await evalp(a, () => CloudSync.conflicts().filter(c => c.rid === 'rc-sync-1').length), 0, '無用な競合が作られた');
    assert.strictEqual((await evalp(b, () => Store.st.rc.get('rc-sync-1'))).status, 'review');
    assert.ok((await evalp(a, () => Store.st.rc.get('rc-sync-1'))).cloud, '画像の保管場所が消えた');
    assert.strictEqual([...fake.S.objects.keys()].filter(k => k.endsWith('/rc-sync-1')).length, 1);
  });

  await step('S5. 削除は論理削除として伝わる（サーバーの内容は残る）。ごみ箱から完全に削除しても他の端末からは消さない', async () => {
    await putTx(a, { id: 'del1', payee: '削除テスト', amount: 50, jpy: 50 });
    await sync(a); await idle(a); await sync(b); await idle(b);
    assert.ok(await tx(b, 'del1'));
    await evalp(a, () => Store.trash('tx', 'del1'));
    await sync(a); await idle(a); await sync(b); await idle(b);
    const d = await tx(b, 'del1');
    assert.ok(d && d.del, '削除が伝わっていない');
    assert.ok(await evalp(b, () => Store.trashed().some(x => x.doc.id === 'del1')), 'ごみ箱から戻せない');
    const row = [...fake.S.rows.values()].find(r => r.id === 'del1');
    assert.ok(row.deleted && row.data.payee === '削除テスト', 'サーバーの内容が消えた');
    // A でごみ箱から完全に削除 → サーバーには残り（印だけ）、B のごみ箱にも残る。A に戻ってこない
    await evalp(a, () => Store.hardDelete('tx', 'del1'));
    await sync(a); await idle(a); await sync(b); await idle(b);
    const row2 = [...fake.S.rows.values()].find(r => r.id === 'del1');
    assert.ok(row2 && row2.data.payee === '削除テスト' && row2.data.purged, 'サーバーの行が消えた・内容が失われた');
    assert.ok((await tx(b, 'del1')).del);
    await sync(a);
    assert.strictEqual(await tx(a, 'del1'), null, '完全に削除したデータが戻ってきた');
  });

  await step('S6. 両方の端末で同時に編集 → 新しい方が残り、もう一方は競合コピーとして保持。設定画面から採用できる', async () => {
    await putTx(a, { id: 'c1', payee: '競合テスト', amount: 100, jpy: 100 });
    await sync(a); await idle(a); await sync(b); await idle(b);
    const t0 = await tx(b, 'c1'); assert.ok(t0);
    await evalp(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c1'), { amount: 200, jpy: 200 })));
    await a.waitForTimeout(30);
    await evalp(b, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c1'), { amount: 300, jpy: 300 })));
    await sync(a); await sync(b); await sync(a); await idle(a); await idle(b);
    assert.strictEqual((await tx(a, 'c1')).amount, 300, 'A: 新しい方が残っていない');
    assert.strictEqual((await tx(b, 'c1')).amount, 300, 'B: 新しい方が残っていない');
    const cfA = await evalp(a, () => CloudSync.conflicts().filter(c => c.rid === 'c1'));
    const cfB = await evalp(b, () => CloudSync.conflicts().filter(c => c.rid === 'c1'));
    const all = [...cfA, ...cfB];
    assert.ok(cfA.length && cfB.length && all.every(c => c.groups[0].alts[0].v.amount === 200), '古い方（200）が、両方の端末で選べるように残っていない');
    // 競合コピーがある端末の設定画面から、もう一方の内容を選ぶ（K-46）
    const p = cfB.length ? b : a, other = p === a ? b : a, cid = (cfB.length ? cfB : cfA)[0].id;
    await p.goto(BASE + '#config'); await p.waitForSelector('#cs-conflicts');
    assert.strictEqual((await status(p)).conflicts >= 1, true);
    await p.click('[id="cs-pick-' + cid + '"]');
    await p.click('#cf-money-0'); await p.click('#cf-save');
    await p.waitForFunction(id => !CloudSync.conflicts().some(c => c.id === id), cid);
    assert.strictEqual((await tx(p, 'c1')).amount, 200);
    await sync(p); await idle(p); await sync(other); await idle(other);
    assert.strictEqual((await tx(other, 'c1')).amount, 200, '採用した版がもう一方の端末に届いていない');
  });

  await step('S7. 古いデータ（Mac で先に編集）が、後から編集した新しいデータ（iPhone）を上書きしない', async () => {
    await putTx(a, { id: 'c2', payee: '上書き防止', amount: 1, jpy: 1 });
    await sync(a); await idle(a); await sync(b); await idle(b);
    await evalp(b, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c2'), { payee: 'Macの古い編集' })));
    await b.waitForTimeout(30);
    await evalp(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c2'), { payee: 'iPhoneの新しい編集' })));
    await sync(b); await idle(b);       // 古い方が先にサーバーへ届く
    await sync(a); await idle(a);       // 新しい方は消されず、送り直される
    await sync(b); await idle(b);
    assert.strictEqual((await tx(a, 'c2')).payee, 'iPhoneの新しい編集');
    assert.strictEqual((await tx(b, 'c2')).payee, 'iPhoneの新しい編集', '古いデータで新しいデータが上書きされた');
    const all = [...await evalp(a, () => CloudSync.conflicts()), ...await evalp(b, () => CloudSync.conflicts())];
    assert.ok(all.some(c => c.rid === 'c2' && c.groups.some(g => g.alts.some(x => x.v.payee === 'Macの古い編集'))), '古い編集も選べるように残す');
  });

  await step('S8. オフライン中の変更は送信待ちに残り、再読み込みしても消えず、通信回復後に自動で送信される', async () => {
    await a.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 20000 });
    await a.goto(BASE + '#home'); await a.waitForSelector('#app:not([hidden])');
    await A.ctx.setOffline(true);
    await putTx(a, { id: 'off1', payee: 'オフライン1', amount: 11, jpy: 11 });
    await putTx(a, { id: 'off2', payee: 'オフライン2', amount: 22, jpy: 22 });
    await sync(a);
    let st = await status(a);
    assert.strictEqual(st.pending, 2, '送信待ちが2件になっていない: ' + st.pending);
    assert.strictEqual((await a.textContent('#sync')).trim(), 'オフライン');
    await a.reload({ waitUntil: 'domcontentloaded' });
    await a.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    await a.waitForFunction(() => CloudSync.status().pending === 2, null, { timeout: 10000 });
    assert.ok(await a.textContent('#view').then(t => /未送信/.test(t)), 'ホームに未送信の件数が表示されていない');
    await A.ctx.setOffline(false);
    await a.waitForFunction(() => { const s = CloudSync.status(); return s.pending === 0 && !s.busy; }, null, { timeout: 20000 });
    await sync(b); await idle(b);
    assert.ok(await tx(b, 'off1') && await tx(b, 'off2'), 'オフライン中の変更が届いていない');
  });

  await step('S9. サーバー障害（500）でもアプリは普通に使え、変更は失われず、復旧後に送信される', async () => {
    fake.S.down = 1;
    await putTx(a, { id: 'down1', payee: '障害中の変更', amount: 9, jpy: 9 });
    const st = await sync(a);
    assert.ok(st.lastError && /サーバー/.test(st.lastError), 'エラーが分かりやすく表示されない: ' + st.lastError);
    assert.ok(st.pending >= 1);
    await a.waitForFunction(() => document.getElementById('sync').textContent.trim() === '同期エラー');
    // 画面からの登録は普段どおりできる
    const before = await evalp(a, () => Store.txs().length);
    await a.goto(BASE + '#home'); await a.click('#q-exp'); await a.waitForSelector('#f-amount');
    await a.fill('#f-amount', '777'); await a.fill('#f-payee', '障害中に画面から登録');
    await a.locator('#f-cat .pick-btn:not(.more):not(.add)').first().click();
    await a.click('#tx-save');
    await a.waitForFunction(n => Store.txs().length === n + 1, before);
    // 自動再試行は間隔を空ける（連続して呼ばない）
    const reqs = fake.S.requests;
    await evalp(a, () => document.dispatchEvent(new Event('visibilitychange')));
    await a.waitForTimeout(300);
    assert.ok(fake.S.requests - reqs <= 2, '障害中に連続で再試行している');
    fake.S.down = 0;
    const st2 = await sync(a);
    assert.strictEqual(st2.lastError, null); assert.strictEqual(st2.pending, 0);
    await sync(b); await idle(b);
    assert.ok(await tx(b, 'down1'));
    assert.ok(await evalp(b, () => Store.txs().some(t => t.payee === '障害中に画面から登録')));
  });

  await step('S10. ログインの期限切れ: 自動で更新して続行。更新もできなければ再ログインを求め、送信待ちは失わない', async () => {
    await fetch(SB_URL + '/__test/expire-access');
    await putTx(a, { id: 'auth1', payee: '期限切れ1', amount: 1, jpy: 1 });
    let st = await sync(a);
    assert.strictEqual(st.lastError, null, 'トークンの自動更新に失敗: ' + st.lastError);
    assert.strictEqual(st.pending, 0);
    await fetch(SB_URL + '/__test/revoke-refresh'); await fetch(SB_URL + '/__test/expire-access');
    await putTx(a, { id: 'auth2', payee: '期限切れ2', amount: 2, jpy: 2 });
    st = await sync(a);
    assert.strictEqual(st.signedIn, false); assert.strictEqual(st.needLogin, true);
    assert.ok(/ログイン/.test(st.lastError || ''), 'ログインを求めるメッセージが無い: ' + st.lastError);
    assert.strictEqual(st.pending, 1, '送信待ちが失われた');
    assert.strictEqual((await a.textContent('#sync')).trim(), '同期エラー');
    await a.goto(BASE + '#config'); await a.waitForSelector('#cs-relogin');
    await login(a, { setup: false });
    assert.strictEqual((await status(a)).pending, 0);
    assert.ok([...fake.S.rows.values()].some(r => r.id === 'auth2'), '再ログイン後に送信待ちが送られていない');
    // Mac 側も同じくログインが切れている（テストではサーバーの更新用トークンを全て無効化したため）→ 再ログインで追いつく
    st = await sync(b);
    assert.strictEqual(st.needLogin, true);
    await login(b, { setup: false });
    assert.ok(await tx(b, 'auth2'), 'Mac に届いていない');
  });

  await step('S11. 本人以外のデータ・画像は見えない／書けない（行の削除APIも無い）', async () => {
    const em = 'someone-else@example.com';
    await fetch(SB_URL + '/auth/v1/otp', { method: 'POST', headers: { apikey: ANON, 'content-type': 'application/json' }, body: JSON.stringify({ email: em }) });
    const v = await (await fetch(SB_URL + '/auth/v1/verify', { method: 'POST', headers: { apikey: ANON, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'email', email: em, token: fake.S.codes.get(em) }) })).json();
    const H = { apikey: ANON, authorization: 'Bearer ' + v.access_token };
    const rows = await (await fetch(SB_URL + '/rest/v1/records?rev=gt.0', { headers: H })).json();
    assert.strictEqual(rows.length, 0, '他人の行が見えた');
    const path = [...fake.S.objects.keys()][0];
    assert.notStrictEqual((await fetch(SB_URL + '/storage/v1/object/authenticated/receipts/' + path, { headers: H })).status, 200, '他人の画像が見えた');
    assert.strictEqual((await fetch(SB_URL + '/storage/v1/object/receipts/' + path, { method: 'POST', headers: Object.assign({ 'x-upsert': 'true' }, H), body: 'x' })).status, 403);
    const del = await fetch(SB_URL + '/rest/v1/records?id=eq.shared1', { method: 'DELETE', headers: H });
    assert.notStrictEqual(del.status, 200);
  });

  await step('S13. 保存容量の上限で画像を送れなくても、取引などの内容は同期を続け、画像は端末に残り、空きができたら自動で送る', async () => {
    await fetch(SB_URL + '/__test/quota?on=1');
    await evalp(a, async () => {
      for (const id of ['rc-quota-1', 'rc-quota-2']) {
        const blob = new Blob(['%PDF-1.4\n% quota ' + id + '\n%%EOF\n'], { type: 'application/pdf' });
        const ref = await Store.saveImage(id, blob);
        Store.put('rc', Object.assign({ id, status: 'new', name: id + '.pdf', size: blob.size, txId: null }, ref));
      }
    });
    await putTx(a, { id: 'quota-tx', payee: '容量いっぱいの間の登録', amount: 3, jpy: 3 });
    const st = await sync(a);
    assert.strictEqual(st.lastErrorCode, 'quota', '容量の上限が分かるエラーになっていない: ' + st.lastError);
    assert.ok(/容量/.test(st.lastError));
    assert.strictEqual(st.pending, 0, '内容の送信が止まった');
    assert.ok([...fake.S.rows.values()].some(r => r.id === 'quota-tx'), '取引が送られていない');
    const rc1 = await evalp(a, () => Store.st.rc.get('rc-quota-1'));
    assert.ok(!rc1.cloud, '送れなかった画像に「送らない」印が付いた: ' + JSON.stringify(rc1.cloud));
    assert.ok(await evalp(a, async () => !!(await DB.get('images', 'rc-quota-1'))), '端末の画像が失われた');
    assert.ok(![...fake.S.objects.keys()].some(k => k.includes('rc-quota')));
    // 容量に空きができた → 次の同期で自動的に送り直す
    await fetch(SB_URL + '/__test/quota?on=0');
    const st2 = await sync(a); await idle(a);
    assert.strictEqual(st2.lastError, null, st2.lastError);
    assert.ok((await evalp(a, () => Store.st.rc.get('rc-quota-1'))).cloud.path, '画像が送り直されていない');
    const objs = [...fake.S.objects.keys()];
    assert.ok(objs.some(k => k.endsWith('/rc-quota-1')) && objs.some(k => k.endsWith('/rc-quota-2')), '画像がサーバーに無い: ' + objs);
    await sync(b); await idle(b);
    const blob = await evalp(b, async () => { const b = await Store.imageBlob(Store.st.rc.get('rc-quota-2')); return b && b.size; });
    assert.ok(blob > 10, 'Mac で画像を表示できない');
  });

  await step('S12. 最終確認: 両方の端末のデータが一致し、どちらにも欠けが無い', async () => {
    await sync(a); await idle(a); await sync(b); await idle(b); await sync(a); await idle(a);
    const snap = p => evalp(p, () => [...Store.st.tx.values()].map(t => t.id + ':' + (t.payee || '') + ':' + (t.amount || 0) + ':' + (t.del ? 'D' : '')).sort());
    const sa = await snap(a), sb = await snap(b);
    const onlyB = sb.filter(x => !sa.includes(x)), onlyA = sa.filter(x => !sb.includes(x));
    // A でごみ箱から完全に削除した del1 だけは B のごみ箱に残る（他の端末から消さない設計）
    assert.deepStrictEqual(onlyA, []);
    assert.ok(onlyB.every(x => x.startsWith('del1:')), '端末間でデータが一致しない: ' + onlyB);
    // 選んでいない食い違いがある間は「同期済み」と出さない。両方の端末に同じ件数が出て、選び終えると両方とも「同期済み」（K-46）
    const wait = (await status(a)).conflicts; assert.strictEqual((await status(b)).conflicts, wait, '食い違いの件数が端末で違う'); assert.ok(wait > 0);
    assert.strictEqual((await a.textContent('#sync')).trim(), '要確認 ' + wait + '件');
    await evalp(a, async () => { for (const c of CloudSync.conflicts()) await CloudSync.resolveConflict(c.id, Object.fromEntries(c.groups.map(g => [g.id, 'cur']))); });
    await sync(a); await idle(a); await sync(b); await idle(b);
    for (const p of [a, b]) assert.strictEqual((await p.textContent('#sync')).trim(), '同期済み');
  });

  await A.ctx.close(); await B.ctx.close();
  fake.server.close(); serverProc.kill();
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' sync E2E passed');
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); try { serverProc.kill(); } catch (x) { /* ignore */ } process.exit(1); });
