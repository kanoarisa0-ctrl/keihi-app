/* 予納金・遠征費の精算の E2E（2026-12-21、K-40）。実ブラウザで、アプリのコードは模擬なし。データはすべて合成（団体名・金額は架空）。
   本人の流れ: 遠征前に予納金の請求 → 支払う → 遠征後に予納金を考慮した最終の請求書 → 追加請求額を支払う（返金になる場合もある）
   B1. 予納金の請求書: 利用日＝遠征期間の初日・遠征は大会名から・「未払い」で登録（支払期限・発行日・内訳は別に記録）。ホームの集計に含めず、やることに表示
   B2. 振込明細: 未払いの予納金を支払済みにする（新しい支出は作らない。支払日＝振込日、書類を紐付け）
   B3. 遠征後の請求書: 遠征費総額で登録しようとしたら警告して追加請求額に直す（予納金を二重に計上しない）。追加請求が複数回
   B4. 遠征の画面: 遠征費総額・支払済み・未払い・返金予定・返金済み・支払期限・書類。「支払済みにする」・最終精算の完了
   B5. 予納金が余った: 精算書で返金予定を予納金の支出に記録 → 返金の書類で返金済み（支出は作らない）
   B6. 同じ回に読み取った請求書と振込明細: 請求書を登録して支払済みに（支出は1件だけ）。保存済みの回答をもう一度取り込んでも二重登録しない
   B7. 入力画面: 未払いの支出の支払状況・支払期限・支払日・経費計上日（確定申告の年）・内訳ごとに分ける
   B9. 内訳ごとに分けた請求（1回の支払い）をカード明細の1件の決済と合計で自動照合（支払済みに・金額は変えない・新しい支出を作らない）
   B8. 既存のデータ（支払状況・請求の項目が無い支出）は今までどおり（支払済み・遠征の画面に精算の欄を出さない）
   実行: node test/billing-e2e.js（ポート BILLING_E2E_PORT、既定 8910。BILLING_BROWSER=webkit で Safari と同じエンジン） */
const pw = require('playwright');
const WEBKIT = process.env.BILLING_BROWSER === 'webkit';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.BILLING_E2E_PORT || 8910, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
const PAYEE = 'テスト競技協会';
const doc = (label, o) => Object.assign({ label, is_receipt: true, date: null, date_certain: false, time: null, total: null, currency: 'JPY', tax: null, tax_rate: null, payee: PAYEE, payment_method: 'unknown', category: null, description: null, receipt_number: null, invoice_reg_no: null, notes: null,
  doc_type: 'invoice', billing_stage: 'none', payment_status: 'unknown', issue_date: '', due_date: '', period_start: '', period_end: '', event_name: '', event_no: '', amounts: [], breakdown: [] }, o || {});
const ans = (batch, receipts) => '```json\n' + JSON.stringify({ batch, receipts }) + '\n```';
const DEPOSIT = l => doc(l, { billing_stage: 'deposit', payment_status: 'unpaid', total: 150000, issue_date: '2026-10-01', due_date: '2026-10-20', period_start: '2026-11-10', period_end: '2026-11-18', event_name: 'テスト国際大会', event_no: 'No.12',
  amounts: [{ kind: 'deposit', amount: 150000 }], breakdown: [{ item: '航空券', amount: 100000 }, { item: '宿泊費', amount: 50000 }] });

async function main() {
  const dir = path.join(OUT, 'profile-billing' + (WEBKIT ? '-webkit' : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await (WEBKIT ? pw.webkit : pw.chromium).launchPersistentContext(dir, Object.assign({ viewport: { width: 390, height: 844 } }, WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }));
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => { window.open = () => null; navigator.canShare = () => true; navigator.share = async () => {}; });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => { if (WEBKIT && /^Cannot load blob:.*access control checks/.test(e.stack || '')) return; errors.push('PAGEERROR: ' + e.message); });
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  const shot = async n => { await page.waitForTimeout(400); return page.screenshot({ path: path.join(OUT, 'billing' + (WEBKIT ? '-wk' : '') + '-' + n + '.png'), fullPage: false }); };
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  const makeBatch = (batchId, n) => page.evaluate(async ({ batchId, n }) => {
    AI.setCfg({ mode: 'chatgpt', consentChatgpt: nowIso() });
    const ids = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('canvas'); c.width = 60; c.height = 80;
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg'));
      const id = batchId + '-rc' + (i + 1), ref = await Store.saveImage(id, blob);
      Store.put('rc', Object.assign({ id, status: 'new', name: 'x.jpg', size: blob.size, txId: null, created: nowIso() }, ref));
      ids.push(id);
    }
    const list = JSON.parse(localStorage.getItem('kh_ai_batches') || '[]');
    const created = new Date(Date.now() - 60000).toISOString();
    list.push({ id: batchId, created, sent: created, items: ids.map((id, i) => ({ label: 'R' + (i + 1), rcId: id })), imported: false });
    localStorage.setItem('kh_ai_batches', JSON.stringify(list));
    return ids;
  }, { batchId, n });
  const imp = t => page.evaluate(t => AI.importChatgpt(t), t);
  const review = async ids => { await page.evaluate(ids => AI.openReview(ids), ids); await page.waitForSelector('#ai-review .ai-row'); };
  const register = async (ids, cond) => { await page.click('#ai-register'); await page.waitForFunction(ids => ids.every(id => !!Store.st.rc.get(id).txId), ids, { timeout: 10000 }); await page.evaluate(() => Sheet.closeAll()); };
  const txOf = id => page.evaluate(i => Store.st.tx.get(Store.st.rc.get(i).txId), id);
  const nTx = () => page.evaluate(() => Store.txs().length);
  // 遠征（大会名・期間）を登録しておく。既存の支出（旧データ：支払状況・請求の項目なし）も1件
  await page.evaluate(() => {
    Store.put('misc', { id: 'trip_b', _t: 'trip', name: 'テスト国際大会', kind: '大会', start: '2026-11-10', end: '2026-11-18' });
    Store.put('misc', { id: 'trip_c', _t: 'trip', name: '別のテスト合宿', kind: '合宿', start: '2026-12-01', end: '2026-12-05' });
    Store.put('tx', { id: 'old_tx', kind: 'exp', date: '2026-11-12', payee: '空港の売店', amount: 1200, cur: 'JPY', rate: 1, jpy: 1200, cat: '食費', burden: 'self', tax: 'review', tripId: 'trip_b', receiptIds: [] });
  });
  let depRc, depId;

  await step('B1. 予納金の請求書: 利用日＝遠征期間の初日・遠征は大会名から・未払いで登録（ホームの集計に含めず、やることに表示）', async () => {
    const B = 'K261221-BL01';
    [depRc] = await makeBatch(B, 1);
    const r = await imp(ans(B, [DEPOSIT('R1')]));
    assert.ok(r.ok && !r.failed.length, JSON.stringify(r));
    await review([depRc]);
    assert.strictEqual(await page.inputValue('#air-date-0'), '2026-11-10');
    const t = await page.textContent('#ai-review');
    for (const s of ['遠征: テスト国際大会', '「未払い」として登録します（支払期限 2026/10/20）', '遠征期間の初日']) assert.ok(t.includes(s), s + ' が表示されていない: ' + t.slice(0, 600));
    await shot('1-deposit');
    await register([depRc]);
    const tx = await txOf(depRc); depId = tx.id;
    assert.deepStrictEqual([tx.date, tx.amount, tx.payStatus, tx.dueDate, tx.tripId, tx.method, tx.bill.stage, tx.bill.issue, tx.bill.from, tx.bill.to, tx.bill.breakdown.length], ['2026-11-10', 150000, 'unpaid', '2026-10-20', 'trip_b', '', 'deposit', '2026-10-01', '2026-11-10', '2026-11-18', 2]);
    const s = await page.evaluate(() => Calc.summary(Store.txs(), Store.st.misc, Store.st.settings.expCats, '2026-11'));
    assert.deepStrictEqual([s.paid, s.unpaidExp, s.nUnpaidExp], [1200, 150000, 1], '実際の支出の集計に未払いを含めた');
    await page.goto(BASE + '#home'); await ready();
    await page.waitForSelector('#todo-billunpaid');
    assert.ok(/未払いの請求/.test(await page.textContent('#todo-billunpaid')));
    await page.click('#todo-billunpaid .home-todo-main');
    await page.waitForSelector('.tx-row[data-id="' + depId + '"]');
    assert.ok(/未払い/.test(await page.textContent('.tx-row[data-id="' + depId + '"]')));
    await page.waitForFunction(() => document.querySelectorAll('#view .tx-row').length === 1, null, { timeout: 5000 }).catch(() => {});
    assert.strictEqual(await page.$$eval('#view .tx-row', a => a.length), 1, '絞り込みに未払い以外が入っている');
  });

  await step('B2. 振込明細: 未払いの予納金を支払済みにする（新しい支出は作らない）', async () => {
    const B = 'K261221-BL02';
    const [rc] = await makeBatch(B, 1);
    await imp(ans(B, [doc('R1', { doc_type: 'bank_transfer', payment_status: 'paid', total: 150000, date: '2026-10-18', date_certain: true, payee: 'テスト競技協会 御中' })]));
    const n0 = await nTx();
    await review([rc]);
    assert.strictEqual(await page.getAttribute('#air-act-0', 'data-mode'), 'pay');
    assert.ok(/未払いの請求「.*」を「支払済み」にします/.test(await page.textContent('#air-act-0')));
    await shot('2-transfer');
    await register([rc]);
    const tx = await page.evaluate(id => Store.st.tx.get(id), depId);
    assert.deepStrictEqual([tx.payStatus, tx.paidDate, tx.paidVia, tx.amount, tx.receiptIds.includes(rc)], ['paid', '2026-10-18', 'transfer', 150000, true]);
    assert.strictEqual(await nTx(), n0, '振込明細から新しい支出を作った');
    assert.strictEqual((await txOf(rc)).id, depId);
  });

  let finId;
  await step('B3. 遠征後の請求書: 遠征費総額で登録しようとしたら追加請求額に直す（予納金を二重に計上しない）。追加請求が複数回', async () => {
    const B = 'K261221-BL03';
    const ids = await makeBatch(B, 2);
    // AI が誤って遠征費総額を total に入れた場合
    await imp(ans(B, [doc('R1', { doc_type: 'expense_report', billing_stage: 'final', payment_status: 'unpaid', total: 313780, issue_date: '2026-12-01', due_date: '2026-12-25', period_start: '2026-11-10', period_end: '2026-11-18', event_name: 'テスト国際大会',
      amounts: [{ kind: 'total_cost', amount: 313780 }, { kind: 'deposit', amount: 150000 }, { kind: 'additional', amount: 163780 }], breakdown: [{ item: '航空券', amount: 210000 }, { item: '宿泊費', amount: 103780 }] }),
      doc('R2', { billing_stage: 'none', payment_status: 'unpaid', total: 12000, issue_date: '2026-12-10', due_date: '2026-12-31', event_name: 'テスト国際大会', description: '追加の現地交通費' })]));
    await review(ids);
    assert.ok(/遠征費総額（313780円）で登録しようとしています/.test(await page.textContent('#air-act-0')), '総額の警告が無い');
    await page.click('#air-fix-final-0');
    assert.strictEqual(await page.inputValue('#air-amt-0'), '163780');
    await register(ids);
    const fin = await txOf(ids[0]), ex = await txOf(ids[1]); finId = fin.id;
    assert.deepStrictEqual([fin.amount, fin.payStatus, fin.bill.stage, fin.tripId, fin.date], [163780, 'unpaid', 'final', 'trip_b', '2026-11-10']);
    assert.deepStrictEqual([ex.amount, ex.payStatus, ex.tripId, ex.dueDate], [12000, 'unpaid', 'trip_b', '2026-12-31'], '2回目の追加請求');
  });

  await step('B4. 遠征の画面: 遠征費総額・支払済み・未払い・支払期限・書類。支払済みにする・最終精算の完了', async () => {
    await page.goto(BASE + '#trips'); await ready();
    await page.click('.link-card[data-id="trip_b"]');
    await page.waitForSelector('#trip-bill');
    const t = await page.textContent('#trip-bill');
    const stat = async l => page.evaluate(l => { const e = [...document.querySelectorAll('#trip-bill .stat')].find(x => x.querySelector('.stat-l').textContent === l); return e && e.querySelector('.stat-v').textContent; }, l);
    assert.strictEqual(await stat('遠征費総額'), '¥326,980'); // 予納金 150,000 ＋ 追加 163,780 ＋ 12,000 ＋ 既存の支出 1,200
    assert.strictEqual(await stat('支払済み'), '¥151,200');
    assert.strictEqual(await stat('未払い'), '¥175,780');
    assert.ok(/支払期限/.test(t) && /遠征後の請求書の遠征費総額 ¥313,780/.test(t), '支払期限・書類の総額が無い: ' + t);
    assert.ok(/12,000 違います/.test(t), '登録した支払いと書類の総額の違いを知らせていない');
    assert.strictEqual(await page.$$eval('#trip-bill-docs .rc-open', a => a.length), 4, '関連書類の数');
    await shot('4-trip');
    // 最終精算の追加請求を支払済みにする（支払日・方法）
    await page.click('#trip-bill [data-pay="' + finId + '"]');
    await page.waitForSelector('#paid-save');
    await page.fill('#paid-date', '2026-12-20');
    await page.click('#paid-save');
    await page.waitForFunction(id => Store.st.tx.get(id).payStatus === 'paid', finId);
    assert.strictEqual(await page.evaluate(id => Store.st.tx.get(id).paidDate, finId), '2026-12-20');
    await page.waitForFunction(() => !document.querySelector('#paid-save'), null, { timeout: 5000 });
    // 未払いが残っている状態で完了にする → 確認（再描画の前に押してもその時点のデータで数える）
    await page.click('#trip-bill-done');
    await page.waitForSelector('.dlg-wrap #dlg-ok');
    const dlg = await page.evaluate(() => { const a = document.querySelectorAll('.dlg-wrap'); return a[a.length - 1].textContent; });
    assert.ok(/未払いが 1件あります/.test(dlg), dlg);
    await page.click('.dlg-wrap:last-child #dlg-ok');
    await page.waitForFunction(() => !!Store.st.misc.get('trip_b').billDone);
    await page.waitForFunction(() => /最終精算: 完了/.test(document.querySelector('#trip-bill-status').textContent), null, { timeout: 5000 });
    await page.click('#trip-bill-done');
    await page.waitForFunction(() => !Store.st.misc.get('trip_b').billDone);
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('B5. 予納金が余った: 精算書で返金予定 → 返金の書類で返金済み（支出は作らない）', async () => {
    const B = 'K261221-BL05';
    const ids = await makeBatch(B, 3);
    await page.evaluate(() => Store.put('tx', { id: 'dep_c', kind: 'exp', date: '2026-12-01', payee: 'テスト競技協会', amount: 80000, cur: 'JPY', rate: 1, jpy: 80000, cat: '遠征費', burden: 'self', tax: 'review', tripId: 'trip_c', receiptIds: [], payStatus: 'paid', paidDate: '2026-11-20', bill: { stage: 'deposit', event: '別のテスト合宿' } }));
    const n0 = await nTx();
    await imp(ans(B, [doc('R1', { doc_type: 'expense_report', billing_stage: 'final', payment_status: 'unknown', total: null, period_start: '2026-12-01', period_end: '2026-12-05', event_name: '別のテスト合宿', amounts: [{ kind: 'total_cost', amount: 65000 }, { kind: 'deposit', amount: 80000 }, { kind: 'refund', amount: 15000 }] })]));
    await review([ids[0]]);
    assert.strictEqual(await page.getAttribute('#air-act-0', 'data-mode'), 'refundDue');
    await register([ids[0]]);
    let t = await page.evaluate(() => Store.st.tx.get('dep_c'));
    assert.deepStrictEqual([t.bill.refundDue, t.bill.final.amounts.total_cost, t.amount, t.receiptIds.includes(ids[0])], [15000, 65000, 80000, true]);
    let s = await page.evaluate(() => Billing.tripStatus(Store.st.misc.get('trip_c'), Store.txs()));
    assert.deepStrictEqual([s.total, s.refundDue, s.refunded, s.docDiff, s.ready], [80000, 15000, 0, 0, false]);
    // 返金の書類（銀行の入金）
    await imp(ans(B, [doc('R2', { doc_type: 'refund', payment_status: 'paid', total: 15000, date: '2026-12-28', date_certain: true, event_name: '別のテスト合宿', amounts: [{ kind: 'refund', amount: 15000 }] })]));
    await review([ids[1]]);
    assert.strictEqual(await page.getAttribute('#air-act-0', 'data-mode'), 'refund');
    assert.ok(!(await page.$eval('#ai-review .ai-check', e => e.disabled)), '返金を反映できない');
    await register([ids[1]]);
    t = await page.evaluate(() => Store.st.tx.get('dep_c'));
    assert.deepStrictEqual([t.refundJpy, await page.evaluate(() => Calc.eff(Store.st.tx.get('dep_c'))), t.amount], [15000, 65000, 80000]);
    s = await page.evaluate(() => Billing.tripStatus(Store.st.misc.get('trip_c'), Store.txs()));
    assert.deepStrictEqual([s.total, s.refundDue, s.refunded, s.ready], [65000, 0, 15000, true]);
    assert.strictEqual(await nTx(), n0, '返金の書類・精算書から支出を作った');
    // 返金の元が見つからない書類は反映しない（チェックできない）
    await imp(ans(B, [doc('R3', { doc_type: 'refund', payment_status: 'paid', total: 999999, date: '2026-12-29', date_certain: true, payee: '無関係の会社' })]));
    await review([ids[2]]);
    assert.ok(await page.$eval('#ai-review .ai-check', e => e.disabled), '返金の元が無いのに反映できる');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('B6. 同じ回の請求書と振込明細: 請求書を登録して支払済みに（支出は1件）。同じ回答をもう一度取り込んでも二重登録しない', async () => {
    const B = 'K261221-BL06';
    const ids = await makeBatch(B, 2);
    const a = ans(B, [doc('R1', { billing_stage: 'deposit', payment_status: 'unpaid', total: 50000, due_date: '2026-12-20', period_start: '2027-02-01', period_end: '2027-02-05', event_name: '春のテスト大会', payee: '春のテスト実行委員会' }),
      doc('R2', { doc_type: 'bank_transfer', payment_status: 'paid', total: 50000, date: '2026-12-15', date_certain: true, payee: '春のテスト実行委員会' })]);
    await imp(a);
    const n0 = await nTx();
    await review(ids);
    assert.ok(/この回の請求書/.test(await page.textContent('#air-act-1')));
    await register(ids);
    assert.strictEqual(await nTx(), n0 + 1, '支出は1件だけ');
    const t = await txOf(ids[0]);
    assert.deepStrictEqual([t.amount, t.payStatus, t.paidDate, t.date, (await txOf(ids[1])).id], [50000, 'paid', '2026-12-15', '2027-02-01', t.id]);
    const r = await imp(a);
    assert.ok(!r.ok && /二重登録を防ぐ/.test(r.error), '保存済みの回答をもう一度取り込めた: ' + JSON.stringify(r));
    assert.strictEqual(await nTx(), n0 + 1);
  });

  await step('B7. 入力画面: 支払状況・支払期限・支払日・経費計上日（確定申告の年）・内訳ごとに分ける', async () => {
    // 予納金（未払い）を新しく入れ直したもの
    await page.evaluate(() => Store.put('tx', { id: 'dep_d', kind: 'exp', date: '2026-12-20', payee: 'テスト競技協会', amount: 90000, cur: 'JPY', rate: 1, jpy: 90000, cat: '遠征費', burden: 'self', tax: 'target', taxRatio: 100, receiptIds: [], payStatus: 'unpaid', dueDate: '2026-12-26',
      bill: { stage: 'deposit', event: '冬のテスト大会', breakdown: [{ item: '航空券', amount: 60000 }, { item: '宿泊費', amount: 25000 }] } }));
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('dep_d')));
    await page.waitForSelector('#f-bill');
    assert.ok(await page.isVisible('#f-bill'), '未払いの支出なのに支払状況が見えない');
    assert.ok(/航空券/.test(await page.textContent('#f-bill-breakdown')));
    await page.click('#tx-form details.more > summary');
    await page.fill('#f-book', '2027-01-15');
    await page.click('#f-paystat-exp button[data-v="paid"]');
    await page.click('#tx-save');
    await page.waitForFunction(() => Store.st.tx.get('dep_d').payStatus === 'paid');
    const t = await page.evaluate(() => Store.st.tx.get('dep_d'));
    assert.deepStrictEqual([t.bookDate, t.dueDate, !!t.paidDate, t.paidVia], ['2027-01-15', '2026-12-26', true, 'manual']);
    const y = await page.evaluate(() => [Calc.taxReport(Store.txs(), Store.st.misc, 2026).targets.some(x => x.id === 'dep_d'), Calc.taxReport(Store.txs(), Store.st.misc, 2027).targets.some(x => x.id === 'dep_d')]);
    assert.deepStrictEqual(y, [false, true], '確定申告の年が経費計上日になっていない');
    // 内訳ごとに分ける（合計は変えない）
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('dep_d')));
    await page.click('#f-bill-split');
    await page.waitForSelector('.dlg-wrap #dlg-ok');
    await page.click('.dlg-wrap #dlg-ok');
    await page.waitForFunction(() => Store.txs().filter(x => x.bill && x.bill.group === 'dep_d').length === 2);
    const parts = await page.evaluate(() => Store.txs().filter(x => x.bill && x.bill.group === 'dep_d').map(x => [x.desc, x.amount]).sort());
    assert.deepStrictEqual(parts, [['宿泊費', 25000], ['航空券', 65000]], '内訳の残り（5,000円）は最初の内訳に含める');
  });

  await step('B9. 内訳ごとに分けた請求をカード明細の1件の決済と自動で照合（合計で比べる・支払済みに・金額は変えない）', async () => {
    // B7 で分けた dep_d（航空券 65,000＋宿泊費 25,000＝90,000）を、未払いに戻してカードで払ったことにする
    await page.evaluate(() => Store.txs().filter(x => x.bill && x.bill.group === 'dep_d').forEach(x => Store.put('tx', Object.assign({}, x, { payStatus: 'unpaid', paidDate: null, paidVia: undefined }))));
    const n0 = await nTx();
    await page.goto(BASE + '#home'); await ready();
    await page.click('#q-card'); await page.waitForSelector('#ci-json');
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }));
    await page.fill('#ci-ai-answer', JSON.stringify({ batch: 'S261221-BL', kind: 'card_statement', card_last4: '1111', lines: [{ date: '2026-12-22', payee: 'テスト競技協会', amount_jpy: 90000, refund: false }] }));
    await page.click('#ci-ai-import');
    await page.waitForSelector('#cm-dock-n');
    const dbg = await page.evaluate(() => JSON.stringify(CardUI.imp.results.map(r => ({ st: r.status, pick: r.pick, best: r.best, multi: r.multi, cands: r.cands.map(c => [c.id, c.score]) })).concat(Store.txs().filter(x => x.bill && x.bill.group).map(x => [x.id, x.amount, x.payStatus, x.dueDate, x.date, !!x.cardMatched, x.bill.issue]))));
    assert.match(await page.textContent('.cm-line .cm-match'), /確実/, '確実な一致になっていない: ' + dbg);
    assert.match(await page.textContent('.cm-line .cm-match'), /2件の合計/);
    await page.check('.cm-line .cm-pick');
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 1件/, dbg);
    await shot('9-card-group');
    await page.click('#cm-confirm');
    await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForFunction(() => Store.txs().filter(x => x.bill && x.bill.group === 'dep_d').every(x => x.cardMatched && x.payStatus === 'paid'), null, { timeout: 10000 });
    const parts = await page.evaluate(() => Store.txs().filter(x => x.bill && x.bill.group === 'dep_d').map(x => [x.amount, x.paidVia, x.paidDate]).sort());
    assert.deepStrictEqual(parts, [[25000, 'card', '2026-12-22'], [65000, 'card', '2026-12-22']]);
    assert.strictEqual(await nTx(), n0, 'カード明細から新しい支出を作った（二重計上）');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('B8. 既存のデータは今までどおり（支払済み・精算の欄を出さない）。画面のエラーなし', async () => {
    const t = await page.evaluate(() => Store.st.tx.get('old_tx'));
    assert.strictEqual(t.payStatus, undefined, '既存の支出を書き換えた');
    await page.evaluate(() => Store.put('misc', { id: 'trip_old', _t: 'trip', name: '以前の大会', start: '2026-09-01', end: '2026-09-03' }));
    await page.evaluate(() => Store.put('tx', { id: 'old_tx2', kind: 'exp', date: '2026-09-01', payee: '旧データ', amount: 5000, cur: 'JPY', rate: 1, jpy: 5000, burden: 'self', tripId: 'trip_old', receiptIds: [] }));
    await page.evaluate(() => openTripDetail('trip_old'));
    await page.waitForSelector('.sheet .stats');
    assert.strictEqual(await page.$('#trip-bill'), null, '請求の無い遠征に精算の欄を出した');
    await page.evaluate(() => Sheet.closeAll());
    await page.evaluate(() => openTxForm('exp', Store.st.tx.get('old_tx2')));
    await page.waitForSelector('#tx-save');
    assert.ok(!(await page.isVisible('#f-bill')), '既存の支出で支払状況を目立つ位置に出した（詳細設定の中に入れる）');
    await page.click('#tx-save');
    await page.waitForTimeout(300);
    const t2 = await page.evaluate(() => Store.st.tx.get('old_tx2'));
    assert.ok(t2.payStatus === undefined && t2.bill === undefined && t2.bookDate === undefined, '保存しただけで支払状況・請求の項目が付いた: ' + JSON.stringify(t2));
    assert.deepStrictEqual(errors, []);
  });
  await ctx.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  await main();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（予納金・遠征費の精算' + (WEBKIT ? '・WebKit' : '') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
