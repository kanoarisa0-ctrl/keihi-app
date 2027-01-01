/* 本番 v2.19.0・v2.20.0 の候補・この版（次の版の候補）を並べて、連携と同期に影響が無いことを確かめる E2E。データはすべて架空。外部には接続しない。
   Z1. 新しい機能を使わなければ、PRIVATE STUDIO 用の書き出し・HP と受け渡す支援者の CSV・取引の Excel・確定申告の Excel と仕訳が、3つの版で1文字も変わらない
   Z2. 新しい機能を使っても、PRIVATE STUDIO に渡す費用と確定申告の金額は、前の2つの版が同じデータから作るものと同じ
   Z3. iPhone がこの版・Mac が前の版（v2.19.0 と v2.20.0 の候補）・サーバーが本番のままで同期しても、Mac で直した後に新しい項目が消えず、金額が変わらない
   Z4. 版が混ざったまま両方の端末で同時に直しても、金額・受け取り・取引が消えない
   実行: node test/compat-e2e.js（COMPAT_E2E_PORT から3つ、既定 8961〜。COMPAT_BROWSER=webkit で、この版の側を Safari と同じエンジンに。git の履歴が要る） */
const pw = require('playwright'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { execSync } = require('child_process');
const WEBKIT = process.env.COMPAT_BROWSER === 'webkit', PORT = +process.env.COMPAT_E2E_PORT || 8961, NEW = path.join(__dirname, '..'), SETUP = 'compat-e2e-setup-code-0123456789';
const PROD = 'a43f1bb', CAND = '473dfd3'; // 本番 v2.19.0（2026-12-31 公開）、v2.20.0 の候補
const results = [], TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 22).join('\n     ')); } }
const files = (root, port) => new Promise(ok => { const s = http.createServer((q, r) => { const p = decodeURIComponent(q.url.split('?')[0]).replace('/keihi-app/', '') || 'index.html', f = path.join(root, p); if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r); }).listen(port, () => ok(s)); });
(async () => {
  process.removeAllListeners('warning');
  const tmp = [], out = (c, what) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-compat-')); tmp.push(d); execSync(`git archive ${c} ${what} | tar -x -C "${d}"`, { cwd: NEW, stdio: 'pipe' }); return d; };
  const app = 'index.html manifest.json service-worker.js js vendor icons', dirs = [NEW, out(CAND, app), out(PROD, app)], prodSrv = out(PROD, 'worker js');
  fs.symlinkSync(path.join(NEW, 'worker/node_modules'), path.join(prodSrv, 'worker/node_modules'));
  const servers = []; for (let i = 0; i < 3; i++) servers.push(await files(dirs[i], PORT + i));
  const chrome = await pw.chromium.launch({ executablePath: '/opt/pw-browsers/chromium' }), mine = WEBKIT ? await pw.webkit.launch() : chrome, errors = [];
  const open = async i => {
    const ctx = await (i ? chrome : mine).newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' }), page = await ctx.newPage();
    page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(i + ': ' + e.message); });
    await page.goto(`http://localhost:${PORT + i}/keihi-app/`, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])'); return page;
  };
  /* 今の版の画面が作りうる、いろいろな形の記録。use=true なら新しい機能も使う */
  const seed = (page, use) => page.evaluate(async use => {
    const P = (k, o) => Store.putRaw(k, Object.assign({ created: '2027-01-05T00:00:00.000Z', updated: '2027-01-05T00:00:00.000Z' }, o));
    P('misc', { id: 'T', _t: 'trip', name: '架空オープン', start: '2027-02-01', end: '2027-02-05', fencingId: 'fx-1' });
    P('misc', Object.assign({ id: 'P', _t: 'proj', name: '架空の活動', type: 'その他', scope: '個人' }, use ? { budget: 90000, start: '2027-01-01', end: '2027-12-31' } : {}));
    P('misc', { id: 'S', _t: 'sup', name: '架空 応援太郎', contact: 'x@example.invalid', date: '2027-01-10', amount: 20000, tickets: 2, payStatus: 'paid', paidDate: '2027-01-11', memo: '' });
    P('rc', { id: 'rr', status: 'new', name: '架空.png', txId: null, ...(use ? { send: 'company' } : {}) });
    P('misc', { id: 'U', _t: 'use', supId: 'S', date: '2027-01-20', count: 1, memo: '' });
    P('misc', { id: 'B', _t: 'batch', title: '申請1', target: 'adv_company', txIds: ['f'], filedDate: '2027-02-10', status: 'filed', ...(use ? { got: [{ date: '2027-02-12', amount: 1000 }] } : {}) });
    const t = (id, jpy, o) => P('tx', Object.assign({ id, kind: 'exp', date: '2027-02-02', cur: 'JPY', rate: 1, amount: jpy, jpy, cat: '交通費', payee: '架空商店' + id, burden: 'self', tax: 'target', receiptIds: [] }, o));
    t('s', 1200, { tripId: 'T', projId: 'P' }); t('half', 3001, { taxRatio: 50 }); t('eur', 28.5, { cur: 'EUR', rate: 160, jpy: 4560, billed: 4700, fee: 90, method: 'クレジットカード', tripId: 'T' });
    t('miss', 10, { cur: 'EUR', rate: 0, jpy: 0, rateMissing: true, tripId: 'T' }); t('ref', 9000, { refundJpy: 2000, refunds: [{ date: '2027-02-20', jpy: 2000 }], tripId: 'T' }); t('co', 7000, { burden: 'company', tripId: 'T' });
    t('u', 5000, { burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T', projId: 'P' }); t('f', 6000, { burden: 'adv_company', settle: { status: 'filed', batchId: 'B', ...(use ? { net: true, got: 1000 } : {}) }, tripId: 'T', projId: 'P', ...(use ? { selfJpy: 500 } : {}) });
    t('d', 8000, { burden: 'adv_company', settle: { status: 'settled', date: '2027-02-15', amount: 7500 }, tripId: 'T' }); t('o', 2000, { burden: 'adv_other', settle: { status: 'unfiled' }, tripId: 'T', ...(use ? { claimTo: '架空協会' } : {}) });
    t('dep', 30000, { payStatus: 'unpaid', dueDate: '2027-03-01', bookDate: '2027-02-28', bill: { doc: 'invoice', stage: 'deposit' }, tripId: 'T' }); t('x', 400, { tax: 'exclude' });
    P('tx', { id: 'inc', kind: 'inc', date: '2027-01-10', cur: 'JPY', rate: 1, amount: 20000, jpy: 20000, cat: '応援金', payee: '架空 応援太郎', supId: 'S', payStatus: 'paid', paidDate: '2027-01-11', tax: 'target', incType: 'cash', incCls: 'misc', receiptIds: [] });
    await Store.flush();
  }, use);
  const outputs = page => page.evaluate(() => { const by = (a, b) => (a.id < b.id ? -1 : 1), l = Store.txs().sort(by), now = '2027-03-01T00:00:00.000Z', d = { trips: Store.all('trip'), ledger: Store.all('stexp') };
    return { studio: StudioCore.plan(Object.assign({}, d, { txs: l, period: { type: 'all' }, mode: 'trip', now })).file, sup: supRows(), xlsx: IO.txRows(l), tax: IO.taxWorkbook(2027), journal: IO.journalCsv(2027) }; });
  // 費用の updated_at は v2.20.0 の候補で足した項目（K-47）。本番 v2.19.0 と比べるときだけ除く
  const same = (x, i) => (i === 2 ? { ...x, costs: x.costs.map(({ updated_at, ...c }) => c) } : x);
  await step('Z1. 新しい機能を使わなければ、連携用の書き出し・CSV・確定申告の出力が、3つの版で同じ', async () => {
    const r = []; for (let i = 0; i < 3; i++) { const p = await open(i); await seed(p, false); r.push(await outputs(p)); await p.context().close(); }
    assert.ok(r[0].studio.costs.length >= 9 && r[0].sup.length === 1 && r[0].tax['仕訳（会計ソフト用）'].length > 4, '比べる中身がある');
    for (const i of [1, 2]) for (const k of Object.keys(r[0])) assert.deepStrictEqual(k === 'studio' ? same(r[0][k], i) : r[0][k], r[i][k], (i === 1 ? 'v2.20.0 の候補' : '本番 v2.19.0') + 'と違う: ' + k);
  });
  await step('Z2. 新しい機能を使っても、PRIVATE STUDIO に渡す費用と確定申告の金額は前の版と同じ', async () => {
    const r = []; for (let i = 0; i < 3; i++) { const p = await open(i); await seed(p, true); r.push(await outputs(p)); await p.context().close(); }
    for (const i of [1, 2]) { assert.deepStrictEqual(same(r[0].studio, i), r[i].studio); assert.deepStrictEqual(r[0].sup, r[i].sup); assert.strictEqual(r[0].journal, r[i].journal); assert.deepStrictEqual(r[0].tax['経費カテゴリー別'], r[i].tax['経費カテゴリー別']); }
  });
  for (const [i, ver] of [[2, '本番 v2.19.0'], [1, 'v2.20.0 の候補']]) {
    const load = f => import('file://' + path.join(prodSrv, 'worker', f)), { handle } = await load('src/index.js'), { Guard } = await load('src/guard.js'), { syncNs } = await load('test/sqlite-do.js');
    const env = { SETUP_CODE: SETUP, ALLOW_CODE_LOGIN: 'true', ALLOWED_ORIGINS: [0, 1, 2].map(n => 'http://localhost:' + (PORT + n)).join(','), RP_ID: 'localhost', SYNC_STORAGE_LIMIT_MB: '512' };
    const m = new Map(), g = new Guard({ storage: { get: async k => (m.has(k) ? structuredClone(m.get(k)) : undefined), put: async (k, v) => { m.set(k, structuredClone(v)); } } }, env);
    env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, o) => g.fetch(new Request(u, o)) }) }; env.SYNC = syncNs(env);
    const srv = http.createServer(async (q, s) => { const c = []; for await (const x of q) c.push(x); const r = await handle(new Request('http://localhost' + q.url, { method: q.method, headers: q.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(q.method) || !c.length ? undefined : Buffer.concat(c) }), env); s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer())); });
    await new Promise(r => srv.listen(0, r)); const url = 'http://localhost:' + srv.address().port;
    const a = await open(0), b = await open(i);
    const connect = async p => { await p.evaluate(() => { location.hash = '#config'; }); await p.fill('#cs-cf-url', url); await p.click('#cs-cf-save'); await p.click('#cs-cf-login'); await p.click('#ai-login-code'); await p.fill('#ai-setup-code', SETUP); await p.click('#ai-code-login'); await p.waitForSelector('#dlg-ok'); await p.click('#dlg-ok'); await p.waitForFunction(() => CloudSync.status().signedIn); };
    const sync = async p => { await p.evaluate(() => CloudSync.syncNow()); await p.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && s.pending === 0; }, null, { timeout: 30000 }); };
    const edit = async (p, id, v) => { await p.evaluate(id => { Sheet.closeAll(true); openTxForm('exp', Store.st.tx.get(id)); }, id); await p.waitForSelector('#tx-save'); await p.fill('#f-payee', v); await p.click('#tx-save'); await p.waitForFunction(([id, v]) => Store.st.tx.get(id).payee === v, [id, v]); };
    const state = p => p.evaluate(() => { const g = id => Store.st.tx.get(id), P = Store.st.misc.get('P'), l = Store.txs(); return { f: g('f').settle, o: g('o').claimTo, P: [P.budget, P.start, P.end], B: Store.st.misc.get('B').got, sum: l.reduce((n, t) => n + Calc.eff(t), 0), left: l.reduce((n, t) => n + Calc.unsettledOf(t), 0), n: l.length }; });
    let before;
    await step(`Z3. この版と ${ver} が混ざって同期しても（サーバーは本番のまま）、前の版で直した後に新しい項目が消えない`, async () => {
      await connect(a); await seed(a, true); await sync(a); await connect(b); await sync(b); before = await state(a); assert.strictEqual(before.n, 13);
      await b.evaluate(async () => { Store.put('rc', { ...Store.st.rc.get('rr'), keep: nowIso() }); await Store.flush(); });
      for (const id of ['f', 'o', 'u']) await edit(b, id, '前の版で直した' + id);
      await b.evaluate(() => { Sheet.closeAll(true); openProjForm(Store.st.misc.get('P')); }); await b.fill('#pj-memo', '前の版のメモ'); await b.click('#pj-save'); await b.evaluate(() => Store.flush());
      await sync(b); await sync(a); assert.deepStrictEqual(await state(a), before); assert.deepStrictEqual(await a.evaluate(() => [Store.st.rc.get('rr').send, !!Store.st.rc.get('rr').keep, SendGuard.kind('rr')]), ['company', true, 'company']); assert.strictEqual(await a.evaluate(() => Store.st.tx.get('o').payee + Store.st.misc.get('P').memo), '前の版で直したo前の版のメモ');
    });
    await step(`Z4. この版と ${ver} で同時に直しても、金額・受け取り・取引が消えない`, async () => {
      // この版で受け取りを足し、精算先を直す。同じときに、前の版で支払先を直す。先に送るのはこの版、合わせるのは前の版
      await a.evaluate(async () => { const f = Store.st.tx.get('f'), o = Store.st.tx.get('o'), B = Store.st.misc.get('B'); Store.put('tx', { ...f, settle: { ...f.settle, got: 2500 } }); Store.put('misc', { ...B, got: [...B.got, { date: '2027-02-20', amount: 1500 }] }); Store.put('tx', { ...o, claimTo: '架空クラブ' }); await Store.flush(); });
      const want = await state(a); await edit(b, 'f', '同時に直したf'); await edit(b, 'o', '同時に直したo');
      await sync(a); await sync(b); await sync(a); await sync(b); const x = await state(a), y = await state(b);
      if (x.o !== want.o) console.log('    （分かっている制限：精算先の名前は、前の版で合わせると直す前に戻ることがある → ' + x.o + '）');
      for (const s of [x]) { assert.deepStrictEqual([s.f, s.B, s.P, s.sum, s.left, s.n], [want.f, want.B, want.P, want.sum, want.left, want.n]); assert.ok(['架空クラブ', '架空協会'].includes(s.o), '精算先が空になった'); }
      assert.deepStrictEqual([y.f, y.o, y.B, y.n], [x.f, x.o, x.B, x.n], '両方の端末が同じ'); assert.strictEqual(await a.evaluate(() => Store.st.tx.get('f').payee), '同時に直したf');
    });
    await a.context().close(); await b.context().close(); srv.close();
  }
  await step('画面のエラーが無い', async () => assert.deepStrictEqual(errors, []));
  await chrome.close(); if (WEBKIT) await mine.close(); servers.forEach(s => s.close()); tmp.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
