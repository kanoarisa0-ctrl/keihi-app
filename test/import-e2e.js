/* インポート（Excel・CSV の取り込み）と、精算の記録の E2E（2027-01-02、CHANGELOG 105〜109）。実ブラウザで、アプリのコードは模擬なし。データはすべて架空。
   I1. 日付のセルがある Excel を、遠征先の時間帯でも1日ずれずに取り込む（アプリの画面から。カード明細の Excel も）
   I2. このアプリが出した取引の表・精算の表を読んでも、精算の状況（申請済み・確認中・精算済み）と現物支援が変わらない
   I3. 申請の後にごみ箱に入れた支出は、「精算済みにする」の合計・按分に入らない
   実行: node test/import-e2e.js（ポート IMPORT_E2E_PORT、既定 8943。IMPORT_BROWSER=webkit で Safari と同じエンジン） */
const pw = require('playwright');
const WEBKIT = process.env.IMPORT_BROWSER === 'webkit';
const { spawn } = require('child_process');
const path = require('path'), assert = require('assert');
const PORT = +process.env.IMPORT_E2E_PORT || 8943, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 12).join('\n     ')); }
}
/* 日付のセル（シリアル値＋日付の書式）がある Excel を作る */
const XLSX = require('../vendor/xlsx.full.min.js');
const serial = s => Date.parse(s + 'T00:00:00Z') / 86400000 + 25569;
function xlsx(rows) {
  const ws = XLSX.utils.aoa_to_sheet(rows.map(r => r.map(c => (c && c.d ? serial(c.d) : c))));
  rows.forEach((r, i) => r.forEach((c, j) => { if (c && c.d) ws[XLSX.utils.encode_cell({ r: i, c: j })].z = 'yyyy/mm/dd'; }));
  return Buffer.from(XLSX.write({ SheetNames: ['表'], Sheets: { 表: ws } }, { type: 'buffer', bookType: 'xlsx' }));
}
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function main() {
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const errors = [];
  const openApp = async tz => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: tz });
    // 時差を分に丸めて返すブラウザ（Node と同じ動き）を再現する。秒まで返すブラウザでは、ずれは起きない
    await ctx.addInitScript(() => { const f = Date.prototype.getTimezoneOffset; window.__raw = f.call(new Date(1899, 11, 30)); Date.prototype.getTimezoneOffset = function () { return Math.trunc(f.call(this)); }; });
    const page = await ctx.newPage();
    page.on('pageerror', e => { if (WEBKIT && /service-worker\.js due to access control checks\.?$/.test(e.message)) return; errors.push('PAGEERROR: ' + e.message); });
    page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
    return { ctx, page };
  };
  const choose = async (page, btn, name, buffer) => {
    const [c] = await Promise.all([page.waitForEvent('filechooser'), page.click(btn)]);
    await c.setFiles({ name, mimeType: MIME, buffer });
  };

  for (const tz of ['Asia/Singapore', 'Europe/Paris', 'Asia/Hong_Kong', 'Asia/Tokyo', 'America/New_York']) await step('I1. Excel の日付を1日ずらさずに取り込む（' + tz + '）', async () => {
    const { ctx, page } = await openApp(tz);
    console.log('  （' + tz + '：1899年の時差 ' + await page.evaluate(() => window.__raw) + '分。小数なら、このブラウザは秒まで返す）');
    await page.evaluate(() => { location.hash = '#import'; }); await page.waitForSelector('#imp-pick');
    await choose(page, '#imp-pick', '家計簿.xlsx', xlsx([['日付', '支払先', '金額'], [{ d: '2027-01-01' }, 'テスト商店', 1200], [{ d: '2026-07-31' }, 'テスト食堂', 800]]));
    await page.click('#imp-run'); await page.click('.dlg-wrap .btn.primary, .dlg .btn.primary');
    await page.waitForFunction(() => Store.txs().length === 2);
    assert.deepStrictEqual(await page.evaluate(() => Store.txs().map(t => [t.date, t.payee, t.jpy]).sort()), [['2026-07-31', 'テスト食堂', 800], ['2027-01-01', 'テスト商店', 1200]]);
    await page.evaluate(() => { location.hash = '#card'; }); await page.waitForSelector('#ci-pick');
    await choose(page, '#ci-pick', '明細.xlsx', xlsx([['利用日', '利用店名', '利用金額'], [{ d: '2027-01-01' }, 'テスト商店', 1200]]));
    await page.waitForFunction(() => CardUI.imp && CardUI.imp.lines && CardUI.imp.lines.length === 1);
    assert.strictEqual(await page.evaluate(() => CardUI.imp.lines[0].date), '2027-01-01');
    await ctx.close();
  });

  const { ctx, page } = await openApp('Asia/Tokyo');
  await step('I2. アプリが出した表を読んでも、精算の状況と現物支援が変わらない', async () => {
    const r = await page.evaluate(async () => {
      const S = ['unfiled', 'filed', 'checking', 'settled'], E = (id, o) => Object.assign({ id, kind: 'exp', date: '2027-01-02', cur: 'JPY', rate: 1, amount: 1000, jpy: 1000, payee: 'テスト' + id, cat: '宿泊費', receiptIds: [], burden: 'adv_company' }, o);
      const txs = S.map(s => E(s, { settle: { status: s } })).concat([{ id: 'g', kind: 'inc', date: '2027-01-02', cur: 'JPY', rate: 1, amount: 5000, jpy: 5000, payee: 'テスト支援', incType: 'inkind', payStatus: 'paid', receiptIds: [] }]);
      const read = rows => { const head = Object.keys(rows[0]), a = [head, ...rows.map(x => head.map(k => x[k]))], map = IO.guessMap(head); return { col: head[map.settle], items: IO.buildRows(a, 0, map, { kind: 'auto', burden: 'adv_company' }) }; };
      const a = read(IO.txRows(txs)), b = read(settleRows(txs.slice(0, 4)));
      return { a: a.items.map(i => (i.tx.settle ? i.tx.settle.status : i.tx.incType)), b: b.items.map(i => i.tx.settle.status), cols: [a.col, b.col], err: [...a.items, ...b.items].flatMap(i => i.errors) };
    });
    assert.deepStrictEqual(r, { a: ['unfiled', 'filed', 'checking', 'settled', 'inkind'], b: ['unfiled', 'filed', 'checking', 'settled'], cols: ['精算状況', '精算状況'], err: [] });
  });
  await step('I3. 申請の後にごみ箱に入れた支出は、精算済みにするときの合計に入らない', async () => {
    await page.evaluate(async () => {
      for (const [id, jpy] of [['a', 3000], ['b', 2000], ['c', 5000]]) Store.put('tx', { id, kind: 'exp', date: '2027-01-02', cur: 'JPY', rate: 1, amount: jpy, jpy, payee: 'テスト' + id, cat: '宿泊費', receiptIds: [], burden: 'adv_company', settle: { status: 'unfiled' } });
      const b = applyBatch({ id: 'b1', _t: 'batch', title: 'テスト申請', target: 'adv_company', txIds: ['a', 'b', 'c'], filedDate: '2027-01-02' }, { status: 'filed' });
      Store.trash('tx', 'c'); openSettleDone(b);
    });
    await page.waitForSelector('#sd-amt'); assert.strictEqual(await page.inputValue('#sd-amt'), '5000');
    await page.click('#sd-ok'); await page.waitForFunction(() => Store.st.misc.get('b1').status === 'settled');
    assert.deepStrictEqual(await page.evaluate(() => ['a', 'b', 'c'].map(i => { const t = Store.st.tx.get(i); return [t.settle.status, t.settle.amount, Calc.overpaid(t)]; })), [['settled', 3000, 0], ['settled', 2000, 0], ['filed', null, 0]]);
  });
  await step('エラーが出ていない', async () => assert.deepStrictEqual(errors, []));
  await ctx.close(); await browser.close();
}
startServer().then(main).catch(e => { console.error(e); results.push(['FAIL', 'main', e.message]); }).finally(() => {
  if (serverProc) serverProc.kill();
  const bad = results.filter(r => r[0] !== 'PASS').length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
});
