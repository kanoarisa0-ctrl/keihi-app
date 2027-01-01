/* 一部だけ精算されたときの残高の E2E（K-15 の8）。実ブラウザで、アプリのコードは模擬なし。データはすべて架空。
   G1. 申請額どおり・空欄は、いままでと同じ（精算済み、余分な項目は付かない）
   G2. 少ない金額は、残りの扱いを選ぶまで記録しない。「差額は自己負担」は、いままでと同じ結果
   G3. 「残りは後で受け取る」：精算済みにせず、未精算は残りだけ。自己負担は 0円のまま。確認中にしても・再起動しても残る
   G4. 残りを受け取ると精算済みになり、合計が申請額と一致。何回に分けても端数がずれない
   G5. 申請を取り消すと、受け取りの記録が消えることを知らせる
   実行: node test/partial-e2e.js（ポート PARTIAL_E2E_PORT、既定 8944。PARTIAL_BROWSER=webkit） */
const pw = require('playwright'), { spawn } = require('child_process'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.PARTIAL_BROWSER === 'webkit', PORT = +process.env.PARTIAL_E2E_PORT || 8944, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); } }
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo' }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
  const batch = (id, amts) => page.evaluate(async ({ id, amts }) => {
    const txs = amts.map((a, i) => Store.put('tx', { id: id + i, kind: 'exp', date: '2027-02-0' + (i + 1), cur: 'JPY', rate: 1, amount: a, jpy: a, cat: '交通費', payee: '架空商店' + i, burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T', receiptIds: [] }));
    applyBatch({ id, _t: 'batch', title: '架空申請' + id, target: 'adv_company', txIds: txs.map(t => t.id), filedDate: '2027-02-10' }, { status: 'filed' }); await Store.flush();
  }, { id, amts });
  const st = id => page.evaluate(id => { const l = Store.txs().filter(t => t.id.startsWith(id)), s = f => l.reduce((n, t) => n + f(t), 0), b = Store.st.misc.get(id); return { b: b.status, tx: l.map(t => t.settle), settled: s(Calc.settledAmt), left: s(Calc.unsettledOf), self: s(Calc.selfOf), company: s(Calc.companyOf), eff: s(Calc.eff) }; }, id);
  const show = async tab => { await page.evaluate(t => { Sheet.closeAll(true); V.settle.tab = t; location.hash = '#home'; }, tab); await page.waitForTimeout(100); await page.evaluate(() => { location.hash = '#settle'; }); await page.waitForSelector('#settle-target'); };
  const form = async (id, tab) => { await show(tab || 'filed'); await page.locator('.batch[data-id="' + id + '"] .btn.primary').click(); await page.waitForSelector('#sd-ok'); };
  await step('G1. 申請額どおり・空欄は、いままでと同じ', async () => {
    await batch('a', [1000, 2000]); await form('a'); assert.strictEqual(await page.inputValue('#sd-amt'), '3000'); assert.ok(!(await page.isVisible('#sd-rest-box')));
    await page.click('#sd-ok'); let r = await st('a'); assert.deepStrictEqual([r.b, r.settled, r.left, r.self], ['settled', 3000, 0, 0]); assert.deepStrictEqual(Object.keys(r.tx[0]).sort(), ['amount', 'batchId', 'date', 'status']);
    await batch('b', [500]); await form('b'); await page.fill('#sd-amt', ''); await page.click('#sd-ok'); r = await st('b'); assert.deepStrictEqual([r.b, r.settled], ['settled', 500]);
  });
  await step('G2. 少ない金額は、残りの扱いを選ぶまで記録しない。「差額は自己負担」はいままでと同じ', async () => {
    await batch('c', [1000, 2000]); await form('c'); await page.fill('#sd-amt', '2700'); assert.ok(await page.isVisible('#sd-rest-box'));
    await page.click('#sd-ok'); assert.strictEqual((await st('c')).b, 'filed'); await page.click('#sd-rest [data-v="self"]'); await page.click('#sd-ok');
    const r = await st('c'); assert.deepStrictEqual([r.b, r.tx.map(s => s.amount), r.self, r.left], ['settled', [900, 1800], 300, 0]);
  });
  await step('G3. 「残りは後で受け取る」：未精算は残りだけ・自己負担は0円のまま・確認中と再起動の後も残る', async () => {
    await batch('d', [1000, 2000, 3001]); await form('d'); await page.fill('#sd-amt', '2000'); await page.click('#sd-rest [data-v="later"]'); await page.click('#sd-ok');
    const want = { b: 'filed', settled: 2000, left: 4001, self: 0, eff: 6001 }, pick = r => ({ b: r.b, settled: r.settled, left: r.left, self: r.self, eff: r.eff });
    assert.deepStrictEqual(pick(await st('d')), want);
    await show('filed'); assert.ok(/受け取り済み ¥2,000.*残り ¥4,001/.test(await page.textContent('.batch[data-id="d"] .batch-got')));
    await page.locator('.batch[data-id="d"] .btn', { hasText: '確認中にする' }).click(); await page.evaluate(() => Store.flush()); await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    assert.deepStrictEqual(pick(await st('d')), Object.assign({}, want, { b: 'checking' }));
    const o = await page.evaluate(() => { const l = Store.txs(); return [Calc.outstanding(l).unsettled, Calc.todoCounts(l, '2027-03-01', '2027').unsettledAmt, Calc.tripSummary({ id: 'T' }, l).unsettled]; }); assert.deepStrictEqual(o, [4001, 4001, 4001], 'ホーム・やること・遠征が同じ残り');
  });
  await step('G4. 残りを受け取ると精算済み。何回に分けても合計が申請額と一致', async () => {
    await form('d', 'checking'); assert.strictEqual(await page.inputValue('#sd-amt'), '4001'); await page.fill('#sd-amt', '1'); await page.click('#sd-rest [data-v="later"]'); await page.click('#sd-ok');
    assert.strictEqual((await st('d')).left, 4000); await form('d', 'checking'); await page.click('#sd-ok');
    const r = await st('d'); assert.deepStrictEqual([r.b, r.settled, r.left, r.self], ['settled', 6001, 0, 0]); assert.ok(r.tx.every(s => s.got === undefined));
    assert.strictEqual(await page.evaluate(() => Store.st.misc.get('d').got.length), 2, '受け取りごとの記録を残す');
  });
  await step('G5. 申請を取り消すと、受け取りの記録が消えることを知らせる', async () => {
    await batch('e', [1000]); await form('e'); await page.fill('#sd-amt', '400'); await page.click('#sd-rest [data-v="later"]'); await page.click('#sd-ok'); await show('filed');
    await page.locator('.batch[data-id="e"] .btn', { hasText: '申請を取り消す' }).click(); await page.waitForSelector('.dlg-wrap'); assert.ok(/受け取り済み ¥400 の記録も消えます/.test(await page.textContent('.dlg-wrap')));
    await page.locator('.dlg-wrap button', { hasText: '未申請に戻す' }).click(); await page.waitForTimeout(200); assert.strictEqual((await st('e')).left, 1000);
  });
  await step('G6. ごみ箱に入れた支出は申請額に含めない。0円と決めた自己負担にも、受け取れなかった差額が入る', async () => {
    await batch('f', [1000, 2000]); await page.evaluate(async () => { Store.trash('tx', 'f1'); await Store.flush(); }); await form('f'); assert.strictEqual(await page.inputValue('#sd-amt'), '1000'); await page.click('#sd-ok');
    let r = await st('f'); assert.deepStrictEqual([r.b, r.settled, r.left], ['settled', 1000, 0]);
    await page.evaluate(async () => { Store.put('tx', { id: 'g0', kind: 'exp', date: '2027-02-01', cur: 'JPY', rate: 1, amount: 1000, jpy: 1000, cat: '交通費', payee: '架空商店', burden: 'adv_company', settle: { status: 'unfiled' }, selfJpy: 0, receiptIds: [] }); applyBatch({ id: 'g', _t: 'batch', title: '架空申請g', target: 'adv_company', txIds: ['g0'], filedDate: '2027-02-10' }, { status: 'filed' }); await Store.flush(); });
    await form('g'); await page.fill('#sd-amt', '900'); await page.click('#sd-rest [data-v="self"]'); await page.click('#sd-ok'); r = await st('g'); assert.deepStrictEqual([r.settled, r.self, r.company], [900, 100, 900]);
  });
  await step('G7. ホームの「やること」から開くと精算先の絞り込みを外す。出力した明細を読み込むとき、精算状況の列を取り違えない', async () => {
    const r = await page.evaluate(() => { V.settle.org = '架空協会'; const m = IO.guessMap(['精算先', '利用日', '支払先', '精算対象額(円)', '精算状況', '精算日']); return m.settle; }); assert.strictEqual(r, 4);
    await batch('h', [700]); await page.evaluate(() => { Sheet.closeAll(true); location.hash = '#home'; }); await page.click('#todo-unsettled .home-todo-main'); await page.waitForSelector('#settle-target'); assert.strictEqual(await page.evaluate(() => V.settle.org), '');
    assert.deepStrictEqual(errors, []);
  });
  await browser.close(); srv.kill();
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
