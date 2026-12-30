/* 立替の申請額から「最終的な自己負担額」を除く（判断待ちの案A）の E2E。データはすべて架空。実行: node test/claim-e2e.js（CLAIM_E2E_PORT、既定 8946。CLAIM_BROWSER=webkit） */
const pw = require('playwright'), { spawn } = require('child_process'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.CLAIM_BROWSER === 'webkit', PORT = +process.env.CLAIM_E2E_PORT || 8946, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); } }
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo' }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
  await page.evaluate(async () => {
    Store.put('misc', { id: 'T', _t: 'trip', name: '架空オープン', start: '2027-02-01', end: '2027-02-03' });
    const mk = (id, jpy, o) => Store.put('tx', Object.assign({ id, kind: 'exp', date: '2027-02-01', cur: 'JPY', rate: 1, amount: jpy, jpy, cat: '交通費', payee: '架空商店' + id, burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T', receiptIds: [] }, o));
    mk('p1', 10000, { selfJpy: 3000 }); mk('p2', 5000);
    // この扱いより前に申請・精算した分
    mk('o1', 4000, { selfJpy: 1000, settle: { status: 'filed', batchId: 'old' } }); mk('o2', 4000, { selfJpy: 1000, settle: { status: 'settled', amount: null, date: '2027-02-05' } });
    Store.put('misc', { id: 'old', _t: 'batch', title: '前の申請', target: 'adv_company', txIds: ['o1'], filedDate: '2027-02-04', status: 'filed' }); await Store.flush();
  });
  const val = ids => page.evaluate(ids => { const l = ids.map(i => Store.st.tx.get(i)), s = f => l.reduce((n, t) => n + f(t), 0); return { claim: s(Calc.claimOf), settled: s(Calc.settledAmt), left: s(Calc.unsettledOf), self: s(Calc.selfOf), company: s(Calc.companyOf), over: s(Calc.overpaid), eff: s(Calc.eff) }; }, ids);
  const show = async tab => { await page.evaluate(t => { Sheet.closeAll(true); V.settle.tab = t; V.settle.picked.clear(); location.hash = '#home'; }, tab); await page.waitForTimeout(100); await page.evaluate(() => { location.hash = '#settle'; }); await page.waitForSelector('#settle-target'); };
  await step('H1. 未申請：申請額・未精算・精算書・CSV・メールは自己負担を除いた額。合計は支払額と一致', async () => {
    const v = await val(['p1', 'p2']); assert.deepStrictEqual(v, { claim: 12000, settled: 0, left: 12000, self: 3000, company: 12000, over: 0, eff: 15000 });
    await show('unfiled'); assert.ok(/3,000 は、申請する金額から除いて|4,000/.test(await page.textContent('#settle-own'))); await page.click('#pick-all'); assert.ok(/2件 ¥12,000/.test(await page.textContent('.pick-sum')));
    const r = await page.evaluate(() => { const txs = ['p1', 'p2'].map(i => Store.st.tx.get(i)), b = Fin.buildSettlement({ txs, tpl: Fin.templates({})[0], today: '2027-02-10', ctx: {} }); return { sum: JSON.stringify(b.sheets), rows: settleRows(txs).map(x => x['精算対象額(円)']) }; });
    const mail = await page.evaluate(() => { Assist.mail('settle', { batch: { title: '架空' }, txs: ['p1', 'p2'].map(i => Store.st.tx.get(i)) }); const t = [...document.querySelectorAll('.sheet textarea')].map(x => x.value).join(''); Sheet.closeAll(true); return t; }); assert.ok(/合計金額: ¥12,000/.test(mail) && /¥7,000（支払額 ¥10,000 から自己負担分を除く）/.test(mail), mail);
    assert.deepStrictEqual(r.rows, [7000, 5000]); assert.ok(/"合計金額\(円\)","内容":12000/.test(r.sum) && /7000/.test(r.sum), r.sum);
  });
  await step('H2. この扱いより前に申請・精算した分の額は変わらない', async () => {
    assert.deepStrictEqual(await val(['o1']), { claim: 4000, settled: 0, left: 4000, self: 1000, company: 3000, over: 0, eff: 4000 });
    assert.deepStrictEqual(await val(['o2']), { claim: 4000, settled: 4000, left: 0, self: 1000, company: 3000, over: 0, eff: 4000 });
  });
  await step('H3. まとめて申請 → 一部受け取り → 残りを受け取って精算済み。どの段階も自己負担＋会社負担＝支払額', async () => {
    await show('unfiled'); await page.click('#pick-all'); await page.click('#pick-file'); await page.click('#bt-ok'); await page.waitForTimeout(200);
    assert.deepStrictEqual(await page.evaluate(() => ['p1', 'p2'].map(i => Store.st.tx.get(i).settle.net)), [true, undefined]); assert.strictEqual((await val(['p1', 'p2'])).left, 12000);
    const id = await page.evaluate(() => Store.st.tx.get('p1').settle.batchId), form = async () => { await show('filed'); await page.locator('.batch[data-id="' + id + '"] .btn.primary').click(); await page.waitForSelector('#sd-ok'); };
    await form(); assert.strictEqual(await page.inputValue('#sd-amt'), '12000'); await page.fill('#sd-amt', '6000'); await page.click('#sd-rest [data-v="later"]'); await page.click('#sd-ok');
    let v = await val(['p1', 'p2']); assert.deepStrictEqual([v.settled, v.left, v.self], [6000, 6000, 3000]);
    await form(); assert.strictEqual(await page.inputValue('#sd-amt'), '6000'); await page.click('#sd-ok');
    v = await val(['p1', 'p2']); assert.deepStrictEqual(v, { claim: 12000, settled: 12000, left: 0, self: 3000, company: 12000, over: 0, eff: 15000 });
    assert.deepStrictEqual(await page.evaluate(() => ['p1', 'p2'].map(i => Store.st.tx.get(i).settle.amount)), [7000, 5000]);
  });
  await step('H4. 入力画面で直接「精算済み」にしても同じ。申請額より少ないときは、差額も自己負担に入る', async () => {
    await page.evaluate(async () => { Store.put('tx', { id: 'q1', kind: 'exp', date: '2027-02-02', cur: 'JPY', rate: 1, amount: 10000, jpy: 10000, cat: '交通費', payee: '架空商店q', burden: 'adv_company', selfJpy: 3000, settle: { status: 'unfiled' }, receiptIds: [] }); await Store.flush(); });
    await page.evaluate(() => { Sheet.closeAll(true); openTxForm('exp', Store.st.tx.get('q1')); }); await page.waitForSelector('#f-settle', { state: 'attached' });
    await page.evaluate(() => { document.querySelectorAll('.sheet details').forEach(d => { d.open = true; }); }); await page.click('#f-settle [data-v="settled"]'); await page.fill('#f-settle-amt', ''); await page.click('#tx-save'); await page.waitForTimeout(400);
    let v = await val(['q1']); assert.deepStrictEqual([v.settled, v.self, v.company], [7000, 3000, 7000]);
    await page.evaluate(async () => { const t = Store.st.tx.get('q1'); Store.put('tx', Object.assign({}, t, { settle: Object.assign({}, t.settle, { amount: 6000 }) })); await Store.flush(); });
    v = await val(['q1']); assert.deepStrictEqual([v.settled, v.self, v.company], [6000, 4000, 6000]);
  });
  await step('H5. 申請を取り消すと未申請に戻り、除いた額のまま。画面を回ってもエラーが無い', async () => {
    await show('filed'); await page.locator('.batch[data-id="old"] .btn', { hasText: '申請を取り消す' }).click(); await page.waitForSelector('.dlg-wrap'); await page.locator('.dlg-wrap button', { hasText: '未申請に戻す' }).click(); await page.waitForTimeout(200);
    assert.strictEqual((await val(['o1'])).left, 3000);
    for (const x of ['home', 'trips', 'tax', 'analysis', 'export']) { await page.evaluate(h => { location.hash = h; }, x); await page.waitForTimeout(100); } assert.deepStrictEqual(errors, []);
  });
  await browser.close(); srv.kill();
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
