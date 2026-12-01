/* ブラウザ自動テスト（テスト用の模擬保存先を使用。本番データには触れない）
   事前に: node test/server.js 8765   実行: node test/e2e.js */
const { chromium, devices } = require('playwright');
const fs = require('fs'), path = require('path'), assert = require('assert');
const XLSX = require('../vendor/xlsx.full.min.js');
const OUT = path.join(__dirname, 'out'), BASE = 'http://localhost:8765/';
const U = 'u_e2e_' + Date.now();
const results = [];
const yenNum = s => +String(s).replace(/[^\d-]/g, '');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 14'] });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
  p.on('pageerror', e => errs.push('PAGEERROR ' + e.message));
  const go = async (hash, user) => { await p.goto(BASE + '?user=' + (user || U) + '#' + (hash || 'home')); await p.waitForSelector('#app:not([hidden])'); await p.waitForTimeout(150); };
  const step = async (name, f) => { try { await f(); results.push(['PASS', name]); console.log('PASS', name); } catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n   ', e.message.split('\n').slice(0,14).join('\n    ')); await p.screenshot({ path: path.join(OUT, 'fail_' + results.length + '.png') }).catch(() => {}); await p.evaluate(() => { try { Sheet.closeAll(); document.querySelectorAll('.dlg-wrap').forEach(e => e.remove()); } catch (e) {} }).catch(() => {}); } };
  const stat = async label => yenNum(await p.locator('.stat', { hasText: label }).first().locator('.stat-v').textContent());
  const txCount = () => p.evaluate(() => Store.txs().length);
  const toastGone = () => p.waitForTimeout(200);

  // テスト用の領収書画像を作る
  const rp = await (await b.newContext({ viewport: { width: 420, height: 640 }, deviceScaleFactor: 2 })).newPage();
  await rp.setContent('<body style="font:22px/1.6 sans-serif;padding:24px;background:#fff;color:#000"><div style="font-size:28px;font-weight:bold">ホテルサンプル東京</div><div>東京都港区1-2-3</div><div>TEL 03-1234-5678</div><div>2026年11月28日 10:12</div><hr><div>宿泊料 1泊　　　¥11,636</div><div>消費税(10%)　　 ¥1,164</div><div style="font-size:28px;font-weight:bold">合計　　　¥12,800</div><div>No. A-00123</div></body>');
  const receiptPng = path.join(OUT, 'receipt.png'); await rp.screenshot({ path: receiptPng });
  await rp.setContent('<body style="font:22px/1.6 sans-serif;padding:24px;background:#fff;color:#000"><div style="font-size:28px;font-weight:bold">CAFE CENTRAL</div><div>12 Main Street, Budapest</div><div>15/03/2026 19:22</div><hr><div>Lunch menu 18.50</div><div>Water 4.00</div><div>VAT 2.05</div><div style="font-size:28px;font-weight:bold">TOTAL EUR 22.50</div></body>');
  const receipt2 = path.join(OUT, 'receipt_eur.png'); await rp.screenshot({ path: receipt2 });

  await go();
  await step('起動: ログイン済みユーザーでホームが開き、架空データがない', async () => {
    assert.strictEqual(await txCount(), 0);
    assert.strictEqual(yenNum(await p.textContent('#hero-month .hero-v')), 0);
    assert.ok(await p.locator('.empty', { hasText: 'まだ取引がありません' }).count());
  });
  await step('下部ナビ: 5つのボタンが他要素に隠れず押せる・十分な大きさ', async () => {
    for (const id of ['tab-home', 'tab-tx', 'tab-add', 'tab-receipts', 'tab-more']) {
      const r = await p.evaluate(id => { const e = document.getElementById(id), b = e.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return { h: b.height, w: b.width, hit: e.contains(top), bottomGap: innerHeight - b.bottom }; }, id);
      assert.ok(r.hit, id + ' が前面にない'); assert.ok(r.h >= 44 && r.w >= 44, id + ' が小さい ' + r.h);
    }
    const pb = await p.evaluate(() => getComputedStyle(document.getElementById('tabbar')).paddingBottom);
    assert.ok(parseFloat(pb) >= 6);
    const css = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.ok(/#tabbar\{[^}]*env\(safe-area-inset-bottom/.test(css), 'safe-area未対応');
  });
  await step('遠征の登録', async () => {
    await go('trips'); await p.click('#trip-add'); await p.fill('#tr-name', 'W杯ブダペスト大会'); await p.fill('#tr-country', 'ハンガリー'); await p.fill('#tr-start', '2026-03-12'); await p.fill('#tr-end', '2026-03-17'); await p.click('#tr-save');
    await p.waitForSelector('.card', { hasText: 'W杯ブダペスト大会' });
  });
  await step('支出登録（円・最小入力）', async () => {
    await go(); await p.click('#q-exp'); await p.fill('#f-amount', '3200'); await p.fill('#f-payee', 'JR東日本'); await p.dispatchEvent('#f-payee', 'change');
    assert.strictEqual(await p.inputValue('#f-cat'), '交通費', 'カテゴリー候補');
    await p.click('#tx-save'); await p.waitForSelector('.tx-row', { hasText: 'JR東日本' });
    assert.strictEqual(await txCount(), 1);
    assert.strictEqual(yenNum(await p.locator('#hero-month .hero-row b').nth(1).textContent()), 3200);
  });
  await step('支出登録（外貨・会社立替・遠征紐付け・レート固定）', async () => {
    await p.click('#q-exp'); await p.fill('#f-amount', '120'); await p.selectOption('#f-cur', 'EUR'); await p.fill('#f-rate', '160.5');
    assert.strictEqual(await p.inputValue('#f-jpy'), '19260');
    await p.fill('#f-date', '2026-03-13'); await p.fill('#f-payee', 'Hotel Danube'); await p.selectOption('#f-cat', '宿泊費');
    await p.click('#f-burden button:has-text("会社立替")');
    await p.click('details.more > summary'); await p.selectOption('#f-trip', { label: 'W杯ブダペスト大会' }); await p.fill('#f-billed', '19580');
    await p.click('#tx-save'); await toastGone();
    const t = await p.evaluate(() => Store.txs().find(t => t.payee === 'Hotel Danube'));
    assert.strictEqual(t.cur, 'EUR'); assert.strictEqual(t.amount, 120); assert.strictEqual(t.rate, 160.5); assert.strictEqual(t.jpy, 19260); assert.strictEqual(t.billed, 19580); assert.strictEqual(t.burden, 'adv_company'); assert.ok(t.tripId); assert.strictEqual(t.settle.status, 'unfiled');
    // 既定レートを変えても過去取引は変わらない
    await p.evaluate(() => Store.saveSettings({ rates: { EUR: 999 } })); await p.waitForTimeout(200);
    assert.strictEqual(await p.evaluate(() => Store.txs().find(t => t.payee === 'Hotel Danube').jpy), 19260);
  });
  await step('収入登録（未入金）', async () => {
    await go(); await p.click('#q-inc'); await p.fill('#f-amount', '50000'); await p.fill('#f-payee', '○○フェンシングクラブ'); await p.selectOption('#f-cat', '個人レッスン'); await p.click('#tx-save'); await toastGone();
    await p.click('#q-inc'); await p.fill('#f-amount', '300000'); await p.selectOption('#f-cat', '給与'); await p.fill('#f-payee', '所属企業');
    await p.click('details.more > summary'); assert.strictEqual(await p.inputValue('#f-cls'), 'salary', '給与カテゴリーは給与区分'); await p.click('#f-paystatus button:has-text("入金済み")'); await p.click('#tx-save'); await toastGone();
  });
  await step('収支集計: 給与は副業収入に混ざらず、立替は自己負担に入らない', async () => {
    await go();
    assert.strictEqual(yenNum(await p.locator('#hero-year .hero-row b').nth(0).textContent()), 50000);
    assert.strictEqual(yenNum(await p.locator('#hero-year .hero-row b').nth(1).textContent()), 3200);
    assert.strictEqual(await stat('未精算金額'), 19580); assert.strictEqual(await stat('未入金金額'), 50000);
    assert.ok(await p.locator('.note', { hasText: '給与 ¥300,000' }).count());
  });
  await step('領収書: 撮影→画像保存→OCRで自動入力→登録（日本語）', async () => {
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#q-camera')]);
    await fc.setFiles(receiptPng);
    await p.waitForSelector('#tx-form');
    await p.waitForFunction(() => /読み取り結果|読み取れた項目|できませんでした/.test(document.getElementById('ocr-state').textContent), null, { timeout: 120000 });
    const state = await p.textContent('#ocr-state'); console.log('     OCR:', state);
    const amount = await p.inputValue('#f-amount'), date = await p.inputValue('#f-date'), payee = await p.inputValue('#f-payee');
    console.log('     OCR fields:', { amount, date, payee, cat: await p.inputValue('#f-cat') });
    assert.strictEqual(amount, '12800'); assert.strictEqual(date, '2026-11-28');
    await p.click('#tx-save'); await toastGone();
    const r = await p.evaluate(() => { const rc = Store.rcs()[0]; return { n: Store.rcs().length, asset: !!rc.assetId, tx: !!rc.txId, st: Receipts.status(rc), txt: (rc.ocr.text || '').length }; });
    assert.deepStrictEqual({ n: r.n, asset: r.asset, tx: r.tx, st: r.st }, { n: 1, asset: true, tx: true, st: 'done' });
    await go('receipts'); await p.waitForSelector('.rc-card .thumb img');
    const ok = await p.evaluate(async () => { const i = document.querySelector('.rc-card .thumb img'); await i.decode(); return i.naturalWidth > 0; }); assert.ok(ok, '画像が表示されない');
  });
  await step('領収書: 同じ画像の重複を警告', async () => {
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#rc-camera')]);
    await fc.setFiles(receiptPng);
    await p.waitForSelector('.dlg', { hasText: '同じ領収書' }); await p.click('.dlg .btn:has-text("キャンセル")'); await p.waitForTimeout(200);
    assert.strictEqual(await p.evaluate(() => Store.rcs().length), 1);
  });
  await step('領収書: 海外レシート（EUR）のOCRと未処理→確認待ち', async () => {
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#rc-file')]);
    await fc.setFiles([receipt2]);
    await p.waitForSelector('#tx-form');
    await p.waitForFunction(() => /読み取り結果|読み取れた項目|できませんでした/.test(document.getElementById('ocr-state').textContent), null, { timeout: 120000 });
    console.log('     OCR fields:', { amount: await p.inputValue('#f-amount'), cur: await p.inputValue('#f-cur'), date: await p.inputValue('#f-date'), payee: await p.inputValue('#f-payee') });
    assert.strictEqual(await p.inputValue('#f-amount'), '22.5'); assert.strictEqual(await p.inputValue('#f-cur'), 'EUR'); assert.strictEqual(await p.inputValue('#f-date'), '2026-03-15');
    await p.click('.sheet-head .icon-btn'); await p.waitForTimeout(200);    // 登録せず閉じる → 確認待ちに残る
    assert.strictEqual(await p.evaluate(() => Receipts.status(Store.rcs().find(r => !r.txId))), 'review');
    await p.locator('.rc-card', { hasText: '確認待ち' }).locator('.rc-card-main').click(); await p.waitForSelector('#tx-form');
    assert.strictEqual(await p.inputValue('#f-amount'), '22.5');
    await p.fill('#f-rate', '160'); await p.click('#tx-save'); await toastGone();
  });
  await step('重複取引の警告', async () => {
    await go(); await p.click('#q-exp'); await p.fill('#f-amount', '3200'); await p.selectOption('#f-cur', 'JPY'); await p.fill('#f-payee', 'JR東日本'); await p.click('#tx-save');
    await p.waitForSelector('.dlg', { hasText: '重複' }); await p.click('.dlg .btn:has-text("キャンセル")'); await p.click('.sheet-head .icon-btn');
    assert.strictEqual(await txCount(), 6);
  });
  await step('検索・絞り込み・並べ替え', async () => {
    await go('tx'); await p.selectOption('#tx-range', 'all').catch(async () => { await p.click('details.filters > summary'); await p.selectOption('#tx-range', 'all'); });
    await p.fill('#tx-q', 'danube'); await p.waitForTimeout(100); assert.strictEqual(await p.locator('.tx-list.only-narrow .tx-row').count(), 1);
    await p.fill('#tx-q', ''); await p.click('#tx-kind button:has-text("収入")'); assert.strictEqual(await p.locator('.tx-list.only-narrow .tx-row').count(), 2);
    await p.click('#tx-kind button:has-text("すべて")'); await p.selectOption('#tx-cat', '宿泊費'); assert.strictEqual(await p.locator('.tx-list.only-narrow .tx-row').count(), 2);
    await p.selectOption('#tx-cat', ''); await p.selectOption('#tx-sort', 'amt-desc');
    assert.ok((await p.locator('.tx-list.only-narrow .tx-row').first().textContent()).includes('所属企業'));
    await p.fill('#tx-from', '2026-03-01'); await p.fill('#tx-to', '2026-03-31'); await p.dispatchEvent('#tx-to', 'change'); assert.strictEqual(await p.locator('.tx-list.only-narrow .tx-row').count(), 2);
    await p.click('#tx-clear');
  });
  await step('編集・削除・ごみ箱から復元', async () => {
    await go('tx'); await p.click('details.filters > summary'); await p.selectOption('#tx-range', 'all');
    await p.locator('.tx-list.only-narrow .tx-row', { hasText: 'JR東日本' }).click(); await p.fill('#f-amount', '3500'); await p.click('#tx-save'); await toastGone();
    assert.strictEqual(await p.evaluate(() => Store.txs().find(t => t.payee === 'JR東日本').jpy), 3500);
    await p.locator('.tx-list.only-narrow .tx-row', { hasText: 'JR東日本' }).click(); await p.click('#tx-delete'); await p.click('#dlg-ok'); await toastGone();
    assert.strictEqual(await txCount(), 5);
    await go('trash'); await p.locator('.tx-row', { hasText: 'JR東日本' }).locator('button:has-text("元に戻す")').click(); await toastGone();
    assert.strictEqual(await txCount(), 6);
  });
  await step('経費精算: まとめて申請→精算済み（精算額を記録）→収入に二重計上されない', async () => {
    await go('settle'); assert.strictEqual(await stat('未精算金額'), 19580);
    await p.click('#pick-all'); await p.click('#pick-file'); await p.fill('#bt-title', '3月遠征 精算'); await p.click('#bt-ok'); await toastGone();
    assert.strictEqual(await p.evaluate(() => Store.txs().find(t => t.payee === 'Hotel Danube').settle.status), 'filed');
    await p.locator('.batch button:has-text("精算済みにする")').click(); await p.fill('#sd-amt', '19000'); await p.click('#sd-ok'); await toastGone();
    const t = await p.evaluate(() => { const t = Store.txs().find(t => t.payee === 'Hotel Danube'); return { s: t.settle, self: Calc.selfOf(t) }; });
    assert.strictEqual(t.s.status, 'settled'); assert.strictEqual(t.s.amount, 19000); assert.strictEqual(t.self, 580);
    await go(); assert.strictEqual(await stat('未精算金額'), 0);
    assert.strictEqual(yenNum(await p.locator('#hero-year .hero-row b').nth(0).textContent()), 50000, '精算金が収入に入っている');
  });
  await step('遠征別集計', async () => {
    const r = await p.evaluate(() => { const tr = Store.all('trip')[0]; return Calc.tripSummary(tr, Store.txs()); });
    assert.strictEqual(r.total, 19580); assert.strictEqual(r.self, 580); assert.strictEqual(r.settled, 19000); assert.strictEqual(r.unsettled, 0);
    await go('trips'); await p.click('.link-card'); await p.waitForSelector('.sheet .stat', { hasText: '総費用' }); await p.click('.sheet-head .icon-btn');
  });
  await step('プロジェクト: 別管理区分は個人収支に含めない', async () => {
    await go('projects'); await p.click('#proj-add'); await p.fill('#pj-name', 'Winter Camp'); await p.selectOption('#pj-scope', 'TEAM TOHOKU PROJECT'); await p.click('#pj-save'); await toastGone();
    await p.click('.link-card'); await p.click('.sheet button:has-text("収入を追加")'); await p.fill('#f-amount', '80000'); await p.fill('#f-payee', '参加費'); await p.click('#tx-save'); await toastGone();
    await p.evaluate(() => Sheet.closeAll());
    await go(); assert.strictEqual(yenNum(await p.locator('#hero-year .hero-row b').nth(0).textContent()), 50000);
    assert.strictEqual(await p.evaluate(() => Calc.projectSummary(Store.all('proj')[0], Store.txs()).income), 80000);
  });
  await step('応援チケット: 登録→枚数自動計算→使用→残数', async () => {
    await go('tickets'); await p.click('#sup-add'); await p.fill('#sp-name', '支援 太郎'); await p.fill('#sp-amount', '30000'); assert.strictEqual(await p.inputValue('#sp-tickets'), '3'); await p.click('#sp-save'); await toastGone();
    await p.locator('.tx-row', { hasText: '支援 太郎' }).click(); await p.click('#us-save'); await toastGone();
    const s = await p.evaluate(() => Calc.ticketState(Store.all('sup')[0], Store.all('use'), today())); assert.deepStrictEqual([s.issued, s.used, s.left], [3, 1, 2]);
    await p.evaluate(() => Sheet.closeAll());
    assert.strictEqual(await p.evaluate(() => Store.txs().filter(t => t.cat === '応援金').length), 0, '自動で収入計上されている');
    await p.click('#sup-csv'); await p.waitForTimeout(300); assert.ok(fs.readFileSync(path.join(OUT, '応援チケット_' + new Date().toISOString().slice(0, 4) + fs.readdirSync(OUT).find(f => f.startsWith('応援チケット_')).slice(11)), 'utf8').includes('支援 太郎'));
  });
  await step('確定申告: 要確認を一括設定→集計→Excel出力', async () => {
    await go('tax'); await p.click('#tax-all'); await p.click('#tax-target'); await toastGone();
    const r = await p.evaluate(() => Calc.taxReport(Store.txs(), Store.st.misc, 2026));
    assert.strictEqual(r.review.length, 0); assert.strictEqual(r.miscIncome, 50000); assert.strictEqual(r.salary, 300000);
    assert.strictEqual(r.miscExpense, 3500 + 12800 + 580 + 3600);
    await p.click('#tax-xlsx'); await p.waitForTimeout(500);
    const wb = XLSX.read(fs.readFileSync(path.join(OUT, '確定申告用_2026.xlsx'))); assert.ok(wb.SheetNames.includes('経費(申告対象)') && wb.SheetNames.includes('領収書一覧'));
    assert.strictEqual(XLSX.utils.sheet_to_json(wb.Sheets['経費(申告対象)']).length, 4);
  });
  await step('Excel・CSVエクスポート', async () => {
    await go('export'); await p.click('#ex-year'); await p.waitForTimeout(500);
    const wb = XLSX.read(fs.readFileSync(path.join(OUT, '収支まとめ_2026.xlsx')));
    for (const s of ['サマリー', '支出', '収入', '月別', 'カテゴリー別支出', '遠征別', 'プロジェクト別']) assert.ok(wb.SheetNames.includes(s), s);
    assert.strictEqual(XLSX.utils.sheet_to_json(wb.Sheets['支出']).length, 4);
    assert.strictEqual(XLSX.utils.sheet_to_json(wb.Sheets['サマリー'])[0]['金額(円)'], 50000);
    await p.click('#ex-csv'); await p.waitForTimeout(300);
    const csv = fs.readFileSync(path.join(OUT, '取引_2026.csv'), 'utf8'); assert.ok(csv.charCodeAt(0) === 0xFEFF && csv.includes('Hotel Danube') && csv.split('\r\n').length === 8);
    await go('settle'); await p.click('#settle-target button:has-text("会社への立替")');
  });
  let backupFile;
  await step('バックアップ（JSON）・領収書ZIP', async () => {
    await go('export'); await p.click('#bk-json'); await p.waitForTimeout(400);
    backupFile = path.join(OUT, fs.readdirSync(OUT).find(f => f.startsWith('経費アプリ_バックアップ_'))); fs.copyFileSync(backupFile, path.join(OUT, 'backup_copy.json')); backupFile = path.join(OUT, 'backup_copy.json');
    const j = JSON.parse(fs.readFileSync(backupFile, 'utf8')); assert.strictEqual(j.app, 'keihi'); assert.strictEqual(j.tx.length, 7); assert.strictEqual(j.rc.length, 2);
    await p.click('#bk-zip'); await p.waitForTimeout(1500);
    const z = fs.readdirSync(OUT).find(f => f.startsWith('領収書_2026')); assert.ok(z && fs.statSync(path.join(OUT, z)).size > 5000, 'ZIPがない');
  });
  await step('インポート: Excel→列対応→プレビュー（エラー行・重複）→取込→取り消し', async () => {
    const rows = [['2026年 経費一覧'], [], ['日付', '支払先', '内容', '科目', '金額', '負担区分', '遠征', '備考'],
      [new Date(2026, 0, 15), 'ANA', '羽田-伊丹', '航空券', 24800, '自己負担', '', ''], ['2026/2/3', 'アパホテル', '合宿宿泊', '宿泊費', '¥9,800', '会社立替', '冬季合宿', 'メモあり'],
      ['2026-11-28', 'ホテルサンプル東京', '', '宿泊費', 12800, '', '', '重複のはず'], ['日付なし', '謎', '', '', 500, '', '', ''], ['2026/4/1', '金額なし', '', '', '', '', '', ''], ['2026/5/5', 'キャンプ用品店', '', '新カテゴリー', 4400, '', '', '']];
    const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true }), wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '経費'); const f = path.join(OUT, 'import_test.xlsx'); fs.writeFileSync(f, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    await go('import'); const before = await txCount();
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#imp-pick')]); await fc.setFiles(f);
    await p.waitForSelector('#imp-preview .stat');
    assert.strictEqual(await p.inputValue('#imp-header'), '3'); assert.strictEqual(await p.inputValue('#imp-map-cat'), '3'); assert.strictEqual(await p.inputValue('#imp-map-trip'), '6');
    const n = async l => parseInt(await p.locator('#imp-preview .stat', { hasText: l }).locator('.stat-v').textContent());
    assert.deepStrictEqual([await n('取り込む行'), await n('重複の可能性'), await n('エラー行')], [3, 1, 2]);
    await p.click('#imp-run'); await p.click('#dlg-ok'); await toastGone();
    assert.strictEqual(await txCount(), before + 3);
    const t = await p.evaluate(() => { const t = Store.txs().find(t => t.payee === 'アパホテル'); return { t, trip: Store.st.misc.get(t.tripId).name, cats: Store.st.settings.expCats.map(c => c.name) }; });
    assert.strictEqual(t.t.date, '2026-02-03'); assert.strictEqual(t.t.jpy, 9800); assert.strictEqual(t.t.burden, 'adv_company'); assert.strictEqual(t.trip, '冬季合宿'); assert.ok(t.cats.includes('新カテゴリー'));
    assert.strictEqual(await p.evaluate(() => Store.txs().find(t => t.payee === 'ANA').date), '2026-01-15');
    await p.locator('button:has-text("取り消す")').first().click(); await p.click('#dlg-ok'); await toastGone();
    assert.strictEqual(await txCount(), before); assert.strictEqual(await p.evaluate(() => Store.all('trip').length), 1);
  });
  await step('インポート: CSV（Shift-JIS・収入/支出の別列）', async () => {
    const sj = Buffer.from([0x93, 0xfa, 0x95, 0x74, 0x2c, 0x93, 0x45, 0x97, 0x76, 0x2c, 0x8e, 0xfb, 0x93, 0xfc, 0x2c, 0x8e, 0x78, 0x8f, 0x6f, 0x0d, 0x0a]); // 日付,摘要,収入,支出
    const f = path.join(OUT, 'import_sjis.csv'); fs.writeFileSync(f, Buffer.concat([sj, Buffer.from('2026/6/1,lesson fee,15000,\r\n2026/6/2,taxi,,2300\r\n')]));
    await go('import'); const before = await txCount();
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#imp-pick')]); await fc.setFiles(f);
    await p.waitForSelector('#imp-preview .stat'); await p.click('#imp-run'); await p.click('#dlg-ok'); await toastGone();
    const r = await p.evaluate(() => Store.txs().filter(t => t.importId).map(t => [t.kind, t.jpy, t.desc]).sort());
    assert.deepStrictEqual(r, [['exp', 2300, 'taxi'], ['inc', 15000, 'lesson fee']]); assert.strictEqual(await txCount(), before + 2);
  });
  await step('同期: 別画面（別端末相当）に変更が反映される', async () => {
    const p2 = await ctx.newPage(); await p2.goto(BASE + '?user=' + U + '#tx'); await p2.waitForSelector('#app:not([hidden])');
    const n = await p2.evaluate(() => Store.txs().length); assert.strictEqual(n, await txCount());
    await go(); await p.click('#q-exp'); await p.fill('#f-amount', '777'); await p.selectOption('#f-cur', 'JPY'); await p.fill('#f-payee', '同期テスト'); await p.click('#tx-save');
    await p2.waitForFunction(n => Store.txs().length === n + 1, n, { timeout: 5000 }); await p2.close();
  });
  await step('オフライン: 一時保存→再読み込み後も保持→回復後に自動送信（重複なし）', async () => {
    await go(); await p.evaluate(() => { window.__offline = true; });
    await p.click('#q-exp'); await p.fill('#f-amount', '888'); await p.selectOption('#f-cur', 'JPY'); await p.fill('#f-payee', 'オフライン登録'); await p.click('#tx-save'); await p.waitForTimeout(400);
    assert.ok(await p.evaluate(() => Store.pendingCount()) >= 1); assert.ok(/オフライン|送信中/.test(await p.textContent('#sync')));
    assert.ok(!(await p.evaluate(() => JSON.stringify(window.__mock.data()).includes('オフライン登録'))), 'オフラインなのに保存された');
    assert.ok(await p.evaluate(() => !!Store.txs().find(t => t.payee === 'オフライン登録')));
    await p.reload(); await p.waitForSelector('#app:not([hidden])');
    assert.ok(await p.evaluate(() => !!Store.txs().find(t => t.payee === 'オフライン登録')), '再読み込みで消えた');
    await p.waitForFunction(() => Store.pendingCount() === 0, null, { timeout: 8000 });
    assert.strictEqual(await p.evaluate(() => Object.values(window.__mock.data()).filter(d => d.payee === 'オフライン登録').length), 1);
  });
  await step('再読み込み（アップデート相当）後もデータ保持', async () => {
    const n = await txCount(); await p.reload(); await p.waitForSelector('#app:not([hidden])'); await p.waitForTimeout(300); assert.strictEqual(await txCount(), n);
  });
  await step('第三者: 別ユーザーにはデータが見えない（模擬）', async () => {
    await go('home', 'u_other_' + Date.now()); assert.strictEqual(await txCount(), 0); assert.strictEqual(await p.evaluate(() => Store.rcs().length), 0);
  });
  await step('復元: バックアップを新しい環境へ復元', async () => {
    const u2 = 'u_restore_' + Date.now(); await go('export', u2);
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#bk-restore')]); await fc.setFiles(backupFile);
    await p.click('#dlg-ok'); await toastGone(); assert.strictEqual(await txCount(), 7); assert.strictEqual(await p.evaluate(() => Store.all('trip').length), 1);
    const [fc2] = await Promise.all([p.waitForEvent('filechooser'), p.click('#bk-restore')]); await fc2.setFiles(backupFile); await p.waitForTimeout(400);
    assert.strictEqual(await p.locator('.dlg').count(), 0, '2回目は変更なしのはず'); assert.strictEqual(await txCount(), 7);
  });
  await step('画像ストレージ非対応環境: 縮小してDB保存にフォールバック', async () => {
    const u3 = 'u_noassets_' + Date.now(); await p.goto(BASE + '?user=' + u3 + '&noassets=1#receipts'); await p.waitForSelector('#app:not([hidden])');
    const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('#rc-camera')]); await fc.setFiles(receiptPng);
    await p.waitForSelector('#tx-form'); await p.waitForSelector('.rc-item .thumb img', { timeout: 10000 });
    assert.ok(await p.evaluate(() => Store.rcs()[0].inline === true)); await p.evaluate(() => Sheet.closeAll());
  });
  await step('AI補助・設定・分析画面の表示', async () => {
    await go('assist'); assert.ok((await p.inputValue('.copy-ta >> nth=0')).length > 10);
    await go('analysis'); await p.waitForSelector('.mchart'); await p.waitForSelector('.bar-row');
    await go('config'); await p.waitForSelector('.list-ed', { state: 'attached' });
  });
  await p.setViewportSize({ width: 390, height: 844 });
  await go(); await p.screenshot({ path: path.join(OUT, 'iphone_home.png') });
  await go('tx'); await p.screenshot({ path: path.join(OUT, 'iphone_tx.png') });
  await p.click('#tab-add'); await p.waitForTimeout(300); await p.screenshot({ path: path.join(OUT, 'iphone_add.png') }); await p.evaluate(() => Sheet.closeAll());
  await go(); await p.click('#q-exp'); await p.waitForTimeout(300); await p.screenshot({ path: path.join(OUT, 'iphone_form.png') }); await p.evaluate(() => Sheet.closeAll());
  await go('analysis'); await p.screenshot({ path: path.join(OUT, 'iphone_analysis.png'), fullPage: true });
  // Mac相当
  const d = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  d.on('pageerror', e => errs.push('PAGEERROR(desktop) ' + e.message));
  await d.addInitScript(([k, v]) => localStorage.setItem(k, v), await p.evaluate(u => ['mockdb_' + u, localStorage.getItem('mockdb_' + u)], U));
  await step('Mac向けレイアウト: サイドバーと表形式', async () => {
    await d.goto(BASE + '?user=' + U + '#tx'); await d.waitForSelector('#app:not([hidden])'); await d.click('details.filters > summary'); await d.selectOption('#tx-range', 'all');
    assert.ok(await d.isVisible('#side')); assert.ok(!(await d.isVisible('#tabbar'))); assert.ok(await d.isVisible('table.table')); assert.ok((await d.locator('table.table tbody tr').count()) >= 8);
    assert.ok(!(await d.evaluate(() => document.documentElement.scrollWidth > innerWidth)), '横スクロール発生');
    await d.screenshot({ path: path.join(OUT, 'mac_tx.png') });
    await d.goto(BASE + '?user=' + U + '#home'); await d.waitForTimeout(300); await d.screenshot({ path: path.join(OUT, 'mac_home.png') });
    await d.goto(BASE + '?user=' + U + '#analysis'); await d.waitForTimeout(300); await d.screenshot({ path: path.join(OUT, 'mac_analysis.png'), fullPage: true });
  });
  await step('iPhone幅で横スクロールが発生しない（全画面）', async () => {
    for (const v of ['home', 'tx', 'receipts', 'settle', 'trips', 'projects', 'tickets', 'analysis', 'tax', 'import', 'export', 'assist', 'config', 'trash', 'more']) {
      await go(v); const o = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth); assert.ok(o <= 0, v + ' が ' + o + 'px はみ出し');
    }
  });
  await step('コンソールエラーなし', async () => { assert.deepStrictEqual(errs, []); });
  await b.close();
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + results.length + ' steps, ' + fail.length + ' failed');
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));
  process.exit(fail.length ? 1 : 0);
})();
