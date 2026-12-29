/* ほかのアプリとのつながり（js/links.js・worker/src/link.js）の E2E（2026-12-24、K-47）。
   本物の中継サーバーのコードと、実際の画面2つ（iPhone と Mac）を使う。PRIVATE STUDIO と MY FENCING のサーバーは、この中の代役。データと鍵はすべて架空で、外部には接続しない。
   K1. 受け口が閉じている間は、画面に出ず・写しも送らず・大会はいままでどおりファイルから
   K2. 照合用の値を貼ってつなぐと、PRIVATE STUDIO が費用だけを読め、最後に読まれた日時・件数・合計が出る
   K3. iPhone だけで直した内容が、Mac を開かずに届く。古い内容の Mac が写しを戻さない。削除は0円
   K8. 両方の端末で同じ費用を違う金額に直したら、選ぶまで前の行のまま on_hold（K-46）
   K4. MY FENCING とつなぎ、名前・日付・場所を打たずに遠征を作る。既存の遠征は選んで結び付け、費用は大会へ1回だけ移る
   K5. 2台で同じ大会を取り込んでも1件・競合なし。中止された大会の遠征と費用は残す
   K6. MY FENCING・写しの失敗は、理由を出すだけで、同期とデータに影響しない。ファイルも使える
   K7. 時間がたった後の鍵の入れ替えは本人確認をやり直す。前の鍵は使えなくなり、切るとすぐ止まり、写しも送らない
   実行: node test/links-e2e.js（ポート LINKS_E2E_PORT、既定 8927。LINKS_BROWSER=webkit で iPhone 側を Safari と同じエンジン） */
const { chromium, webkit } = require('playwright');
const WEBKIT = process.env.LINKS_BROWSER === 'webkit';
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const OUT = path.join(__dirname, 'out-real'), PORT = +process.env.LINKS_E2E_PORT || 8927, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const SETUP = 'links-e2e-setup-code-0123456789', results = [];
const sha = s => crypto.createHash('sha256').update(s).digest('hex'), studioKey = n => 'studio-e2e-key-' + String(n).padStart(32, '0');
let serverProc;
const startServer = () => new Promise(resolve => {
  serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
  serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
  setTimeout(resolve, 1500);
});
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  process.removeAllListeners('warning');
  const { handle } = await import('../worker/src/index.js'), { Guard } = await import('../worker/src/guard.js'), { syncNs } = await import('../worker/test/sqlite-do.js');
  const env = { SETUP_CODE: SETUP, ALLOW_CODE_LOGIN: 'true', ALLOWED_ORIGINS: 'http://localhost:' + PORT, RP_ID: 'localhost' };
  const store = new Map(), g = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
  env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => g.fetch(new Request(u, i)) }) };
  env.SYNC = syncNs(env);
  // MY FENCING の代役
  const ev = (id, title, s, e, o) => Object.assign({ id, kind: 'competition', title, starts_on: s, ends_on: e, place: '架空市A, 架空国', scope: 'international', entry: 'individual' }, o || {});
  const F = { hashes: [], down: false, n: 0, snap: 's1', removed: [], events: [ev('f1', '【架空】ペンギン杯', '2027-02-05', '2027-02-07'), ev('f2', '【架空】カピバラ杯', '2027-03-05', '2027-03-07'), ev('f3', '【架空】ラッコ杯', '2027-04-02', '2027-04-04')] };
  const linkFetch = async (url, o) => {
    F.n++; if (F.down) throw new Error('down');
    if (!F.hashes.includes(sha(o.headers.authorization.replace('Bearer ', '')))) return new Response('{"error":"key_invalid"}', { status: 401 });
    return new Response(JSON.stringify({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: new Date().toISOString(), snapshot_id: F.snap, data_as_of: '2027-01-01T00:00:00Z', counts: { events: F.events.length, removed: F.removed.length }, events: F.events, removed: F.removed, on_hold: F.on_hold || [] }));
  };
  const S = { log: [], failCopy: false };
  const proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.method !== 'OPTIONS') S.log.push(req.method + ' ' + req.url);
    if (S.failCopy && req.method === 'POST' && req.url.endsWith('/copy')) { res.writeHead(500, { 'access-control-allow-origin': req.headers.origin || '*' }); return res.end('{}'); }
    const r = await handle(new Request('http://localhost' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks) }), env, { linkFetch, wait: async () => {} });
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => proxy.listen(0, r));
  const PROXY = 'http://localhost:' + proxy.address().port;
  /* PRIVATE STUDIO の代役：読んで、件数と合計を確かめ、受け取りの記録を返す */
  const studio = async (n, o) => {
    env.SYNC.owner.link.rate.n = 0; // 試験は人より速く読むので、1分あたりの回数だけを戻す
    const h = { authorization: 'Bearer ' + studioKey(n) }, r = await handle(new Request('http://localhost/studio-export/v1', { headers: h }), env), j = await r.json();
    if (r.status !== 200) return { error: j.error };
    assert.strictEqual(j.counts.costs, j.costs.length); assert.strictEqual(j.counts.costs_total_yen, j.costs.reduce((s, c) => s + c.amount_yen, 0)); assert.strictEqual(j.counts.events, j.events.length); assert.strictEqual(j.counts.removed, j.removed.length);
    const rec = Object.assign({ snapshot_id: j.snapshot_id, status: 'ok', costs: { received: j.costs.length, added: j.costs.length } }, o || {});
    if (o !== null) assert.strictEqual((await handle(new Request('http://localhost/studio-export/v1/receipt', { method: 'POST', headers: h, body: JSON.stringify(rec) }), env)).status, 200);
    return Object.assign(j, { amt: Object.fromEntries(j.costs.map(c => [c.id, c.event_id + ':' + c.amount_yen])) });
  };

  await startServer();
  const errors = [];
  async function launch(name) {
    const dir = path.join(OUT, 'profile-links-' + name + (WEBKIT ? '-webkit' : '')); fs.rmSync(dir, { recursive: true, force: true });
    const ctx = WEBKIT && name === 'iphone' ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      : await chromium.launchPersistentContext(dir, { viewport: name === 'iphone' ? { width: 390, height: 844 } : { width: 1200, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
    const page = await ctx.newPage(); page.on('pageerror', e => { if (!/service-worker\.js due to access control checks/.test(e.message)) errors.push(name + ': ' + e.message); });
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    return { ctx, page };
  }
  const sync = page => page.evaluate(() => CloudSync.syncNow()), calls = re => S.log.filter(l => re.test(l)).length;
  const settle = async (...ps) => { for (const p of ps) { await sync(p); await p.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && !s.pending; }); } };
  /* 端末への書き込みが終わるまで待つ（待たずに開き直すと、書き込みの途中の記録が無くなることがある） */
  const put = (page, t) => page.evaluate(async t => { Store.put('tx', Object.assign({ kind: 'exp', date: '2027-02-03', cur: 'JPY', rate: 1, cat: '交通費', payee: '架空商店', memo: 'ひみつのメモ' }, Store.st.tx.get(t.id), t)); await Store.flush(); }, t);
  const go = async (page, hash) => { await page.evaluate(() => { Sheet.closeAll(); location.hash = '#home'; }); await page.waitForTimeout(100); await page.evaluate(h => { location.hash = h; }, hash); };
  /* 設定画面のつながりの欄を、いまの状態で開き直す */
  const links = async (page, sel) => { await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])'); await go(page, '#config'); await page.waitForSelector(sel, { timeout: 10000 }); };
  const codeLogin = async page => { await page.click('#ai-login-code'); await page.waitForSelector('#ai-setup-code'); await page.fill('#ai-setup-code', SETUP); await page.click('#ai-code-login'); };
  const connect = async page => {
    await go(page, '#config'); await page.fill('#cs-cf-url', PROXY); await page.click('#cs-cf-save'); await page.click('#cs-cf-login'); await codeLogin(page); await page.click('#dlg-ok');
    await page.waitForFunction(() => CloudSync.status().signedIn && CloudSync.status().lastSyncAt && !CloudSync.status().busy, null, { timeout: 15000 });
  };
  const A = await launch('iphone'), B = await launch('mac'), a = A.page, b = B.page;

  await step('K1. 受け口が閉じている間は、画面に出ず・写しも送らず・大会はファイルから', async () => {
    await a.evaluate(() => { Store.put('misc', { id: 't1', _t: 'trip', name: '架空合宿', kind: '合宿', start: '2027-01-20', end: '2027-01-22', city: '架空市B', country: '' }); Store.put('misc', { id: 't2', _t: 'trip', name: 'ペンギン遠征', kind: '大会', start: '2027-02-04', end: '2027-02-08', city: '', country: '' }); });
    for (const t of [{ id: 'c1', tripId: 't1', amount: 32000, jpy: 32000 }, { id: 'c2', tripId: 't2', amount: 180000, jpy: 180000 }, { id: 'c3', tripId: '', amount: 999, jpy: 999 }]) await put(a, t);
    await connect(a); await connect(b); await settle(a, b, a);
    await go(a, '#config'); await a.waitForTimeout(800); assert.strictEqual(await a.locator('#lk-root:not([hidden])').count(), 0);
    assert.strictEqual(calls(/link\/studio\/copy/), 0, '写しを送った'); assert.deepStrictEqual(await studio(1), { error: 'not_found' });
    await go(a, '#trips'); await a.waitForSelector('#trip-fencing'); await Promise.all([a.waitForEvent('filechooser'), a.click('#trip-fencing')]);
  });

  await step('K2. 照合用の値を貼ってつなぐと、費用だけが読まれ、最後に読まれた日時・件数・合計が出る', async () => {
    env.STUDIO_EXPORT = 'on';
    await links(a, '#lk-studio'); assert.strictEqual(await a.locator('#lk-fencing').count(), 0); await settle(a); assert.strictEqual(calls(/link\/studio\/copy/), 0, 'つなぐ前に写しを送った');
    assert.strictEqual(await a.textContent('#lk-url'), PROXY + '/studio-export/v1');
    await a.locator('#lk-root').screenshot({ path: path.join(OUT, 'links-connect' + (WEBKIT ? '-webkit' : '') + '.png') });
    await a.fill('#lk-hash', 'まちがい'); await a.click('#lk-reg'); await a.waitForSelector('.toast:has-text("64文字")'); assert.strictEqual(await a.locator('.dlg').count(), 0);
    // 断られた後の状態の読み直しが遅れて届いても、その間に入れ直した値は消えない（GitHub で起きた失敗の再現、2026-12-28）
    // 通信の横取りは WebKit では Service Worker を通る分に効かないので、画面の中で遅らせる
    await a.waitForTimeout(500); await a.evaluate(() => { const call = AI.call; window.__slow = 0; window.__call = call; AI.call = async (p, ...x) => { if (p !== '/v1/link/status') return call(p, ...x); await new Promise(f => setTimeout(f, 1500)); const r = await call(p, ...x); setTimeout(() => { window.__slow++; }, 50); return r; }; });
    await a.fill('#lk-hash', 'まちがい'); await a.click('#lk-reg'); await a.fill('#lk-hash', 'いれなおし'); assert.strictEqual(await a.evaluate(() => window.__slow), 0);
    await a.waitForFunction(() => window.__slow === 1, null, { timeout: 8000 }); assert.strictEqual(await a.inputValue('#lk-hash'), 'いれなおし'); await a.evaluate(() => { AI.call = window.__call; });
    await a.fill('#lk-hash', sha(studioKey(1)).toUpperCase()); await a.click('#lk-reg'); await a.waitForSelector('.dlg'); assert.match(await a.textContent('.dlg'), /読まれないもの：支払先、メモ、カード、領収書、収入、残高/); await a.click('#dlg-ok');
    await a.waitForSelector('#lk-copy:has-text("大会・遠征 2件・費用 2件・合計 ¥212,000")', { timeout: 10000 }); assert.match(await a.textContent('#lk-receipt'), /まだ読まれていません/);
    const j = await studio(1, null); assert.deepStrictEqual(j.amt, { c1: 't1:32000', c2: 't2:180000' }); assert.ok(!/架空商店|ひみつ|c3|999/.test(JSON.stringify(j).replace(/"[0-9a-f]{32}"|"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '""')), JSON.stringify(j));
    await links(a, '#lk-read'); assert.match(await a.textContent('#lk-receipt'), /結果は、まだ届いていません/);
    const from = Date.now(); await studio(1); const upto = Date.now(); await links(a, '#lk-read');
    // 読んだ時刻と比べる（確かめる間に時や分が変わってもよい）
    const t = await a.textContent('#lk-read'); assert.match(t, /大会・遠征 2件・費用 2件/); assert.match(t, /¥212,000/); assert.ok((await a.evaluate(ts => ts.map(x => csTime(new Date(x).toISOString())), [from, upto])).some(x => t.includes('最後に読まれた日時' + x)), t); assert.match(await a.textContent('#lk-receipt'), /取り込み済み/);
    assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出した');
    await a.locator('#lk-root').screenshot({ path: path.join(OUT, 'links-studio' + (WEBKIT ? '-webkit' : '') + '.png') });
    // 取り込めなかったとき：理由を日本語で出す。知らない理由は「取り込めませんでした」だけ。返事が無いまま2日たったら、日時とともに知らせる
    const bad = async error => { assert.strictEqual((await studio(1, { received_at: '2027-01-26T21:07:12.345Z', status: 'failed', error, costs: undefined })).error, undefined); await links(a, '#lk-read'); return a.textContent('#lk-receipt'); };
    assert.match(await bad('count_mismatch'), /取り込めませんでした。件数か合計が合いませんでした。前に取り込んだ費用は/);
    for (const e of ['some_new_reason', 'constructor']) { const m = await bad(e); assert.match(m, /取り込めませんでした。前に取り込んだ費用は/); assert.ok(!m.includes(e)); }
    assert.strictEqual(await a.locator('#lk-late').count(), 0);
    const L = env.SYNC.owner.link, keep = [L.get('studio'), L.get('received_at')], old = Date.now() - 3 * 86400000, was = new Date(old);
    L.set('received_at', was.toISOString()); L.set('studio', Object.assign({}, keep[0], { keys: keep[0].keys.map(k => Object.assign({}, k, { at: old })) })); await studio(1, null);
    await links(a, '#lk-late'); assert.match(await a.textContent('#lk-late'), /2日以上、PRIVATE STUDIO に取り込まれていません/); assert.match(await a.textContent('#lk-receipt'), /結果は、まだ届いていません/);
    assert.ok((await a.textContent('#lk-read')).includes('最後に取り込まれた日時' + await a.evaluate(t => csTime(t), was.toISOString()))); assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出した');
    await a.locator('#lk-root').screenshot({ path: path.join(OUT, 'links-late' + (WEBKIT ? '-webkit' : '') + '.png') });
    L.set('studio', keep[0]); L.set('received_at', keep[1]); await studio(1); await links(a, '#lk-read'); assert.strictEqual(await a.locator('#lk-late').count(), 0);
    // 読むだけ：もう一度読んでも番号も合計も変わらず、同期しても写しを送り直さない
    const n = calls(/copy/); await settle(a, b, a); assert.strictEqual(calls(/copy/), n); assert.strictEqual((await studio(1)).snapshot_id, j.snapshot_id);
  });

  await step('K3. iPhone だけで直した内容が Mac を開かずに届く。古い内容の Mac は写しを戻さない。削除は0円', async () => {
    await put(a, { id: 'c1', tripId: 't1', amount: 30000, jpy: 30000 }); await settle(a);
    assert.strictEqual((await studio(1)).amt.c1, 't1:30000');
    // Mac は iPhone の変更をまだ受け取っていない。Mac で別の費用を足して同期 → 両方の変更が入る
    await put(b, { id: 'c4', tripId: 't1', amount: 500, jpy: 500 }); await settle(b); let j = await studio(1);
    assert.deepStrictEqual([j.amt.c1, j.amt.c4], ['t1:30000', 't1:500']);
    await b.evaluate(() => Store.trash('tx', 'c4')); await settle(b); assert.strictEqual((await studio(1)).amt.c4, 't1:0');
    // ごみ箱から完全に消しても、0円の行は残る
    await b.evaluate(() => Store.hardDelete('tx', 'c4')); await settle(b, a); assert.strictEqual((await studio(1)).amt.c4, 't1:0');
    // 行ごとの変更日時：Mac で直してまだ同期していない費用の予備のファイルは、後から作られた iPhone の写しより新しい。同期すれば写しも追いつく
    await b.context().setOffline(true); await put(b, { id: 'c1', tripId: 't1', amount: 28000, jpy: 28000 });
    const file = await b.evaluate(() => StudioExport.make({ type: 'all' }, 'trip').file), row = (j, id) => j.costs.find(c => c.id === id);
    await put(a, { id: 'c2', tripId: 't2', amount: 180000, jpy: 180000, cat: '航空券' }); await settle(a); j = await studio(1);
    assert.ok(j.exported_at > file.exported_at && j.amt.c1 === 't1:30000' && row(j, 'c1').updated_at < row(file, 'c1').updated_at, '行ごとに比べても古い金額が勝つ');
    await b.context().setOffline(false); await settle(b); j = await studio(1); assert.strictEqual(j.amt.c1, 't1:28000'); assert.ok(row(j, 'c1').updated_at >= row(file, 'c1').updated_at);
    await put(b, { id: 'c1', tripId: 't1', amount: 30000, jpy: 30000 }); await settle(b, a);
    // 自動で渡している間は「書き出し後に変わった費用」を出さない
    assert.ok(await a.evaluate(() => Links.studioOn()) && await b.evaluate(() => Links.studioOn()));
  });

  await step('K8. 両方の端末で同じ費用を違う金額に直したら、本人が選ぶまで前に渡した行のまま on_hold。選ぶと、選んだ金額と日時で届く（K-46）', async () => {
    await settle(a, b); const before = await studio(1), row = j => j.costs.find(c => c.id === 'c1'); assert.deepStrictEqual(before.on_hold, []);
    await a.context().setOffline(true); await b.context().setOffline(true);
    await put(a, { id: 'c1', amount: 31000, jpy: 31000 }); await put(b, { id: 'c1', amount: 32000, jpy: 32000 }); await put(b, { id: 'c2', memo: '別のメモ' }); await put(a, { id: 'c2', cat: '航空券・荷物' });
    await a.context().setOffline(false); await b.context().setOffline(false);
    await settle(a, b, a); let j = await studio(1);
    assert.deepStrictEqual(j.on_hold.map(x => [x.kind, x.id]), [['cost', 'c1']], '渡さない項目・別々の項目の直しで止めた'); assert.strictEqual(j.amt.c2, before.amt.c2); assert.strictEqual(j.costs.find(c => c.id === 'c2').category, '航空券・荷物');
    // 食い違いが分かる前に読まれた 30,000円の行のまま動かない
    const kept = row(j); assert.strictEqual(kept.amount_yen, 30000); await settle(b, a); assert.deepStrictEqual(row(await studio(1)), kept);
    const id = await b.evaluate(() => CloudSync.conflicts()[0].id); await b.evaluate(id => CloudSync.resolveConflict(id, { money: 0 }), id); await settle(b, a); j = await studio(1);
    const want = await a.evaluate(() => [Store.st.tx.get('c1').jpy, new Date(Store.st.tx.get('c1').updated).toISOString(), CloudSync.conflicts().length]);
    assert.deepStrictEqual(j.on_hold, []); assert.deepStrictEqual([row(j).amount_yen, row(j).updated_at, 0], want); assert.ok(row(j).updated_at > kept.updated_at && [31000, 32000].includes(want[0]));
    await put(b, { id: 'c1', amount: 30000, jpy: 30000 }); await put(b, { id: 'c2', cat: '航空券' }); await settle(b, a);
  });

  await step('K4. MY FENCING とつなぎ、打たずに遠征を作る。既存の遠征に結び付けると、費用が大会へ1回だけ移る', async () => {
    Object.assign(env, { LINK_SECRET: 'links-e2e-link-secret-0123456789abcdef', FENCING_URL: 'https://my-fencing.example/finance-export/v1' });
    await links(a, '#lk-f-key'); await a.click('#lk-f-key'); const hash = await a.textContent('#lk-f-hash'); assert.match(hash, /^[0-9a-f]{64}$/);
    await a.click('#lk-f-go'); await a.waitForSelector('#lk-f-error'); assert.match(await a.textContent('#lk-f-error'), /鍵が合いません/);
    F.hashes = [hash]; await a.click('#lk-f-go'); await a.waitForSelector('.toast:has-text("大会 3件を読みました")'); await a.waitForFunction(() => !document.querySelector('#lk-f-hash'));
    assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出した');
    await go(a, '#home'); await a.waitForSelector('text=MY FENCING の新しい大会');
    await go(a, '#trips'); await a.click('#trip-fencing'); await a.waitForSelector('.fi-row[data-id="f1"][data-status="similar"]');
    await a.click('.fi-row[data-id="f1"] [data-v="link:t2"]'); await a.click('.fi-row[data-id="f3"] [data-v="skip"]'); await a.click('#fi-go'); await a.waitForFunction(() => !document.querySelector('#fi-body'));
    const t = await a.evaluate(() => Store.all('trip').map(t => [t.id, t.name, t.start, t.end, t.city, t.fencingId || '']).sort());
    assert.deepStrictEqual(t, [['pf_f2', '【架空】カピバラ杯', '2027-03-05', '2027-03-07', '架空市A', 'f2'], ['t1', '架空合宿', '2027-01-20', '2027-01-22', '架空市B', ''], ['t2', 'ペンギン遠征', '2027-02-04', '2027-02-08', '架空市A', 'f1']]);
    await settle(a); const j = await studio(1);
    assert.strictEqual(j.amt.c2, 'f1:180000'); assert.strictEqual(j.costs.filter(c => c.id === 'c2').length, 1); assert.strictEqual(j.counts.costs_total_yen, 210000);
    assert.deepStrictEqual(j.removed.map(r => [r.id, r.reason, r.merged_into]), [['t2', 'merged', 'f1']]); assert.deepStrictEqual(j.events.map(e => e.id), ['t1']);
    // 登録しないと決めた大会は、変わらない限りホームに出し続けない
    await go(a, '#home'); await a.waitForTimeout(400); assert.strictEqual(await a.locator('text=MY FENCING の新しい大会').count(), 0);
  });

  await step('K5. 2台で同じ大会を取り込んでも1件・競合なし。大会の変更は選んだときだけ。中止でも遠征と費用は残る', async () => {
    F.snap = 's2'; F.events.push(ev('f4', '【架空】アザラシ杯', '2027-05-07', '2027-05-09')); F.events[1].ends_on = '2027-03-08';
    await links(b, '#lk-f-go'); // Mac には鍵も値も入れない。同じサーバーにつながっているだけで使える
    for (const p of [a, b]) { await go(p, '#trips'); await p.click('#trip-fencing'); await p.waitForSelector('#fi-body'); await p.waitForSelector('.fi-row[data-id="f4"]'); }
    // a・b とも、相手の結果を受け取る前の画面から同じ大会を作る
    for (const p of [a, b]) { await p.click('.fi-row[data-id="f4"] [data-v="new"]').catch(() => {}); if (!(await p.locator('.fi-row[data-id="f4"] [data-v="new"].on, .fi-row[data-id="f4"] [data-v="new"][aria-pressed="true"]').count())) await p.click('.fi-row[data-id="f4"] [data-v="new"]'); await p.click('.fi-row[data-id="f3"] [data-v="skip"]').catch(() => {}); await p.click('#fi-go'); await p.waitForFunction(() => !document.querySelector('#fi-body')); }
    await settle(a, b, a);
    for (const p of [a, b]) { assert.strictEqual(await p.evaluate(() => Store.all('trip').filter(t => t.fencingId === 'f4').length), 1); assert.strictEqual((await p.evaluate(() => CloudSync.conflicts().filter(c => c.kind === 'misc' && c.rid !== 'settings').map(c => JSON.stringify([c.kept, c.local, c.remote])).join())), '', '競合の控えができた'); assert.strictEqual(await p.evaluate(() => Store.st.misc.get('pf_f2').end), '2027-03-07', '選んでいないのに変わった'); }
    // 日程を MY FENCING で確認中の大会は、そう出し、本人が選ばない限り作らない
    F.snap = 's2h'; F.on_hold = [{ kind: 'event', id: 'f3', since: '2027-01-02T00:00:00Z' }]; await go(a, '#trips'); await a.click('#trip-fencing'); await a.waitForSelector('.fi-row[data-id="f3"] .fi-hold'); assert.strictEqual(await a.locator('.fi-hold').count(), 1); assert.strictEqual(await a.locator('.fi-row[data-id="f3"] [data-v="skip"].on').count(), 1); F.on_hold = [];
    F.snap = 's3'; F.events = F.events.filter(e => e.id !== 'f1'); F.removed = [{ id: 'f1', reason: 'cancelled', at: '2027-01-02T00:00:00Z' }];
    await go(a, '#trips'); await a.click('#trip-fencing'); await a.waitForSelector('#fi-removed'); assert.match(await a.textContent('#fi-removed'), /ペンギン遠征/); await a.evaluate(() => Sheet.closeAll());
    assert.ok(await a.evaluate(() => !Store.st.misc.get('t2').del && Store.st.tx.get('c2').tripId === 't2'));
  });

  await step('K6. 失敗は理由を出すだけで、同期とデータに影響しない。ファイルも使える', async () => {
    F.down = true; await go(a, '#trips'); await a.click('#trip-fencing'); await a.waitForSelector('#fi-fail'); assert.match(await a.textContent('#fi-fail'), /つながりませんでした/);
    await Promise.all([a.waitForEvent('filechooser'), a.click('#fi-file')]); F.down = false;
    S.failCopy = true; await put(a, { id: 'c5', tripId: 't1', amount: 700, jpy: 700 }); await settle(a);
    let s = await a.evaluate(() => CloudSync.status()); assert.strictEqual(s.lastError, null, '写しの失敗が同期の失敗として出た'); assert.ok(!('c5' in (await studio(1)).amt));
    S.failCopy = false; await settle(a); assert.strictEqual((await studio(1)).amt.c5, 't1:700', '次の同期でやり直していない');
  });

  await step('K7. 時間がたった後の鍵の入れ替えは本人確認をやり直す。前の鍵は使えなくなり、切るとすぐ止まる', async () => {
    const real = Date.now; Date.now = () => real() + 11 * 60000; // サーバー側の時計だけを進める
    try {
      await links(a, '#lk-renew'); await a.click('#lk-renew summary'); await a.fill('#lk-hash', sha(studioKey(2))); await a.click('#lk-reg'); await a.click('#dlg-ok');
      await a.waitForSelector('#ai-login-code'); assert.ok(!('error' in (await studio(1)))); assert.deepStrictEqual(await studio(2), { error: 'key_invalid' }, '本人確認の前に登録された');
      await codeLogin(a); await a.waitForSelector('#lk-switching', { timeout: 10000 });
      assert.ok(!('error' in (await studio(2)))); assert.deepStrictEqual(await studio(1), { error: 'key_invalid' });
      await links(a, '#lk-off'); await a.click('#lk-off'); await a.click('#dlg-ok'); await a.waitForFunction(() => !document.querySelector('#lk-off')); assert.deepStrictEqual(await studio(2), { error: 'key_invalid' });
      const n = calls(/copy/); await put(a, { id: 'c6', tripId: 't1', amount: 1, jpy: 1 }); await settle(a, b); assert.strictEqual(calls(/copy/), n, '切った後に写しを送った'); assert.ok(!(await b.evaluate(() => Links.studioOn())));
    } finally { Date.now = real; }
  });

  assert.deepStrictEqual(errors, []);
  await A.ctx.close(); await B.ctx.close(); proxy.close(); serverProc.kill();
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' links passed' + (WEBKIT ? '（iPhone 側 WebKit）' : ''));
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
