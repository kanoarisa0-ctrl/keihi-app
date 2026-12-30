/* 同期の「競合」の知らせと、項目ごとの選択の E2E テスト（K-46、2026-12-24〜）。データはすべて架空。
   本物の中継サーバーのコードと、別々のプロファイル2つ（= iPhone と Mac）で、公開中の v2.17.0 で起きたこと
   （iPhone で直した金額が、Mac でメモを直すと表から消え、右上は「同期済み」のまま）を再現し、見つけて直せることを確かめる。
   実行: node test/conflict-e2e.js（CONFLICT_BROWSER=webkit で iPhone 側を Safari と同じエンジン） */
const { chromium, webkit } = require('playwright');
const WEBKIT = process.env.CONFLICT_BROWSER === 'webkit'; // CONFLICT_BROWSER=webkit で iPhone 側を Safari と同じエンジン（タッチ・モバイル）で実行。Mac 側は Chromium のまま
const { execSync } = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.CONFLICT_E2E_PORT || 8929;
const PREFIX = '/keihi-app';
const SETUP = 'conflict-e2e-setup-code-0123456789';
const results = [];

/* 版（フォルダ）を途中で切り替えられる配信。NEW＝この版、OLD＝公開中の v2.17.0（git の履歴から取り出す） */
const NEW = path.join(__dirname, '..'), TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const site = { a: NEW, b: NEW };
const serve = (who, port) => new Promise(ok => { const sv = http.createServer((req, res) => {
  const f = path.join(site[who], decodeURIComponent(req.url.split('?')[0]).slice(PREFIX.length + 1) || 'index.html');
  if (!f.startsWith(site[who]) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' }); fs.createReadStream(f).pipe(res);
}); sv.listen(port, () => ok(sv)); });
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  process.removeAllListeners('warning'); // node:sqlite の「実験的機能」の警告を出さない
  const { handle } = await import('../worker/src/index.js');
  const { Guard } = await import('../worker/src/guard.js');
  const { syncNs } = await import('../worker/test/sqlite-do.js');
  const env = { SETUP_CODE: SETUP, ALLOW_CODE_LOGIN: 'true', ALLOWED_ORIGINS: 'http://localhost:' + PORT + ',http://localhost:' + (PORT + 1), RP_ID: 'localhost', SYNC_STORAGE_LIMIT_MB: '512' };
  const store = new Map(), g = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
  env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => g.fetch(new Request(u, i)) }) };
  const ns = syncNs(env);
  env.SYNC = ns;
  const S = { down: 0, requests: 0, log: [] };
  const proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    S.requests++; S.log.push(req.method + ' ' + req.url);
    if (S.failPath && req.method === 'PUT' && req.url.includes(S.failPath)) { res.writeHead(503, { 'access-control-allow-origin': req.headers.origin || '*', 'content-type': 'text/html' }); return res.end('<html>Error 1102 Worker exceeded resource limits</html>'); }
    if (S.down && req.method !== 'OPTIONS') { res.writeHead(500, { 'access-control-allow-origin': req.headers.origin || '*', 'content-type': 'application/json' }); return res.end('{"error":"down"}'); }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const r = await handle(new Request('http://localhost' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => proxy.listen(0, r));
  const PROXY = 'http://localhost:' + proxy.address().port;
  const serverRows = () => ns.db.prepare('SELECT kind, id, data, deleted, rev FROM records ORDER BY rev').all();
  // 画像の本体は blob-0〜7 に分けて置かれる。合計の記録は owner の blob_acct
  const serverBlobs = () => [...ns.dbs.entries()].filter(([n]) => n.startsWith('blob-')).flatMap(([, d]) => d.prepare('SELECT path, size FROM blob_meta').all());

  const sites = [await serve('a', PORT), await serve('b', PORT + 1)];
  const baseOf = name => `http://localhost:${PORT + (name === 'mac' ? 1 : 0)}${PREFIX}/`;
  async function launch(name) {
    const dir = path.join(OUT, 'profile-conflict-' + name + (WEBKIT ? '-webkit' : ''));
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = WEBKIT && name === 'iphone'
      ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      : await chromium.launchPersistentContext(dir, { viewport: { width: 420, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('    [pageerror ' + name + ']', e.message));
    await page.goto(baseOf(name), { waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    return { ctx, page };
  }
  const own = page => page.url().split('#')[0];
  const evalp = (page, f, arg) => page.evaluate(f, arg);
  const sync = page => evalp(page, () => CloudSync.syncNow());
  const status = page => evalp(page, () => CloudSync.status());
  const tx = (page, id) => evalp(page, id => Store.st.tx.get(id) || null, id);
  const putTx = (page, t) => evalp(page, t => Store.put('tx', Object.assign({ kind: 'exp', date: '2026-11-20', cur: 'JPY', rate: 1, cat: '消耗品費' }, t)), t);
  async function idle(page) { await page.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && s.pending === 0; }, null, { timeout: 30000 }).catch(async e => { throw new Error('同期が終わらない: ' + JSON.stringify([await status(page), await evalp(page, () => [...CloudSync._outbox.values()].map(e => e.id))])); }); }
  async function connect(page, { first }) {
    await page.evaluate(() => Sheet.closeAll()).catch(() => {});
    if (page.url().endsWith('#config')) await page.goto(own(page) + '#home'); // すでに設定画面にいると goto では描き直されないため、一度ほかの画面に移る（C9 が CI で1回だけ失敗した、2026-12-17）
    await page.goto(own(page) + '#config');
    if (first) {
      await page.waitForSelector('#cs-cf-url');
      await page.fill('#cs-cf-url', PROXY);
      await page.click('#cs-cf-save');
    }
    await page.waitForSelector('#cs-cf-login');
    await page.click('#cs-cf-login');
    await page.waitForSelector('#ai-login-code');
    await page.click('#ai-login-code');
    await page.waitForSelector('#ai-setup-code');
    await page.fill('#ai-setup-code', SETUP);
    await page.click('#ai-code-login');
    if (first) {
      await page.waitForSelector('#dlg-ok');
      assert.ok(/同期サーバーに送りますか/.test(await page.textContent('.dlg')), '送る前の確認が出ない');
      await page.click('#dlg-ok');
    }
    await page.waitForFunction(() => CloudSync.status().signedIn, null, { timeout: 10000 });
    await page.waitForFunction(() => CloudSync.status().lastSyncAt, null, { timeout: 30000 });
    await idle(page);
  }

  const A = await launch('iphone'), B = await launch('mac');
  const a = A.page, b = B.page;

  const pill = p => p.textContent('#sync').then(s => s.trim());
  const home = async p => { await p.evaluate(() => { location.hash = '#config'; }); await p.waitForTimeout(150); await p.evaluate(() => { location.hash = '#home'; }); await p.waitForSelector('#home-todo'); await p.waitForTimeout(700); };
  const edit = (p, id, patch, kind) => evalp(p, ([id, patch, kind]) => Store.put(kind, Object.assign({}, Store.st[kind].get(id), patch)), [id, patch, kind || 'tx']);
  const get = (p, id, kind) => evalp(p, ([id, kind]) => Store.st[kind].get(id) || null, [id, kind || 'tx']);
  /* 試験は人の操作よりずっと速いので、中継サーバーの1分あたりの回数の制限（240回）だけ数え直す */
  const both = async () => { if (g.core.s) g.core.s.syncRate.n = 0; for (const p of [a, b, a, b]) { await sync(p); await idle(p); } };
  /* 同期の前に、両方の端末で直す（f の中は通信なし） */
  async function apart(f) { await A.ctx.setOffline(true); await B.ctx.setOffline(true); await f(); await A.ctx.setOffline(false); await B.ctx.setOffline(false); await both(); }
  const left = async () => [(await status(a)).conflicts, (await status(b)).conflicts];
  const openTodo = async p => { await home(p); await p.click('#todo-conflict .home-todo-main'); await p.waitForSelector('#cf-body'); };
  const gone = p => p.waitForSelector('#cf-body', { state: 'detached' });
  const each = async f => { for (const p of [a, b]) await f(p, p === a ? 'iPhone' : 'Mac'); };
  /* 前の版を git の履歴から取り出す（取り出せない環境では null） */
  const oldVersion = c => { try { const d = fs.mkdtempSync(path.join(require('os').tmpdir(), 'keihi-old-')); execSync('git archive ' + c + ' index.html manifest.json service-worker.js js vendor icons | tar -x -C "' + d + '"', { cwd: NEW, stdio: 'pipe' }); return d; } catch (e) { return null; } };
  const v217 = oldVersion('4cb6e4f'), v218 = oldVersion('d8e5e1b'), v219 = oldVersion('0c7f8c6'); // 0c7f8c6 は v2.19.0 の公開用（PR 45）
  /* 端末の版を切り替える（公開・前の版に戻す）。端末のデータは同じ場所のまま */
  async function version(p, who, dir) {
    site[who] = dir; const want = /APP_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(dir, 'js/core.js'), 'utf8'))[1], fresh = fs.existsSync(path.join(dir, 'js/merge.js')), end = Date.now() + 90000; let ok = false;
    while (Date.now() < end && !ok) {
      try {
        await p.reload({ waitUntil: 'networkidle' }); await p.waitForSelector('#app:not([hidden])'); await p.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); }).catch(() => {});
        await p.waitForTimeout(1500); ok = await p.evaluate(([v, f]) => APP_VERSION === v && (typeof Merge !== 'undefined') === f, [want, fresh]);
      } catch (e) { /* 切り替わる途中 */ }
    }
    assert.ok(ok, '版が切り替わらない'); await p.waitForFunction(() => Store.st.status === 'ready'); await p.waitForTimeout(300);
  }

  await connect(a, { first: true }); await connect(b, { first: true }); await both();
  assert.deepStrictEqual(await left(), [0, 0], '初めてつないだだけで競合が出た');

  await step('N1. 別々の項目の直しは両方残る（iPhone で金額・Mac でメモ。どちらが先に届いても）。知らせは出さず「同期済み」', async () => {
    for (const [id, first] of [['n1', a], ['n1r', b]]) {
      await putTx(a, { id, payee: '【架空】ホテル', amount: 100, jpy: 100, memo: '' }); await both();
      await apart(async () => { await edit(first, id, first === a ? { amount: 300, jpy: 300 } : { memo: 'Mac のメモ' }); await a.waitForTimeout(30); await edit(first === a ? b : a, id, first === a ? { memo: 'Mac のメモ' } : { amount: 300, jpy: 300 }); });
      await each(async p => { const t = await get(p, id); assert.deepStrictEqual([t.amount, t.jpy, t.memo, t.conf], [300, 300, 'Mac のメモ', undefined]); });
    }
    assert.deepStrictEqual(await left(), [0, 0]);
    await each(async p => { await home(p); assert.strictEqual(await pill(p), '同期済み'); assert.strictEqual(await p.$('#todo-conflict'), null); });
    assert.ok((await get(b, 'n1')).hist.some(h => h.c.amount && h.c.amount[1] === 300), '金額の修正履歴が無い');
  });

  await step('N2. Mac で編集画面を開いている間に iPhone の直しが届いても、開いた時の古い金額に戻さない。未送信のまま開き直しても同じ', async () => {
    await putTx(a, { id: 'n2', payee: '【架空】ホテル', amount: 100, jpy: 100, memo: '', method: '現金' }); await both();
    await evalp(b, () => openTxForm('exp', Store.st.tx.get('n2'))); await b.waitForSelector('#f-memo', { state: 'attached' });
    await edit(a, 'n2', { amount: 300, jpy: 300 }); await both(); assert.strictEqual((await get(b, 'n2')).amount, 300);
    await b.evaluate(() => { document.querySelector('#f-memo').value = 'Mac のメモ'; }); await b.click('#tx-save'); await b.waitForFunction(() => Store.st.tx.get('n2').memo); await both();
    await each(async p => { const t = await get(p, 'n2'); assert.deepStrictEqual([t.amount, t.memo, t.conf], [300, 'Mac のメモ', undefined]); });
    // 通信なしで2回直し、アプリを閉じて開き直しても、直す前の内容と比べられる
    await a.waitForFunction(() => !!navigator.serviceWorker.controller); await A.ctx.setOffline(true);
    await edit(a, 'n2', { amount: 400, jpy: 400 }); await edit(a, 'n2', { cat: '食費' }); await evalp(a, () => Store.flush()); await a.waitForTimeout(200);
    if (!WEBKIT) { await a.reload(); await a.waitForSelector('#app:not([hidden])'); await a.waitForFunction(() => CloudSync.status().pending > 0); }
    await edit(b, 'n2', { memo: '二つ目' }); await sync(b); await idle(b); await A.ctx.setOffline(false); await both();
    await each(async p => { const t = await get(p, 'n2'); assert.deepStrictEqual([t.amount, t.cat, t.memo, t.conf], [400, '食費', '二つ目', undefined]); });
  });

  await step('N3. 同じ項目の食い違いは、両方の端末のホームと右上に出る。片方で選ぶと、もう片方の知らせも消える', async () => {
    await putTx(a, { id: 'n3', payee: '【架空】交通費', amount: 100, jpy: 100, memo: '' }); await both();
    await apart(async () => { await edit(a, 'n3', { amount: 300, jpy: 300, memo: 'iPhone' }); await a.waitForTimeout(30); await edit(b, 'n3', { amount: 200, jpy: 200 }); });
    assert.deepStrictEqual(await left(), [1, 1]);
    await each(async p => {
      await home(p); assert.strictEqual(await pill(p), '要確認 1件'); assert.strictEqual(await p.evaluate(() => document.querySelector('.home-todo-item').id), 'todo-conflict'); assert.ok(/金額が違うもの 1件/.test(await p.textContent('#todo-conflict')));
      const t = await get(p, 'n3'); assert.deepStrictEqual([t.amount, t.memo], [200, 'iPhone']);
    });
    await openTodo(a); assert.deepStrictEqual(await a.$$eval('.cf-row', x => x.map(e => e.id)), ['cf-row-money']);
    assert.ok(/¥200/.test(await a.textContent('#cf-money-cur')) && /¥300/.test(await a.textContent('#cf-money-0')));
    await a.click('#cf-save'); await a.waitForSelector('#cf-row-money.miss'); assert.deepStrictEqual(await left(), [1, 1], '選んでいないのに保存した');
    await a.waitForTimeout(300); await a.screenshot({ path: path.join(OUT, 'conflict-sheet.png') });
    await a.click('#cf-money-0'); await a.click('#cf-save'); await gone(a); await both();
    await each(async p => { const t = await get(p, 'n3'); assert.deepStrictEqual([t.amount, t.jpy, t.memo, t.conf], [300, 300, 'iPhone', undefined]); await home(p); assert.strictEqual(await pill(p), '同期済み'); assert.strictEqual(await p.$('#todo-conflict'), null); });
  });

  await step('N4. 「あとで」・開き直しでは何も変わらない。選んでいる間に新しい直しが届いたら、選び直してもらう。保存に失敗しても失わない', async () => {
    await apart(async () => { await edit(a, 'n3', { amount: 500, jpy: 500 }); await a.waitForTimeout(30); await edit(b, 'n3', { amount: 600, jpy: 600 }); });
    const before = JSON.stringify(await get(b, 'n3'));
    await openTodo(b); await b.click('#cf-money-0'); await b.click('#cf-later'); await gone(b); assert.strictEqual(JSON.stringify(await get(b, 'n3')), before);
    await b.reload(); await b.waitForSelector('#app:not([hidden])'); await openTodo(b); assert.strictEqual(await pill(b), '要確認 1件');
    await b.click('#cf-money-0'); await edit(a, 'n3', { amount: 700, jpy: 700 }); await both();
    await b.click('#cf-save'); await b.waitForFunction(() => /¥700/.test(document.querySelector('#cf-money-cur').textContent)); assert.strictEqual((await get(b, 'n3')).amount, 700, '届いた直しを上書きした');
    await evalp(b, () => { window.__put = DB.put; window.__putAll = DB.putAll; const bad = () => Promise.reject(new Error('架空の容量不足')); DB.put = (k, o) => (k === 'tx' ? bad() : window.__put(k, o)); DB.putAll = l => (l.some(x => x[0] === 'tx') ? bad() : window.__putAll(l)); });
    await b.click('#cf-money-0'); await b.click('#cf-save'); await b.waitForFunction(() => /保存できませんでした/.test(document.body.textContent)); assert.ok(await b.$('#cf-body'));
    await evalp(b, () => { DB.put = window.__put; DB.putAll = window.__putAll; }); await b.reload(); await b.waitForSelector('#app:not([hidden])');
    const t = await get(b, 'n3'); assert.ok(t.amount === 700 && t.conf.g.money.length, '保存に失敗した後、残していた値を失った');
    await openTodo(b); await b.click('#cf-money-cur'); await b.click('#cf-save'); await gone(b); await both(); assert.deepStrictEqual(await left(), [0, 0]);
  });

  await step('N5. 設定：iPhone の分類の追加・削除と、Mac のバックアップの記録・学習・登録カードが両方残る。同じカードの違う名前だけを聞く', async () => {
    await evalp(a, () => Store.saveSettings({ cards: [{ id: 'k1', name: '架空カードA', last4: '0001' }] })); await both();
    await apart(async () => {
      await evalp(b, () => Store.saveSettings({ lastSettleTpl: 'x', payeeLearned: { y: '架空' }, cards: [...Store.st.settings.cards, { id: 'k2', name: '架空カードB', last4: '0002' }] })); await a.waitForTimeout(30);
      await evalp(a, () => Store.saveSettings({ expCats: Store.st.settings.expCats.filter(c => c.name !== '通信費').concat({ name: '架空の分類', sport: true }) })); await a.waitForTimeout(30);
      await evalp(b, () => Store.saveSettings({ lastBackup: { at: new Date().toISOString() } }));
    });
    assert.deepStrictEqual(await left(), [0, 0], '別々の設定の直しで競合になった');
    await each(async p => { const s = await evalp(p, () => Store.st.settings); assert.ok(s.expCats.some(c => c.name === '架空の分類') && !s.expCats.some(c => c.name === '通信費'), '分類の直しが消えた'); assert.deepStrictEqual([s.cards.length, s.lastSettleTpl, s.payeeLearned.y, !!s.lastBackup], [2, 'x', '架空', true]); });
    await apart(async () => { const nm = (p, n) => evalp(p, n => Store.saveSettings({ cards: Store.st.settings.cards.map(c => (c.id === 'k1' ? Object.assign({}, c, { name: n }) : c)) }), n); await nm(a, '架空カードい'); await a.waitForTimeout(30); await nm(b, '架空カードろ'); });
    assert.deepStrictEqual(await left(), [1, 1]); await openTodo(a); assert.ok(/架空カードい/.test(await a.textContent('#cf-cards-0')), await a.textContent('#cf-body')); await a.click('#cf-cards-0'); await a.click('#cf-save'); await gone(a); await both();
    await each(async p => assert.deepStrictEqual((await evalp(p, () => Store.st.settings.cards.map(c => c.name))).sort(), ['架空カードB', '架空カードい'])); assert.deepStrictEqual(await left(), [0, 0]);
  });

  await step('N6. 領収書：紐付けと「保管のみ」は両方残る。別の取引に付けたときは選び、取引の側と食い違わない', async () => {
    await evalp(a, () => { for (const id of ['r1', 'r2']) Store.put('rc', { id, status: 'new', name: '架空.png', txId: null }); }); for (const id of ['t1', 't2']) await putTx(a, { id, payee: '【架空】' + id, amount: 10, jpy: 10, receiptIds: [] }); await both();
    const link = (p, r, t) => evalp(p, ([r, t]) => { Store.put('rc', Object.assign({}, Store.st.rc.get(r), { txId: t, status: 'review' })); Store.put('tx', Object.assign({}, Store.st.tx.get(t), { receiptIds: [r] })); }, [r, t]);
    await apart(async () => { await link(a, 'r1', 't1'); await link(a, 'r2', 't1'); await a.waitForTimeout(30); await edit(b, 'r1', { keep: '2026-12-24' }, 'rc'); await link(b, 'r2', 't2'); });
    await each(async p => { const r = await get(p, 'r1', 'rc'); assert.deepStrictEqual([r.txId, r.keep, r.status], ['t1', '2026-12-24', 'review']); });
    assert.deepStrictEqual(await left(), [1, 1]); await openTodo(a); assert.ok(/t2/.test(await a.textContent('#cf-link-cur')) && /t1/.test(await a.textContent('#cf-link-0'))); await a.click('#cf-link-0'); await a.click('#cf-save'); await gone(a); await both();
    await each(async p => { assert.strictEqual((await get(p, 'r2', 'rc')).txId, 't1'); assert.ok((await get(p, 't1')).receiptIds.includes('r2')); assert.ok(!(await get(p, 't2')).receiptIds.includes('r2'), '選ばなかった取引に領収書が残った'); });
  });

  await step('N7. 削除と編集・遠征：削除せずに残して聞く。食い違いは狭い画面でもはみ出さず、不正な表示が無い', async () => {
    await putTx(a, { id: 'n7', payee: '【架空】消す費用', amount: 10, jpy: 10 }); await evalp(a, () => Store.put('misc', { id: 'n7t', _t: 'trip', name: '【架空】遠征', start: '2026-11-01', end: '2026-11-03' }));
    await putTx(a, { id: 'n7f', payee: '【架空】参加費', cur: 'EUR', amount: 50, rate: 160, jpy: 8000, method: 'クレジットカード', burden: 'adv_company', settle: { status: 'unfiled' } }); await both();
    await apart(async () => {
      await evalp(a, () => { Store.trash('tx', 'n7'); Store.put('misc', Object.assign({}, Store.st.misc.get('n7t'), { end: '2026-11-05' })); }); await edit(a, 'n7f', { billed: 8250, date: '2026-11-21', cat: '大会参加費', payee: '甲', desc: 'い', memo: 'あ', tripId: 'n7t', method: '現金', tax: 'target', bookDate: '2026-12-01', scope: 'MFJ', refundJpy: 5, payStatus: 'unpaid' });
      await a.waitForTimeout(30); await edit(b, 'n7', { memo: '残したい' }); await edit(b, 'n7t', { end: '2026-11-07', memo: '遠征のメモ' }, 'misc'); await edit(b, 'n7f', { billed: 8300, date: '2026-11-22', cat: '食費', payee: '乙', desc: 'ろ', memo: 'う', tripId: null, method: '電子決済', tax: 'exclude', bookDate: '2026-12-02', scope: 'TEAM TOHOKU PROJECT', refundJpy: 6, payStatus: 'paid', settle: { status: 'filed' } });
    });
    assert.deepStrictEqual(await left(), [3, 3]); await each(async p => assert.ok(!(await get(p, 'n7')).del, '選ぶ前に削除された'));
    await openTodo(a);
    for (let k = 0; k < 3; k++) {
      const txt = await a.textContent('#cf-body'); assert.ok(!/undefined|null|NaN|\[object|内部の記録/.test(txt), txt);
      assert.ok(await a.evaluate(() => { const s = document.querySelector('.sheet-body'); return s.scrollWidth <= s.clientWidth + 1; }), '横にはみ出す');
      for (const g of await a.$$eval('.cf-row', x => x.map(e => e.id.slice(7)))) await a.click('#cf-' + g + '-' + (g === 'del' ? 'cur' : '0'));
      const n = (await status(a)).conflicts; await a.click('#cf-save'); await a.waitForFunction(n => CloudSync.conflicts().length < n, n); await a.waitForTimeout(100);
    }
    await gone(a); await both(); assert.deepStrictEqual(await left(), [0, 0]);
    await each(async p => { const t = await get(p, 'n7'), m = await get(p, 'n7t', 'misc'), f = await get(p, 'n7f'); assert.deepStrictEqual([!!t.del, t.memo, m.end, m.memo], [false, '残したい', '2026-11-05', '遠征のメモ']); assert.deepStrictEqual([f.billed, f.date, f.cat, f.tripId, f.method, f.payee], [8250, '2026-11-21', '大会参加費', 'n7t', '現金', '甲']); });
  });

  await step('N8. 直しの記録から、選ばなかった金額に戻せる。戻す前の内容も記録に残る', async () => {
    const p = a; await p.evaluate(() => { location.hash = '#config'; }); await p.waitForSelector('#cs-logs'); await p.click('#cs-logs');
    const id = await evalp(p, () => CloudSync.logs().find(x => x.rid === 'n3' && x.how === 'pick' && x.rows.some(r => r.result.amount === 300)).id);
    await p.click('[data-id="' + id + '"]'); await p.waitForSelector('#cf-log'); assert.ok(/¥200/.test(await p.textContent('#cf-log')));
    const b200 = await p.evaluate(() => [...document.querySelectorAll('#cf-log .choice-btn')].find(x => /¥200/.test(x.textContent)).id); await p.click('[id="' + b200 + '"]'); await p.click('#cf-back'); await p.waitForSelector('#cf-log', { state: 'detached' }); await p.evaluate(() => Sheet.closeAll()); await both();
    await each(async q => { const t = await get(q, 'n3'); assert.deepStrictEqual([t.amount, t.memo], [200, 'iPhone']); }); assert.ok(await evalp(p, () => CloudSync.logs().some(x => x.rid === 'n3' && x.how === 'back' && x.rows[0].before.amount === 700)));
    assert.ok(!serverRows().some(r => /syncconflict_/.test(r.id)), 'この端末だけの記録を送った');
  });

  await step('N9. 選択を待っている費用は、PRIVATE STUDIO 用のファイルに出ない。前に渡した値を 0円にもしない。選んだら出る', async () => {
    const make = p => evalp(p, () => { const r = StudioExport.make({ type: 'all' }, 'trip'); return { c: Object.fromEntries(r.file.costs.map(c => [c.id, c.amount_yen])), n: r.notes.conflict.length }; });
    await putTx(a, { id: 'n9', payee: '【架空】宿', amount: 100, jpy: 100, tripId: 'n7t' }); await putTx(a, { id: 'n9m', payee: '【架空】宿2', amount: 70, jpy: 70, tripId: 'n7t' });
    await evalp(a, () => Store.put('misc', { id: 'x9_0', _t: 'stexp', b: 'x9', n: 1, at: new Date().toISOString(), rows: [['n9', 'n7t', '2026-11-20', '消耗品費', 100]] })); await both();
    await apart(async () => { await edit(a, 'n9', { amount: 300, jpy: 300 }); await edit(a, 'n9m', { memo: 'い' }); await a.waitForTimeout(30); await edit(b, 'n9', { amount: 200, jpy: 200 }); await edit(b, 'n9m', { memo: 'ろ' }); });
    await each(async p => { const m = await make(p); assert.ok(!('n9' in m.c), '決まっていない金額を渡した'); assert.deepStrictEqual([m.c.n9m, m.n], [70, 1], 'メモだけの食い違いで費用を止めた'); });
    await b.evaluate(() => { location.hash = '#export'; }); await b.click('#ex-studio'); await b.click('#st-type [data-v=all]'); await b.waitForSelector('#st-n-conflict'); await b.evaluate(() => Sheet.closeAll());
    await openTodo(b); for (let k = 0; k < 2; k++) { for (const g of await b.$$eval('.cf-row', x => x.map(e => e.id.slice(7)))) await b.click('#cf-' + g + '-0'); const n = (await status(b)).conflicts; await b.click('#cf-save'); await b.waitForFunction(n => CloudSync.conflicts().length < n, n); await b.waitForTimeout(100); }
    await both(); await each(async p => { const m = await make(p); assert.deepStrictEqual([m.c.n9, m.n], [300, 0]); });
  });

  if (!v217) console.log('（git の履歴から v2.17.0 を取り出せないため N10・N11 を省略します）');
  if (!v218) console.log('（git の履歴から v2.18.0 を取り出せないため N14 を省略します）');
  if (v217) await step('N10. 公開中の v2.17.0 が片方に残っていても失わない：選択待ちの値は残り、v2.17.0 が残した控えは更新後の画面で選べる', async () => {
    await putTx(a, { id: 'n10', payee: '【架空】混在', amount: 100, jpy: 100, memo: '' }); await putTx(a, { id: 'n10b', payee: '【架空】混在2', amount: 100, jpy: 100, memo: '' }); await both();
    await apart(async () => { await edit(a, 'n10', { amount: 300, jpy: 300 }); await a.waitForTimeout(30); await edit(b, 'n10', { amount: 200, jpy: 200 }); });
    await version(b, 'b', v217);
    await edit(b, 'n10', { memo: 'v2.17.0 で保存' }); await both();
    await each(async p => { const t = await get(p, 'n10'); assert.deepStrictEqual([t.memo, t.conf.g.money[0].v.amount], ['v2.17.0 で保存', 300], '前の版で保存したら、選択待ちの値が消えた'); });
    // 前の版が同期の食い違いを処理した（今の公開版の動き）→ 更新すると選べる
    await A.ctx.setOffline(true); await B.ctx.setOffline(true); await edit(a, 'n10b', { amount: 300, jpy: 300 }); await a.waitForTimeout(30); await edit(b, 'n10b', { memo: 'Mac のメモ' });
    await A.ctx.setOffline(false); await a.waitForTimeout(200); await sync(a); await idle(a); await B.ctx.setOffline(false); await both(); assert.strictEqual((await get(a, 'n10b')).amount, 100);
    await version(b, 'b', NEW); const c = await evalp(b, () => CloudSync.conflicts().find(c => c.rid === 'n10b')); assert.deepStrictEqual([c.src, c.groups.map(g => g.id)], ['copy', ['money', 'memo']]);
    await evalp(b, id => Conflicts.open(id), c.id); await b.click('#cf-money-0'); await b.click('#cf-memo-cur'); await b.click('#cf-save'); await gone(b); await both();
    await each(async p => { const t = await get(p, 'n10b'); assert.deepStrictEqual([t.amount, t.memo], [300, 'Mac のメモ']); });
  });

  if (v217) await step('N11. 同期を始めた後に両方の端末を v2.17.0 へ戻しても、起動・同期でき、データ・選択待ちの値・記録が消えない。もう一度更新すれば選べる', async () => {
    const dump = p => evalp(p, async () => JSON.stringify([Store.st.tx, Store.st.rc, Store.st.misc].map(m => [...m.values()].sort((x, y) => (x.id < y.id ? -1 : 1)))));
    const before = [await dump(a), await dump(b)]; await version(a, 'a', v217); await version(b, 'b', v217);
    assert.deepStrictEqual([await dump(a), await dump(b)], before, '前の版に戻しただけでデータが変わった');
    for (const v of ['home', 'tx', 'receipts', 'settle', 'trips', 'export', 'config']) { await a.evaluate(v => { location.hash = '#' + v; }, v); await a.waitForTimeout(150); }
    await edit(a, 'n1', { memo: '戻した後の直し' }); await both(); assert.strictEqual((await get(b, 'n1')).memo, '戻した後の直し');
    await version(a, 'a', NEW); await version(b, 'b', NEW); await both(); assert.deepStrictEqual(await left(), [1, 1]);
    assert.ok((await evalp(a, () => CloudSync.logs().length)) > 5, '記録が消えた'); await openTodo(a); await a.click('#cf-money-0'); await a.click('#cf-save'); await gone(a); await both(); await each(async p => assert.strictEqual((await get(p, 'n10')).amount, 300));
  });
  if (v218) await step('N14. 同期を始めた後に両方の端末を v2.18.0 へ戻しても、MY FENCING から作った遠征・費用・大会との結び付きが残る。前の版で直しても消えず、もう一度更新して同じファイルを読んでも二重に作らない', async () => {
    const file = JSON.stringify({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: '2026-12-24T00:00:00.000Z', events: [{ id: 'TEST-n14', kind: 'competition', title: '【架空】ペンギン杯', starts_on: '2098-08-01', ends_on: '2098-08-02', place: '架空市, 架空国' }] });
    const load = p => evalp(p, f => FencingImport.open(FencingCore.parse(f)), file);
    const list = p => evalp(p, () => Store.all('trip').filter(t => t.fencingId === 'TEST-n14')), link = t => [t.fencingId, t.fencingSeen, t.fencingAt];
    // 名前と開始日が同じ登録済みの遠征に結び付ける（fencingId・fencingSeen・fencingAt の3つとも入る）
    await evalp(a, () => { Store.put('misc', { id: 'n14-trip', _t: 'trip', name: '【架空】ペンギン杯', kind: '大会', start: '2098-08-01', end: '2098-08-02', city: '架空市', country: '架空国' }); });
    await load(a); await a.click('#fi-go'); await a.waitForSelector('#fi-go', { state: 'detached' }); const t0 = (await list(a))[0]; assert.ok(t0 && t0.fencingSeen && t0.fencingAt);
    await putTx(a, { id: 'n14', tripId: t0.id, payee: '【架空】宿', amount: 900, jpy: 900 }); await both(); assert.deepStrictEqual(link((await list(b))[0]), link(t0));
    await version(a, 'a', v218); await version(b, 'b', v218); await both();
    // 前の版の画面で遠征を直す・両方の端末で別々の項目を直す
    await evalp(a, id => openTripForm(Store.st.misc.get(id)), t0.id); await a.fill('#tr-memo', '前の版で直した'); await a.click('#tr-save'); await both();
    await apart(async () => { await evalp(a, id => { Store.put('misc', Object.assign({}, Store.st.misc.get(id), { cur: 'EUR' })); }, t0.id); await a.waitForTimeout(30); await evalp(b, id => { Store.put('misc', Object.assign({}, Store.st.misc.get(id), { city: '架空市B' })); }, t0.id); });
    await each(async p => { const [t] = await list(p); assert.deepStrictEqual([t.memo, t.cur, t.city, ...link(t)], ['前の版で直した', 'EUR', '架空市B', ...link(t0)]); assert.strictEqual((await get(p, 'n14')).tripId, t0.id); });
    await version(a, 'a', NEW); await version(b, 'b', NEW); await both();
    await load(b); assert.deepStrictEqual(await b.$$eval('.fi-row', l => l.filter(e => e.dataset.status === 'new').length), 0); await evalp(b, () => Sheet.closeAll());
    await each(async p => { const l = await list(p); assert.strictEqual(l.length, 1); assert.deepStrictEqual(link(l[0]), link(t0)); });
  });

  /* 本番は 2026-12-28 から v2.18.0 の2台で同期中。次の版への更新は1台ずつになるので、版が混ざっている間・そろった後・戻した後を続けて確かめる */
  for (const [no, from, to, label] of [['N15', v218, v219, 'v2.18.0 → v2.19.0'], ['N16', v219, NEW, 'v2.19.0 → この版']]) if (from && to) await step(no + '. ' + label + '：同期中に片方だけ更新し、両方で直し、もう片方も更新し、前の版へ戻す。どの段階でも直しが消えず、2台の内容が同じ', async () => {
    const id = no.toLowerCase(), tid = id + '-trip', ev = 'TEST-' + id, trip = p => get(p, tid, 'misc'), saveTrip = (p, o) => evalp(p, ([tid, o]) => { const t = Object.assign({}, Store.st.misc.get(tid), o); for (const k of Object.keys(o)) if (o[k] === null) delete t[k]; Store.put('misc', t); }, [tid, o]);
    const all = p => evalp(p, () => JSON.stringify([Store.st.tx, Store.st.rc, Store.st.misc].map(m => [...m.values()].filter(x => !String(x.id).startsWith('syncconflict_')).map(x => { const o = Object.assign({}, x); delete o._sync; return SyncLogic.stable(o); }).sort())));
    const same = async at => { await both(); assert.strictEqual(await all(a), await all(b), at + '：2台の内容が違う'); await each(async p => assert.strictEqual((await status(p)).pending, 0, at + '：未送信が残った')); };
    /* 別々の項目の直しは両方残り、同じ項目の食い違いは両方の端末に知らせ、選ぶと両方に伝わる（by＝選ぶ端末） */
    const work = async (at, by) => {
      const n0 = await left(), memo = at + ' のメモ';
      await apart(async () => { await edit(a, id, { amount: 300, jpy: 300 }); await a.waitForTimeout(30); await edit(b, id, { memo }); await saveTrip(a, { cur: 'EUR' }); await b.waitForTimeout(30); await saveTrip(b, { memo }); });
      await each(async p => { const t = await get(p, id), r = await trip(p); assert.deepStrictEqual([t.amount, t.memo, t.conf, r.cur, r.memo], [300, memo, undefined, 'EUR', memo], at); });
      await apart(async () => { await edit(a, id, { amount: 500, jpy: 500 }); await a.waitForTimeout(30); await edit(b, id, { amount: 600, jpy: 600 }); }); assert.deepStrictEqual(await left(), n0.map(n => n + 1), at + '：食い違いの知らせ');
      await evalp(by, id => { const c = CloudSync.conflicts().find(c => c.rid === id); return CloudSync.resolveConflict(c.id, { money: 0 }); }, id); await both(); assert.deepStrictEqual(await left(), n0, at + '：選んだのに知らせが残った');
      await each(async p => assert.strictEqual((await get(p, id)).amount, 500, at)); await edit(a, id, { amount: 100, jpy: 100 }); await saveTrip(a, { cur: 'JPY' }); await same(at);
    };
    const linkIs = async (v, at) => each(async p => assert.strictEqual((await trip(p)).fencingId, v, at + '：大会との結び付き'));
    await version(a, 'a', from); await version(b, 'b', from); await both();
    await evalp(a, ([tid, no]) => { Store.put('misc', { id: tid, _t: 'trip', name: '【架空】' + no + ' 杯', kind: '大会', start: '2098-09-01', end: '2098-09-02', city: '架空市', country: '架空国' }); }, [tid, no]);
    await putTx(a, { id, tripId: tid, payee: '【架空】宿', amount: 100, jpy: 100, memo: '' }); await both(); await work('両方とも前の版', a);
    // iPhone だけ更新。新しい版で大会に結び付け、前の版の Mac で直しても、結び付きが残る
    await version(a, 'a', to); const kept = await all(b); await both(); assert.strictEqual(await all(a), kept, '更新しただけで内容が変わった');
    const file = JSON.stringify({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: '2026-12-24T00:00:00.000Z', events: [{ id: ev, kind: 'competition', title: '【架空】' + no + ' 杯', starts_on: '2098-09-01', ends_on: '2098-09-02', place: '架空市, 架空国' }] });
    await evalp(a, f => FencingImport.open(FencingCore.parse(f)), file); await a.click('#fi-go'); await a.waitForSelector('#fi-go', { state: 'detached' }); await both(); await linkIs(ev, '片方だけ新しい版');
    await work('片方だけ新しい版', b); await work('片方だけ新しい版', a); await linkIs(ev, '片方だけ新しい版で直した後');
    // 新しい版で結び付きを変え、同時に前の版で別の項目を直す（どちらが後でも）
    for (const [i, first] of [a, b].entries()) {
      const link = () => saveTrip(a, { fencingId: ev + '-' + i, fencingAt: new Date().toISOString() }), name = () => saveTrip(b, { name: '【架空】' + no + ' 改' + i });
      await apart(async () => { await (first === a ? link() : name()); await a.waitForTimeout(30); await (first === a ? name() : link()); });
      await linkIs(ev + '-' + i, '前の版の端末で名前を直した'); await each(async p => assert.strictEqual((await trip(p)).name, '【架空】' + no + ' 改' + i));
    }
    await same('片方だけ新しい版');
    await version(b, 'b', to); await work('両方とも新しい版', b); await linkIs(ev + '-1', '両方とも新しい版');
    const n = await all(a); await version(a, 'a', from); await version(b, 'b', from); await same('前の版へ戻した'); assert.strictEqual(await all(a), n, '前の版へ戻しただけで内容が変わった');
    await work('前の版へ戻した', a); await linkIs(ev + '-1', '前の版へ戻した');
    await version(a, 'a', NEW); await version(b, 'b', NEW); await same('もう一度更新した'); await linkIs(ev + '-1', 'もう一度更新した');
  });

  await step('N12. 両方の端末でばらばらに直し続けても、上書きされたことを本人が知らない値は1つも消えない（400回の直し。乱数の種は固定）', async () => {
    let seed = 20261224; const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    const ids = ['z0', 'z1', 'z2', 'z3'], fields = ['amount', 'memo', 'payee', 'desc']; for (const id of ids) await putTx(a, { id, payee: 'p', amount: 1, jpy: 1, memo: 'm', desc: 'd' }); await both();
    const entered = [], seen = new Set(); let n = 0;
    for (let round = 0; round < 40; round++) {
      if (g.core.s) g.core.s.syncRate.n = 0;
      const ops = { a: [], b: [] }; for (let i = 0; i < 10; i++) { n++; const id = ids[rnd(4)], f = fields[rnd(4)]; ops[rnd(2) ? 'a' : 'b'].push([id, f, f === 'amount' ? 1000 + n : f + n]); }
      for (const [p, k] of [[a, 'a'], [b, 'b']]) {
        // 直す直前に見えていた値（本人が分かっていて上書きした値）
        for (const x of await evalp(p, l => l.map(([id, f, v]) => { const t = Store.st.tx.get(id), o = [id, f, t[f]].join('|'); Store.put('tx', Object.assign({}, t, f === 'amount' ? { amount: v, jpy: v } : { [f]: v })); return o; }), ops[k])) seen.add(x);
        for (const o of ops[k]) entered.push(o.join('|')); await p.waitForTimeout(3);
      }
      const order = [a, b]; if (rnd(2)) order.reverse(); for (const p of order.slice(0, 1 + rnd(2))) { await sync(p); await idle(p); }   // 片方だけ同期する回もある
    }
    await both();
    for (const p of [a, b]) {
      const alive = new Set(await evalp(p, ids => ids.flatMap(id => { const t = Store.st.tx.get(id); return ['amount', 'memo', 'payee', 'desc'].flatMap(f => [t[f], ...((t.conf && t.conf.g[f === 'amount' ? 'money' : f]) || []).map(x => x.v[f])].map(v => [id, f, v].join('|'))); }), ids));
      assert.deepStrictEqual(entered.filter(x => !seen.has(x) && !alive.has(x)), [], '本人が知らないうちに消えた値がある');
    }
    for (const c of await evalp(a, () => CloudSync.conflicts().map(c => c.id))) await evalp(a, async id => { const c = CloudSync.conflicts().find(x => x.id === id); await CloudSync.resolveConflict(id, Object.fromEntries(c.groups.map(g => [g.id, 0]))); }, c);
    await both(); assert.deepStrictEqual(await left(), [0, 0], '選び終えたのに知らせが残った');
  });

  await step('N13. 最後に、両方の端末の取引・領収書・遠征・設定が同じ', async () => {
    await both(); const d = p => evalp(p, () => JSON.stringify([Store.st.tx, Store.st.rc, Store.st.misc].map(m => [...m.values()].filter(x => !String(x.id).startsWith('syncconflict_')).map(x => { const o = Object.assign({}, x); delete o._sync; return SyncLogic.stable(o); }).sort())));
    assert.strictEqual(await d(a), await d(b)); assert.deepStrictEqual(await left(), [0, 0]); await each(async p => { await home(p); assert.strictEqual(await pill(p), '同期済み'); });
  });

  await A.ctx.close(); await B.ctx.close();
  proxy.close(); sites.forEach(x => x.close());
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' conflict E2E passed');
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); try { serverProc && sites.forEach(x => x.close()); } catch (x) { /* ignore */ } process.exit(1); });
