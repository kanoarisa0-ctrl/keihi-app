/* 複数の新しい機能を同じデータで組み合わせた E2E（自己負担を除く申請額・一部の受け取り・プロジェクトの予算）。データはすべて架空。
   X1. 自己負担のある立替を、まとめて申請 → 一部受け取り → 残りを受け取る間、申請・遠征・プロジェクト・ホームの金額がいつも一致し、自己負担＋会社負担＋その他＝総費用
   X2. 途中で一部返金されても、未精算・自己負担がマイナスや二重にならない
   X3. 一部受け取りの途中で請求を内訳に分けても、支払額・自己負担額・受け取り額・未精算の合計が変わらない
   X4. PRIVATE STUDIO 用の書き出しは、申請額ではなく支払額のまま（総費用）。確定申告の経費は自己負担だけ
   X5. 再起動しても、予算・受け取り・印が残る。各画面でエラーが無い
   X6. 前の版（v2.20.0 の候補）へ戻して支出とプロジェクトを開いて保存しても、新しい項目が消えない。もう一度新しい版にすると同じ金額になる
   実行: node test/combo-e2e.js（COMBO_E2E_PORT、既定 8951。COMBO_BROWSER=webkit。X6 は git の履歴が要る） */
const pw = require('playwright'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { execSync } = require('child_process');
const WEBKIT = process.env.COMBO_BROWSER === 'webkit', PORT = +process.env.COMBO_E2E_PORT || 8951, BASE = `http://localhost:${PORT}/keihi-app/`;
const NEW = path.join(__dirname, '..'), PREV = '473dfd3'; // v2.20.0 の候補（この機能が入る前の develop）
const results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 14).join('\n     ')); } }
let root = NEW;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer((q, r) => { const p = decodeURIComponent(q.url.split('?')[0]).replace('/keihi-app/', '') || 'index.html', f = path.join(root, p); if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(f).pipe(r); });
(async () => {
  await new Promise(r => server.listen(PORT, r));
  let prev = null;
  try { prev = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-prev-')); execSync(`git archive ${PREV} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${prev}"`, { cwd: NEW, stdio: 'pipe' }); } catch (e) { prev = null; console.log('（git の履歴から前の版を取り出せないため X6 を省略します）'); }
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  // 版の切り替えはフォルダの差し替えで行うので、Service Worker は使わない（更新そのものは migrate-e2e・update-e2e で確かめる）
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  const boot = async () => { await page.goto(BASE, { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])'); };
  await boot();
  await page.evaluate(async () => {
    Store.put('misc', { id: 'T', _t: 'trip', name: '架空オープン', start: '2027-02-01', end: '2027-02-03' });
    Store.put('misc', { id: 'P', _t: 'proj', name: '架空の活動', type: 'その他', scope: '個人', budget: 100000, start: '2027-02-01' });
    const mk = (id, jpy, o) => Store.put('tx', Object.assign({ id, kind: 'exp', date: '2027-02-01', cur: 'JPY', rate: 1, amount: jpy, jpy, cat: '交通費', payee: '架空商店' + id, burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T', projId: 'P', tax: 'yes', receiptIds: [] }, o));
    mk('a', 10000, { selfJpy: 3000 }); mk('b', 5000); mk('c', 20000, { selfJpy: 5000, bill: { doc: 'invoice', stage: 'deposit', event: '架空オープン', breakdown: [{ item: '宿泊費', amount: 12000 }, { item: '参加費', amount: 8000 }] } });
    mk('s', 4000, { burden: 'self', settle: null }); mk('k', 6000, { burden: 'company', settle: null }); mk('o', 2000, { burden: 'adv_other', claimTo: '架空協会' });
    await Store.flush();
  });
  /* 同じ金額を、別々の画面の計算から集める */
  const all = () => page.evaluate(() => {
    const l = Store.txs(), p = Calc.projectSummary(Store.st.misc.get('P'), l), t = Calc.tripSummary(Store.st.misc.get('T'), l), s = f => l.reduce((n, x) => n + f(x), 0);
    return { total: p.total, self: p.expense, company: p.company, other: p.other, left: p.unsettled, got: p.settled, trip: [t.total, t.self, t.company, t.unsettled, t.settled], home: Calc.outstanding(l).unsettled, todo: (c => c.unfiledAmt + c.unsettledAmt)(Calc.todoCounts(l, '2027-03-01', '2027')), neg: l.filter(x => [Calc.selfOf, Calc.companyOf, Calc.unsettledOf, Calc.settledAmt, Calc.claimOf].some(f => f(x) < 0)).length, sum: s(Calc.eff) };
  });
  const agree = async want => {
    const r = await all(); assert.deepStrictEqual(r.trip, [r.total, r.self, r.company, r.left, r.got], '遠征とプロジェクトが同じ'); assert.strictEqual(r.home, r.left, 'ホーム'); assert.strictEqual(r.todo, r.left, 'やること');
    assert.strictEqual(r.self + r.company + r.other, r.total, '内訳の合計＝総費用'); assert.strictEqual(r.total, r.sum); assert.strictEqual(r.neg, 0, 'マイナスの金額');
    assert.deepStrictEqual([r.total, r.self, r.company, r.other, r.left, r.got], want); return r;
  };
  const show = async tab => { await page.evaluate(t => { Sheet.closeAll(true); V.settle.target = 'adv_company'; V.settle.tab = t; V.settle.picked.clear(); location.hash = '#home'; }, tab); await page.waitForTimeout(100); await page.evaluate(() => { location.hash = '#settle'; }); await page.waitForSelector('#settle-target'); };
  const form = async () => { await show('filed'); await page.locator('.batch .btn.primary').first().click(); await page.waitForSelector('#sd-ok'); };
  await step('X1. 申請 → 一部受け取りの間、すべての画面の金額が一致する', async () => {
    // 自己負担 3,000+5,000+4,000、会社 7,000+5,000+15,000+6,000、その他団体 2,000。未精算は会社 27,000＋その他 2,000
    await agree([47000, 12000, 33000, 2000, 29000, 0]);
    await show('unfiled'); await page.click('#pick-all'); assert.ok(/3件 ¥27,000/.test(await page.textContent('.pick-sum'))); await page.click('#pick-file'); await page.click('#bt-ok'); await page.waitForTimeout(200);
    await agree([47000, 12000, 33000, 2000, 29000, 0]);
    await form(); assert.strictEqual(await page.inputValue('#sd-amt'), '27000'); await page.fill('#sd-amt', '10000'); await page.click('#sd-rest [data-v="later"]'); await page.click('#sd-ok'); await page.waitForTimeout(200);
    await agree([47000, 12000, 33000, 2000, 19000, 10000]);
  });
  await step('X3. 一部受け取りの途中で内訳に分けても、合計が変わらない', async () => {
    await page.evaluate(async () => { const t = Store.st.tx.get('c'), l = Billing.split(t, i => 'c-' + i); for (const x of l) Store.put('tx', x); await Store.flush(); });
    const n = await page.evaluate(() => Store.txs().filter(t => t.bill && t.bill.group === 'c').length); assert.strictEqual(n, 2);
    await agree([47000, 12000, 33000, 2000, 19000, 10000]);
    await page.evaluate(async () => { Store.hardDelete('tx', 'c-0'); const c = Store.st.tx.get('c'); Store.put('tx', Object.assign({}, c, { amount: 20000, jpy: 20000, selfJpy: 5000, settle: Object.assign({}, c.settle, { got: 10000 - Store.st.tx.get('a').settle.got - Store.st.tx.get('b').settle.got }) })); await Store.flush(); });
    await agree([47000, 12000, 33000, 2000, 19000, 10000]);
  });
  await step('X2. 途中の返金：総費用・申請額が返金の分だけ減り、マイナスにならない。残りを受け取ると未精算は 0', async () => {
    await page.evaluate(async () => { Store.put('tx', Object.assign({}, Store.st.tx.get('b'), { refundJpy: 1000, refunds: [{ date: '2027-02-20', jpy: 1000 }] })); await Store.flush(); });
    assert.strictEqual(await page.evaluate(() => Calc.eff(Store.st.tx.get('b'))), 4000, '返金後の支払額');
    await agree([46000, 12000, 32000, 2000, 18000, 10000]);
    await form(); assert.strictEqual(await page.inputValue('#sd-amt'), '16000'); await page.click('#sd-ok'); await page.waitForTimeout(200);
    await agree([46000, 12000, 32000, 2000, 2000, 26000]);
  });
  await step('X4. PRIVATE STUDIO 用の書き出しは支払額のまま。確定申告の経費は自己負担だけ', async () => {
    const r = await page.evaluate(() => { const l = Store.txs(); return { studio: l.map(t => Math.round(Calc.eff(t))).reduce((a, b) => a + b, 0), tax: l.reduce((n, t) => n + Calc.taxAmt(t), 0) }; });
    assert.deepStrictEqual(r, { studio: 46000, tax: 12000 });
  });
  const strip = () => page.evaluate(() => JSON.stringify([Store.txs().map(t => [t.id, t.selfJpy, t.settle]).sort((x, y) => (x[0] < y[0] ? -1 : 1)), Store.all('proj').map(p => [p.budget, p.start]), Store.all('batch').map(b => [b.status, b.amount, b.got])]));
  await step('X5. 再起動しても、予算・受け取り・印が残る。各画面でエラーが無く、横にはみ出さない', async () => {
    const before = await strip(); await page.evaluate(() => Store.flush()); await boot(); assert.strictEqual(await strip(), before);
    for (const x of ['home', 'tx', 'settle', 'trips', 'projects', 'tax', 'analysis', 'export', 'config']) { await page.evaluate(h => { location.hash = h; }, x); await page.waitForTimeout(150); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), x + ' が横にはみ出す'); }
    assert.deepStrictEqual(errors, []);
  });
  await step('X7. 暫定レートの外貨の立替：申請額は自己負担を除き、予算・精算先・未精算にも同じ金額で出る。カードの請求額で確定すると、すべて一緒に変わる。同じ領収書の2枚目は知らせる', async () => {
    await page.route(u => u.hostname !== 'localhost', r => r.abort());
    await page.evaluate(async () => {
      Sheet.closeAll(true); localStorage.removeItem('kh_fx_cache_v1'); Store.saveSettings({ rates: Object.assign({}, Store.st.settings.rates, { TWD: 4.8 }) });
      Store.put('misc', { id: 'P2', _t: 'proj', name: '架空の外貨の活動', type: 'その他', scope: '個人', budget: 500 }); await Store.flush(); openTxForm('exp', null, { values: { projId: 'P2', cur: 'TWD', cat: '交通費', burden: 'adv_other', claimTo: '架空協会', date: '2027-02-02', method: 'クレジットカード' } });
    });
    await page.fill('#f-amount', '100'); await page.waitForFunction(() => document.getElementById('f-rate').value === '4.8', null, { timeout: 10000 }).catch(async () => { await page.locator('#f-cur .pick-btn[data-v="TWD"]').click(); await page.waitForFunction(() => document.getElementById('f-rate').value === '4.8', null, { timeout: 10000 }); });
    await page.fill('#f-payee', '架空車行'); await page.evaluate(() => { const e = document.getElementById('f-self'); for (let p = e; p; p = p.parentElement) if (p.tagName === 'DETAILS') p.open = true; }); await page.fill('#f-self', '80'); await page.click('#tx-save'); await page.waitForFunction(() => Store.txs().some(t => t.payee === '架空車行'));
    const look = () => page.evaluate(() => { const l = Store.txs().filter(t => t.projId === 'P2'), t = l[0], p = Calc.projectSummary(Store.st.misc.get('P2'), Store.txs()); return [l.length, Fin.jpyStatus(t), t.claimTo, Calc.claimOf(t), p.total, p.expense, p.other, p.unsettled, p.settled, p.budgetLeft]; });
    assert.deepStrictEqual(await look(), [1, 'provisional', '架空協会', 400, 480, 80, 400, 400, 0, 20]);
    await page.evaluate(async () => { const t = Store.txs().find(t => t.projId === 'P2'); applyBatch({ id: 'fb', _t: 'batch', title: '架空の外貨', target: 'adv_other', claimTo: '架空協会', txIds: [t.id], filedDate: '2027-02-10' }, { status: 'filed', got: [{ date: '2027-02-12', amount: 150 }] }); await Store.flush(); });
    assert.deepStrictEqual(await look(), [1, 'provisional', '架空協会', 400, 480, 80, 400, 250, 150, 20]);
    await page.evaluate(async () => { const t = Store.txs().find(t => t.projId === 'P2'); Store.put('tx', Object.assign({}, t, { billed: 530 })); await Store.flush(); });
    assert.deepStrictEqual(await look(), [1, 'confirmed', '架空協会', 450, 530, 80, 450, 300, 150, -30]);
    // 登録済みの立替（暫定・自己負担あり）と同じ領収書を後から読み取ったら、重複として知らせる。会社のものと印を付けても登録の確認は変わらない
    await page.evaluate(() => { const at = nowIso(), fields = { date: '2027-02-02', dateConfident: true, amount: 100, cur: 'TWD', payee: '架空車行', cat: '交通費' }; for (const id of ['w1', 'w2']) Store.put('rc', { id, name: id, status: 'pending', created: at, send: id === 'w2' ? 'company' : 'personal', ai: { at, via: 'chatgpt', isReceipt: true, fields } }); AI.openReview(['w1', 'w2']); });
    await page.waitForSelector('#ai-review'); const w = await page.$$eval('#ai-review .ai-row', r => r.map(x => [/登録済みです（重複の可能性）/.test(x.textContent), /同じ行がほかにもあります/.test(x.textContent)])); assert.deepStrictEqual(w, [[true, true], [true, true]]);
    await page.evaluate(() => Sheet.closeAll(true)); assert.deepStrictEqual(errors, []);
  });
  if (prev) await step('X6. 前の版へ戻して支出とプロジェクトを保存しても、新しい項目が消えない。新しい版で同じ金額になる', async () => {
    await page.evaluate(async () => { const t = Store.st.tx.get('a'); Store.put('tx', { ...t, id: 'n', settle: { status: 'filed', net: true, got: 2000, batchId: 'nb' } }); Store.put('misc', { id: 'nb', _t: 'batch', title: '途中の申請', target: 'adv_company', txIds: ['n'], filedDate: '2027-02-10', status: 'filed', got: [{ date: '2027-02-12', amount: 2000 }] }); await Store.flush(); });
    const nums = await all(), before = await strip();
    root = prev; await boot(); assert.strictEqual(await page.evaluate(() => typeof Calc.claimOf), 'undefined', '前の版になっていない'); assert.strictEqual(await strip(), before);
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('n'))); await page.waitForSelector('#tx-save'); await page.fill('#f-payee', '前の版で直した'); await page.click('#tx-save'); await page.waitForFunction(() => Store.st.tx.get('n').payee === '前の版で直した');
    await page.evaluate(() => { Sheet.closeAll(true); openTxForm('exp', Store.st.tx.get('o')); }); await page.waitForSelector('#tx-save'); await page.fill('#f-payee', '前の版で直した2'); await page.click('#tx-save'); await page.waitForFunction(() => Store.st.tx.get('o').payee === '前の版で直した2');
    await page.evaluate(() => { Sheet.closeAll(true); openProjForm(Store.st.misc.get('P')); }); await page.fill('#pj-memo', '前の版のメモ'); await page.click('#pj-save'); await page.evaluate(() => Store.flush());
    root = NEW; await boot(); assert.strictEqual(await page.evaluate(() => Store.st.misc.get('P').memo), '前の版のメモ');
    const s = await page.evaluate(() => [Store.st.tx.get('n').settle, Store.st.misc.get('P').budget]); assert.strictEqual(s[1], 100000); assert.strictEqual(await page.evaluate(() => Store.st.tx.get('o').claimTo), '架空協会'); assert.deepStrictEqual([s[0].net, s[0].got, s[0].status], [true, 2000, 'filed']);
    assert.deepStrictEqual(await all(), nums); assert.deepStrictEqual(errors, []);
  });
  await browser.close(); server.close(); if (prev) fs.rmSync(prev, { recursive: true, force: true });
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
