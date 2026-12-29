/* 費用の自動の読み込みを、始めてから止めて前の版に戻すまで通しで行う E2E（2026-12-29、K-47）。
   本物の中継サーバーのコードと、実際の画面2つ（iPhone と Mac）を使う。PRIVATE STUDIO は、この中の代役（ID ごとに1行を持ち、変更日時が新しい行だけを入れ替える）。データと鍵はすべて架空で、外部には接続しない。
   L1〜L7 は1つの続きもので、毎回「PRIVATE STUDIO に入っている金額」がアプリの内容と一致すること（二重・古い金額の残りがない）と、渡してよい項目だけが出ることを確かめる。
   L1. 設定が off の間は何も出ない。on にしてつなぐと、結び付いた費用だけが1回ずつ入る
   L2. 金額の変更・削除・ごみ箱から戻す・遠征の付け替え・結び付けの解除が、同じ ID の1行のまま届く
   L3. 鍵を入れ替えても、二重にならず続きから読める。前の鍵と、一度使った値は使えない
   L4. 「つながりを切る」と、すぐに読めなくなる。止めている間の変更は、つなぎ直すと追いつく
   L5. サーバーの設定を off にすると全体が止まり、同期はそのまま動く。on に戻すと同じ鍵で続きから読める
   L6. 切ってから、アプリを v2.19.0・サーバーを前の版に戻しても、データは変わらず同期できる。もう一度新しい版にしてつなぐと、前の版での変更・完全な削除まで追いつく
   L7. 切らずにアプリだけ戻すと、古い金額が読まれ続ける（だから先に切る）。新しい版に戻して同期すると直る
   実行: node test/linkflow-e2e.js（ポート LINKFLOW_E2E_PORT、既定 8931。LINKFLOW_BROWSER=webkit で iPhone 側を Safari と同じエンジン） */
const { chromium, webkit } = require('playwright');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const { execSync } = require('child_process'), { pathToFileURL } = require('url');
const WEBKIT = process.env.LINKFLOW_BROWSER === 'webkit', ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out-real'), PORT = +process.env.LINKFLOW_E2E_PORT || 8931, BASE = `http://localhost:${PORT}/keihi-app/`;
const OLD_APP = '0c7f8c6', OLD_WORKER = '7bd30a9'; // v2.19.0 と、ほかのアプリとのつながりを含まない中継サーバー（戻す先）
const SETUP = 'linkflow-e2e-setup-code-0123456789', results = [];
const sha = s => crypto.createHash('sha256').update(s).digest('hex'), studioKey = n => 'linkflow-e2e-key-' + String(n).padStart(32, '0');
let failed = false;
async function step(name, f) {
  if (failed) { results.push(['FAIL', name]); console.log('SKIP', name, '（前の手順が失敗したため）'); return; } // 続きものなので、失敗の後は行わない
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { failed = true; results.push(['FAIL', name]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 14).join('\n     ')); }
}
/* 配信するアプリの版を途中で切り替えられる静的サーバー */
let root = ROOT;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const app = http.createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]).replace(/^\/keihi-app\//, '') || 'index.html', f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' }); fs.createReadStream(f).pipe(res);
});
const extract = (commit, what) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-linkflow-')); execSync(`git archive ${commit} ${what} | tar -x -C "${d}"`, { cwd: ROOT, stdio: 'pipe' }); return d; };

(async () => {
  fs.mkdirSync(OUT, { recursive: true }); process.removeAllListeners('warning');
  const oldApp = extract(OLD_APP, 'index.html manifest.json service-worker.js js vendor icons'), oldWorker = extract(OLD_WORKER, 'worker js');
  fs.symlinkSync(path.join(ROOT, 'worker', 'node_modules'), path.join(oldWorker, 'worker', 'node_modules'));
  const load = async dir => { const at = f => import(pathToFileURL(path.join(dir, 'worker', 'src', f)).href); return { handle: (await at('index.js')).handle, Guard: (await at('guard.js')).Guard, SyncStore: (await at('sync.js')).SyncStore }; };
  const { sqliteStorage } = await import('../worker/test/sqlite-do.js');
  /* サーバーの保存先（SQLite と本人確認の記録）は1つのまま、動かすコードだけを入れ替える＝Cloudflare での公開と同じ */
  const sqlite = new Map(), store = new Map(), storage = n => { if (!sqlite.has(n)) sqlite.set(n, sqliteStorage().storage); return sqlite.get(n); };
  const vars = { SETUP_CODE: SETUP, ALLOW_CODE_LOGIN: 'true', ALLOWED_ORIGINS: 'http://localhost:' + PORT, RP_ID: 'localhost', STUDIO_EXPORT: 'off' };
  let W, env;
  const deploy = async (dir, over) => {
    W = await load(dir); env = Object.assign({}, vars, over); const objs = new Map();
    const guard = new W.Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
    env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => guard.fetch(new Request(u, i)) }) };
    env.SYNC = { idFromName: n => n, get: n => { if (!objs.has(n)) objs.set(n, new W.SyncStore({ storage: storage(n) }, env)); return { fetch: (u, i) => objs.get(n).fetch(new Request(u, i)) }; } };
    env.owner = () => objs.get('owner');
  };
  await deploy(ROOT);
  let copies = 0;
  const relay = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.method === 'POST' && req.url.endsWith('/studio/copy')) copies++;
    const r = await W.handle(new Request('http://localhost' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks) }), env, {});
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => relay.listen(0, r)); await new Promise(r => app.listen(PORT, r));
  const RELAY = 'http://localhost:' + relay.address().port;

  /* PRIVATE STUDIO の代役。渡してよい項目だけか・件数と合計が合うかを毎回確かめ、ID ごとに1行だけを持つ */
  const book = new Map(), keysOf = o => Object.keys(o).sort();
  const ALLOW = { top: ['format', 'source', 'exported_at', 'snapshot_id', 'counts', 'events', 'trips', 'costs', 'removed', 'on_hold', 'not_exported', 'data_as_of', 'generator', 'app_version', 'scope', 'period'], event: ['id', 'kind', 'title', 'starts_on', 'ends_on', 'place', 'updated_at'], cost: ['id', 'event_id', 'spent_on', 'category', 'amount_yen', 'updated_at'], removed: ['id', 'reason', 'merged_into', 'at'] };
  const read = async n => {
    const l = env.owner && env.owner() && env.owner().link; if (l) l.rate.n = 0; // 試験は人より速く読むので、1分あたりの回数だけを戻す
    const headers = { authorization: 'Bearer ' + studioKey(n) }, r = await W.handle(new Request('http://localhost/studio-export/v1', { headers }), env, {}), raw = await r.text(), j = JSON.parse(raw);
    if (r.status !== 200) return { status: r.status, error: j.error };
    for (const [list, allow] of [[[j], ALLOW.top], [j.events, ALLOW.event], [j.costs, ALLOW.cost], [j.removed, ALLOW.removed]]) for (const o of list) assert.deepStrictEqual(keysOf(o).filter(k => !allow.includes(k)), [], '渡してはいけない項目');
    // 日時のミリ秒と乱数の番号には、たまたま同じ数字が入ることがあるので除いて見る
    assert.ok(!/ひみつ|架空商店|架空カード|777|888/.test(raw.replace(/"[0-9a-f]{32}"|"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '""')), '渡してはいけない内容: ' + raw);
    assert.deepStrictEqual([j.counts.costs, j.counts.costs_total_yen, new Set(j.costs.map(c => c.id)).size], [j.costs.length, j.costs.reduce((s, c) => s + c.amount_yen, 0), j.costs.length]);
    const n3 = { received: j.costs.length, added: 0, updated: 0, same: 0 };
    for (const c of j.costs) { const o = book.get(c.id); if (!o) n3.added++; else if (c.updated_at > o.updated_at) n3.updated++; else { assert.deepStrictEqual(c, o, '内容が変わったのに変更日時が進んでいない'); n3.same++; } book.set(c.id, c); }
    assert.strictEqual((await W.handle(new Request('http://localhost/studio-export/v1/receipt', { method: 'POST', headers, body: JSON.stringify({ snapshot_id: j.snapshot_id, status: 'ok', costs: n3 }) }), env, {})).status, 200);
    return Object.assign(n3, { status: 200, snapshot: j.snapshot_id });
  };
  /* PRIVATE STUDIO に入っている内容（0円の行は「0」）。二重があれば行の数で分かる */
  const inStudio = () => Object.fromEntries([...book.values()].sort((x, y) => (x.id < y.id ? -1 : 1)).map(c => [c.id, c.amount_yen ? c.event_id + ':' + c.amount_yen : 0]));

  const errors = [];
  async function launch(name) {
    const dir = path.join(OUT, 'profile-linkflow-' + name + (WEBKIT ? '-webkit' : '')); fs.rmSync(dir, { recursive: true, force: true });
    const ctx = WEBKIT && name === 'iphone' ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      : await chromium.launchPersistentContext(dir, { viewport: name === 'iphone' ? { width: 390, height: 844 } : { width: 1200, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
    const page = await ctx.newPage(); page.on('pageerror', e => { if (!/access control checks|Failed to fetch|NetworkError|Load failed/.test(e.message)) errors.push(name + ': ' + e.message); });
    await page.goto(BASE, { waitUntil: 'networkidle' }); await ready(page); return page;
  }
  const ready = p => p.waitForSelector('#app:not([hidden])', { timeout: 20000 });
  const settle = async (...ps) => { for (const p of ps) { await p.evaluate(() => CloudSync.syncNow()); await p.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && !s.pending; }); assert.strictEqual(await p.evaluate(() => CloudSync.status().lastError), null, '同期の失敗'); } };
  /* 端末への書き込みが終わるまで待つ。待たずに開き直すと、書き込みの途中の記録が無くなることがある（2026-12-29、WebKit） */
  const put = (p, t) => p.evaluate(async t => { Store.put('tx', Object.assign({ kind: 'exp', date: '2027-02-03', cur: 'JPY', rate: 1, cat: '交通費', payee: '架空商店', memo: 'ひみつのメモ', method: '架空カード' }, Store.st.tx.get(t.id), t)); await Store.flush(); }, t);
  const yen = (id, y, o) => Object.assign({ id, amount: y, jpy: y }, o);
  const config = async (p, sel, state) => { await p.reload({ waitUntil: 'networkidle' }); await ready(p); await p.evaluate(() => { Sheet.closeAll(); location.hash = '#config'; }); await p.waitForSelector(sel, { timeout: 10000, state }); };
  const connect = async p => {
    await config(p, '#cs-cf-url'); await p.fill('#cs-cf-url', RELAY); await p.click('#cs-cf-save'); await p.click('#cs-cf-login'); await p.click('#ai-login-code'); await p.waitForSelector('#ai-setup-code'); await p.fill('#ai-setup-code', SETUP); await p.click('#ai-code-login'); await p.click('#dlg-ok');
    await p.waitForFunction(() => CloudSync.status().signedIn && CloudSync.status().lastSyncAt && !CloudSync.status().busy, null, { timeout: 15000 });
  };
  const register = async (p, n) => { await config(p, '#lk-hash'); await p.fill('#lk-hash', sha(studioKey(n))); await p.click('#lk-reg'); await p.click('#dlg-ok'); await p.waitForSelector('#lk-copy:has-text("次に渡す内容")', { timeout: 15000 }); };
  const cut = async p => { await config(p, '#lk-off'); await p.click('#lk-off'); await p.click('#dlg-ok'); await p.waitForFunction(() => !document.querySelector('#lk-off')); };
  const swap = async (dir, want, ...ps) => {
    root = dir;
    for (const p of ps) {
      let v = ''; for (const end = Date.now() + 60000; Date.now() < end && v !== want;) try { await p.reload({ waitUntil: 'networkidle' }); await ready(p); await p.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {}); await p.waitForTimeout(1500); v = await p.evaluate(() => APP_VERSION); } catch (e) { }
      assert.strictEqual(v, want, '版が切り替わらない'); await p.waitForFunction(() => Store.st && Store.st.tx && Store.st.tx.get('n1'), null, { timeout: 30000 });
    }
  };
  /* 端末の中のすべての記録。同期の控え（_sync）は端末ごとに違ってよいので除く。完全に消した記録は、受け取った側だけに印が残る */
  const snap = p => p.evaluate(() => JSON.stringify([Store.st.tx, Store.st.misc].map(m => [...m.values()].filter(x => x.id !== 'settings' && !x.purged).sort((x, y) => (x.id < y.id ? -1 : 1)).map(x => Object.keys(x).filter(k => k !== '_sync').sort().map(k => [k, x[k]])))));
  const a = await launch('iphone'), b = await launch('mac'), NEW = await a.evaluate(() => APP_VERSION);

  await step('L1. 設定が off の間は何も出ない。on にしてつなぐと、結び付いた費用だけが1回ずつ入る', async () => {
    await a.evaluate(async () => { for (const [id, name, start] of [['t1', '架空合宿', '2027-01-20'], ['t2', 'ペンギン遠征', '2027-02-04']]) Store.put('misc', { id, _t: 'trip', name, kind: '大会', start, end: start, city: '架空市B', country: '架空国', memo: 'ひみつ' }); await Store.flush(); });
    for (const t of [yen('c1', 32000, { tripId: 't1' }), yen('c2', 180000, { tripId: 't2' }), yen('c3', 4000, { tripId: 't1' }), yen('c4', 600, { tripId: 't1' }), yen('n1', 777, { tripId: '' }), yen('i1', 888, { kind: 'inc', tripId: 't1' })]) await put(a, t);
    await connect(a); await connect(b); await settle(a, b);
    for (const p of [a, b]) assert.deepStrictEqual(await p.evaluate(() => [Store.st.tx.size, Store.all('trip').length]), [6, 2], '端末の中の記録が足りない');
    await config(a, '#lk-root', 'attached'); await a.waitForTimeout(800); assert.strictEqual(await a.locator('#lk-root:not([hidden])').count(), 0); assert.deepStrictEqual(await read(1), { status: 404, error: 'not_found' }); assert.strictEqual(copies, 0);
    await deploy(ROOT, { STUDIO_EXPORT: 'on' }); assert.deepStrictEqual(await read(1), { status: 401, error: 'key_invalid' }, 'つなぐ前に読めた');
    await register(a, 1); const r = await read(1); assert.deepStrictEqual([r.received, r.added], [4, 4]);
    assert.deepStrictEqual(inStudio(), { c1: 't1:32000', c2: 't2:180000', c3: 't1:4000', c4: 't1:600' });
    const again = await read(1); assert.deepStrictEqual([again.added, again.updated, again.same, again.snapshot], [0, 0, 4, r.snapshot], '読むたびに変わる');
  });

  await step('L2. 金額の変更・削除・ごみ箱から戻す・遠征の付け替え・結び付けの解除が、同じ ID の1行のまま届く', async () => {
    await put(a, yen('c1', 30000)); await put(b, { id: 'c2', tripId: 't1' }); await b.evaluate(async () => { Store.trash('tx', 'c3'); await Store.flush(); }); await put(b, { id: 'c4', tripId: '' }); await settle(a, b, a);
    assert.deepStrictEqual([(await read(1)).added, inStudio()], [0, { c1: 't1:30000', c2: 't1:180000', c3: 0, c4: 0 }]);
    await a.evaluate(async () => { Store.restore('tx', 'c3'); await Store.flush(); }); await put(a, { id: 'c2', tripId: 't2' }); await put(a, yen('c4', 650, { tripId: 't2' })); await settle(a, b);
    assert.deepStrictEqual([(await read(1)).added, inStudio()], [0, { c1: 't1:30000', c2: 't2:180000', c3: 't1:4000', c4: 't2:650' }]);
  });

  await step('L3. 鍵を入れ替えても、二重にならず続きから読める。前の鍵と、一度使った値は使えない', async () => {
    await config(a, '#lk-renew'); await a.click('#lk-renew summary'); await a.fill('#lk-hash', sha(studioKey(2))); await a.click('#lk-reg'); await a.click('#dlg-ok'); await a.waitForSelector('#lk-switching', { timeout: 10000 });
    assert.strictEqual((await read(1)).same, 4, '入れ替えの間に読めなくなった'); const r = await read(2); assert.deepStrictEqual([r.added, r.updated, r.same], [0, 0, 4]); assert.strictEqual((await read(1)).error, 'key_invalid');
    await config(a, '#lk-renew'); await a.click('#lk-renew summary'); await a.fill('#lk-hash', sha(studioKey(1))); await a.click('#lk-reg'); await a.click('#dlg-ok'); await a.waitForSelector('.toast:has-text("登録したことがあります")'); assert.strictEqual((await read(1)).error, 'key_invalid'); assert.strictEqual((await read(2)).same, 4);
  });

  await step('L4. 「つながりを切る」と、すぐに読めなくなる。止めている間の変更は、つなぎ直すと追いつく', async () => {
    await cut(a); assert.strictEqual((await read(2)).error, 'key_invalid');
    const n = copies, was = inStudio(); await put(b, yen('c1', 29000)); await b.evaluate(async () => { Store.trash('tx', 'c2'); await Store.flush(); }); await put(b, yen('c5', 1200, { tripId: 't2' })); await settle(b, a); assert.strictEqual(copies, n, '止めている間に写しを送った'); assert.deepStrictEqual(inStudio(), was);
    await register(b, 3); const r = await read(3); assert.deepStrictEqual([r.added, r.updated, r.same], [1, 2, 2]);
    assert.deepStrictEqual(inStudio(), { c1: 't1:29000', c2: 0, c3: 't1:4000', c4: 't2:650', c5: 't2:1200' });
  });

  await step('L5. サーバーの設定を off にすると全体が止まり、同期はそのまま動く。on に戻すと同じ鍵で続きから読める', async () => {
    await deploy(ROOT, { STUDIO_EXPORT: 'off' }); assert.strictEqual((await read(3)).status, 404); await put(a, yen('c1', 28000)); await settle(a, b); assert.strictEqual(await b.evaluate(() => Store.st.tx.get('c1').jpy), 28000);
    await config(a, '#lk-root', 'attached'); await a.waitForTimeout(800); assert.strictEqual(await a.locator('#lk-root:not([hidden])').count(), 0);
    await deploy(ROOT, { STUDIO_EXPORT: 'on' }); await settle(a); const r = await read(3); assert.deepStrictEqual([r.added, r.updated], [0, 1]); assert.strictEqual(inStudio().c1, 't1:28000');
  });

  await step('L6. 切ってから、アプリを v2.19.0・サーバーを前の版に戻しても、データは変わらず同期できる。新しい版でつなぎ直すと、前の版での変更・完全な削除まで追いつく', async () => {
    await cut(a); await settle(a, b); const before = [await snap(a), await snap(b)]; assert.strictEqual(before[0], before[1]);
    await deploy(oldWorker); await swap(oldApp, '2.19.0', a, b); assert.deepStrictEqual([await snap(a), await snap(b)], before, '前の版に戻したらデータが変わった');
    assert.ok(![200].includes((await read(3)).status)); await settle(a, b);
    await put(a, yen('c1', 27000)); await put(b, { id: 'c3', tripId: 't2' }); await b.evaluate(async () => { Store.trash('tx', 'c5'); await Store.flush(); }); await settle(a, b, a); await b.evaluate(() => Store.hardDelete('tx', 'c5')); await settle(b, a);
    const mid = await snap(a); assert.strictEqual(await snap(b), mid);
    await deploy(ROOT, { STUDIO_EXPORT: 'on' }); await swap(ROOT, NEW, a, b); await settle(a, b); assert.deepStrictEqual([await snap(a), await snap(b)], [mid, mid], '新しい版にしたらデータが変わった');
    assert.strictEqual((await read(3)).error, 'key_invalid', '切った鍵が、戻した後に使えた'); await register(a, 4); assert.strictEqual((await read(4)).added, 0);
    assert.deepStrictEqual(inStudio(), { c1: 't1:27000', c2: 0, c3: 't2:4000', c4: 't2:650', c5: 0 });
  });

  await step('L7. 切らずにアプリだけ戻すと、古い金額が読まれ続ける（だから先に切る）。新しい版に戻して同期すると直る', async () => {
    await swap(oldApp, '2.19.0', a, b); await put(a, yen('c1', 26000)); await settle(a, b); await read(4); assert.strictEqual(inStudio().c1, 't1:27000');
    await swap(ROOT, NEW, a, b); await settle(a, b); assert.strictEqual((await read(4)).added, 0); assert.deepStrictEqual(inStudio(), { c1: 't1:26000', c2: 0, c3: 't2:4000', c4: 't2:650', c5: 0 });
    assert.strictEqual(await a.evaluate(() => CloudSync.conflicts().length), 0);
  });

  if (!failed) assert.deepStrictEqual(errors, []);
  await a.context().close(); await b.context().close(); relay.close(); app.close(); for (const d of [oldApp, oldWorker]) fs.rmSync(d, { recursive: true, force: true });
  const bad = results.filter(r => r[0] === 'FAIL').length;
  console.log('\n' + (results.length - bad) + '/' + results.length + ' linkflow passed' + (WEBKIT ? '（iPhone 側 WebKit）' : '')); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
