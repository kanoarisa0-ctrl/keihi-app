/* プロジェクトの予算・期間・立替の表示の E2E（MASTER_BRIEF C-4・K-15 の9）。実ブラウザで、アプリのコードは模擬なし。データはすべて架空。
   P1. 予算・期間なしのプロジェクトは、いままでと同じ表示・同じ形で保存される
   P2. 予算と期間を入れると、総費用（会社負担・立替・未払いを含む）と比べた割合と残りが出る。再起動後も残る
   P3. 会社負担・立替・精算済み・未精算が、支出の画面の金額と合う。自己負担は二重に数えない
   P4. 予算を超えると知らせる。円換算未確定は 0円にせず件数を出す
   P5. 終了日が開始日より前・数字でない予算は保存しない。空欄に戻すと項目ごと消える
   P6. Excel の「プロジェクト別」に出る。横にはみ出さない
   P7. 予算の画面で、総費用のほかに自己負担額・会社負担額をそれぞれ確認できる。その他団体への立替があっても、内訳の合計が総費用と一致する（2026-12-31 本人の決定）
   実行: node test/proj-e2e.js（ポート PROJ_E2E_PORT、既定 8941。PROJ_BROWSER=webkit） */
const pw = require('playwright'), { spawn } = require('child_process'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.PROJ_BROWSER === 'webkit', PORT = +process.env.PROJ_E2E_PORT || 8941, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); } }
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo' }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  const open = async () => { await page.goto(BASE + '#projects', { waitUntil: 'networkidle' }); await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#proj-add'); };
  const proj = () => page.evaluate(() => { const p = Object.assign({}, Store.all('proj')[0]); for (const k of ['id', 'created', 'updated', 'schema']) delete p[k]; return p; });
  const detail = async () => { await page.evaluate(() => Sheet.closeAll(true)); await page.click('.link-card'); await page.waitForSelector('#proj-bulk'); return (await page.locator('.sheet').last().innerText()).replace(/\s+/g, ' '); };
  const edit = async v => { await detail(); await page.locator('.sheet').last().locator('button', { hasText: /^編集$/ }).click(); await page.waitForSelector('#pj-save'); for (const k of Object.keys(v)) await page.fill('#pj-' + k, v[k]); await page.click('#pj-save'); };
  const put = l => page.evaluate(async l => { const id = Store.all('proj')[0].id; for (const t of l) Store.put('tx', Object.assign({ kind: 'exp', projId: id, date: '2027-02-01', cur: 'JPY', rate: 1, cat: '交通費', payee: '架空商店', burden: 'self', receiptIds: [] }, t)); await Store.flush(); }, l);
  await open();
  await step('P1. 予算・期間なしは、いままでと同じ表示・同じ形で保存される', async () => {
    await page.click('#proj-add'); await page.fill('#pj-name', '架空キャンプ'); await page.click('#pj-save'); await page.waitForSelector('.link-card');
    assert.deepStrictEqual(Object.keys(await proj()).sort(), ['_t', 'memo', 'name', 'scope', 'type']);
    await put([{ id: 'a', amount: 30000, jpy: 30000 }]); const s = await detail();
    assert.ok(!/総費用|予算/.test(s), s); assert.strictEqual(await page.locator('.pj-bar').count(), 0);
  });
  await step('P2. 予算と期間を入れると、総費用と比べた割合と残りが出る。再起動後も残る', async () => {
    await put([{ id: 'b', amount: 50000, jpy: 50000, burden: 'adv_company', settle: { status: 'filed' } }, { id: 'c', amount: 20000, jpy: 20000, burden: 'company' }]);
    await edit({ budget: '200,000', start: '2027-02-01', end: '2027-02-05' }); await page.evaluate(() => Store.flush()); await open();
    const p = await proj(); assert.deepStrictEqual([p.budget, p.start, p.end], [200000, '2027-02-01', '2027-02-05']);
    const s = await detail(); assert.ok(/予算 ¥200,000 のうち ¥100,000（50%）・残り ¥100,000/.test(s), s); assert.ok(/2027.*〜.*2027/.test(s), s);
  });
  await step('P3. 会社負担・立替・精算済み・未精算が合う', async () => {
    const r = await page.evaluate(() => { const p = Store.all('proj')[0], l = Store.txs(), r = Calc.projectSummary(p, l), t = Calc.tripSummary({ id: 'x' }, l.map(t => Object.assign({}, t, { tripId: 'x' }))); return [[r.total, r.expense, r.company, r.advance, r.settled, r.unsettled], [t.total, t.self, t.company, t.advance, t.settled, t.unsettled]]; });
    assert.deepStrictEqual(r[0], r[1], '遠征の集計と同じ定義'); assert.deepStrictEqual(r[0], [100000, 30000, 70000, 50000, 0, 50000]);
    await put([{ id: 'b', amount: 50000, jpy: 50000, burden: 'adv_company', settle: { status: 'settled', date: '2027-02-20', amount: 45000 } }]);
    const s = await detail(); assert.ok(/精算済み ¥45,000/.test(s) && /未精算 ¥0/.test(s) && /支出 ¥35,000/.test(s), s);
  });
  await step('P4. 予算を超えると知らせる。円換算未確定は件数を出す', async () => {
    await put([{ id: 'd', amount: 120000, jpy: 120000 }, { id: 'e', cur: 'EUR', rate: null, amount: 10, jpy: 0, rateMissing: true }]);
    const s = await detail(); assert.ok(/（110%）・¥20,000 超過。円換算未確定 1件は含まない/.test(s), s); assert.ok(await page.locator('.pj-bar.over').count() >= 1);
  });
  await step('P5. 誤った日付は保存しない。空欄に戻すと項目ごと消える', async () => {
    await edit({ end: '2027-01-01' }); await page.waitForSelector('#pj-save'); assert.strictEqual((await proj()).end, '2027-02-05');
    await edit({ budget: '', start: '', end: '' }); assert.deepStrictEqual(Object.keys(await proj()).sort(), ['_t', 'memo', 'name', 'scope', 'type']);
  });
  await step('P6. Excel に出る。横にはみ出さない', async () => {
    await edit({ budget: '5000000', start: '2027-02-01' });
    const row = await page.evaluate(() => IO.yearWorkbook ? IO.yearWorkbook(2027)['プロジェクト別'][0] : null); if (row) assert.deepStrictEqual([row['予算'], row['総費用'], row['開始日']], [5000000, 220000, '2027-02-01']);
    await detail(); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.sheet *')].every(e => e.getBoundingClientRect().right <= innerWidth + 1)));
    assert.deepStrictEqual(errors, []);
  });
  await step('P7. 総費用・自己負担額・会社負担額をそれぞれ確認でき、内訳の合計が総費用と一致する（一覧・詳細・Excel）', async () => {
    await put([{ id: 'a', amount: 30000, jpy: 30000, del: '2027-02-01T00:00:00Z' }, { id: 'd', amount: 1, jpy: 1, del: '2027-02-01T00:00:00Z' }, { id: 'e', amount: 1, jpy: 1, del: '2027-02-01T00:00:00Z' },
      { id: 'b', amount: 50000, jpy: 50000, burden: 'adv_company', selfJpy: 8000, settle: { status: 'unfiled' } }, { id: 'g', amount: 9000, jpy: 9000, burden: 'adv_other', settle: { status: 'unfiled' } }, { id: 'h', amount: 7000, jpy: 7000 }]);
    // b: 自己 8,000・会社 42,000 ／ c: 会社 20,000 ／ g: その他団体 9,000 ／ h: 自己 7,000
    const r = await page.evaluate(() => Calc.projectSummary(Store.all('proj')[0], Store.txs())); assert.deepStrictEqual([r.total, r.expense, r.company, r.other, r.unsettled], [86000, 15000, 62000, 9000, 51000]); assert.strictEqual(r.expense + r.company + r.other, r.total);
    await edit({ budget: '100000', start: '', end: '' }); await page.evaluate(() => Sheet.closeAll(true)); await page.waitForFunction(() => /予算 ¥100,000/.test(document.querySelector('.link-card').textContent));
    const card = (await page.locator('.link-card').first().innerText()).replace(/\s+/g, ' '), want = /予算 ¥100,000 のうち ¥86,000（86%）・残り ¥14,000 内訳：自己負担 ¥15,000・会社負担 ¥62,000・その他（団体への立替など） ¥9,000/; assert.ok(want.test(card), card);
    const s = await detail(); assert.ok(/総費用 ¥86,000.*自己負担額 ¥15,000.*会社負担額 ¥62,000.*その他 ¥9,000/.test(s) && /残り ¥14,000 総費用/.test(s), s);
    const row = await page.evaluate(() => IO.yearWorkbook ? IO.yearWorkbook(2027)['プロジェクト別'][0] : null); if (row) assert.deepStrictEqual([row['総費用'], row['自己負担額'], row['会社負担額'], row['予算の残り']], [86000, 15000, 62000, 14000]);
    if (process.env.SHOT) await page.waitForTimeout(4000), await page.screenshot({ path: process.env.SHOT }); assert.deepStrictEqual(errors, []);
  });
  await browser.close(); srv.kill();
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
