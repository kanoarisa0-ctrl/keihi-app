/* 読み取り失敗後の再取り込み・請求書の読み取りの E2E（2026-12-21、K-39）。実ブラウザで、アプリのコードは模擬なし。データはすべて合成。
   実機の不具合: 請求書を ChatGPT が「領収書ではない」と判定 → 金額などが空のまま「取り込み済み」になり、
   読み取り直してもらった回答（同じバッチID）を「取り込み済み」として拒否した（支出はまだ保存していなかった）。
   R1. 読み取り失敗 → 同じバッチの修正された回答をそのまま取り込める（確認なし）。失敗は「取り込み済み」「確認待ち」に数えない
   R2. 保存前の結果の修正: 内容が違う回答は置き換える前に確認する（やめれば変えない）。置き換えると前の結果を記録に残す。同じ内容なら取り込まない
   R3. 保存済みの支出は二重登録しない: 登録した後の同じバッチの回答は拒否し、取引の件数は変わらない。補完の確認後も同じ
   R4. 複数画像の一部だけ失敗: 失敗した画像だけ取り込み直せる（保存済み・取り込み済みの画像には触れない）。画像ごとの状態を表示
   R5. 請求書: 発行日・支払期限は利用日にしない。支払済みにしない（支払い方法は空・メモに未払い）。期間の初日を利用日にするボタン
   R6. 遠征費精算書（予納金差引後の追加請求）・振込明細・返金の書類: 予納金をもう一度差し引かない・返金は支出に登録しない
   R7. 画面: 取り込みの画面で置き換えの確認 → 読み取り失敗の一覧（修正された回答を取り込む・再読み取り・手入力）・やることの項目
   R8. 再読み取り: 失敗した画像を一括読み取りの送信待ちに戻せる（前の結果は aiPrev に残る）
   実行: node test/reimport-e2e.js（ポート REIMPORT_E2E_PORT、既定 8906。REIMPORT_BROWSER=webkit で Safari と同じエンジン） */
const pw = require('playwright');
const WEBKIT = process.env.REIMPORT_BROWSER === 'webkit';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.REIMPORT_E2E_PORT || 8906, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
const EMPTY = { is_receipt: false, date: null, date_certain: false, time: null, total: null, currency: null, tax: null, tax_rate: null, payee: null, payment_method: 'unknown', category: null, description: null, receipt_number: null, invoice_reg_no: null, notes: '領収書ではありません' };
const rec = (label, o) => Object.assign({ label, is_receipt: true, date: '2026-12-05', date_certain: true, time: null, total: 1000, currency: 'JPY', tax: null, tax_rate: null, payee: '店 ' + label, payment_method: 'cash', category: '食費', description: null, receipt_number: null, invoice_reg_no: null, notes: null }, o || {});
const ans = (batch, receipts) => '```json\n' + JSON.stringify({ batch, receipts }) + '\n```';
// 日本フェンシング協会の遠征費の請求書を想定した合成データ（団体名・金額は架空）
const INVOICE = { doc_type: 'invoice', billing_stage: 'final', payment_status: 'unpaid', is_receipt: true, date: null, date_certain: false, total: 163780, currency: 'JPY', payee: 'テスト競技協会', payment_method: 'unknown', category: null,
  description: '遠征費', issue_date: '2026-12-01', due_date: '2026-12-25', period_start: '2026-11-10', period_end: '2026-11-18', event_name: 'テスト国際大会', event_no: 'No.12',
  amounts: [{ kind: 'total_cost', amount: 313780 }, { kind: 'deposit', amount: 150000 }, { kind: 'additional', amount: 163780 }], breakdown: [{ item: '航空券', amount: 210000 }, { item: '宿泊費', amount: 103780 }] };

async function main() {
  const dir = path.join(OUT, 'profile-reimport' + (WEBKIT ? '-webkit' : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await (WEBKIT ? pw.webkit : pw.chromium).launchPersistentContext(dir, Object.assign({ viewport: { width: 390, height: 844 } }, WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }));
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => {
    window.open = () => null; navigator.canShare = () => true; navigator.share = async () => {};
    let clip = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => (window.__clip != null ? window.__clip : clip) }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => { if (WEBKIT && /^Cannot load blob:.*access control checks/.test(e.stack || '')) return; errors.push('PAGEERROR: ' + e.message); });
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  const shot = async n => { await page.waitForTimeout(400); return page.screenshot({ path: path.join(OUT, 'reimport' + (WEBKIT ? '-wk' : '') + '-' + n + '.png') }); };
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  // 領収書の画像（合成）を n 枚作り、回答待ちのバッチに入れる
  const makeBatch = (batchId, n, opts) => page.evaluate(async ({ batchId, n, opts }) => {
    AI.setCfg({ mode: 'chatgpt', consentChatgpt: nowIso() });
    const ids = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('canvas'); c.width = 60; c.height = 80;
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg'));
      const id = batchId + '-rc' + (i + 1), ref = await Store.saveImage(id, blob);
      Store.put('rc', Object.assign({ id, status: 'new', name: 'x.jpg', size: blob.size, txId: (opts && opts.fill && opts.fill[i]) || null, created: nowIso() }, ref));
      ids.push(id);
    }
    const list = JSON.parse(localStorage.getItem('kh_ai_batches') || '[]');
    const created = new Date(Date.now() - 60000).toISOString();
    list.push({ id: batchId, created, sent: created, items: ids.map((id, i) => ({ label: 'R' + (i + 1), rcId: id })), fill: opts && opts.fill ? ids.filter((_, i) => opts.fill[i]) : undefined, imported: false });
    localStorage.setItem('kh_ai_batches', JSON.stringify(list));
    return ids;
  }, { batchId, n, opts });
  const imp = (t, o) => page.evaluate(({ t, o }) => AI.importChatgpt(t, o), { t, o });
  const st = (b) => page.evaluate(id => { const x = JSON.parse(localStorage.getItem('kh_ai_batches')).find(y => y.id === id); return AI.batchInfo(x).items.map(i => i.state); }, b);

  await step('R1. 読み取り失敗 → 同じバッチの修正された回答をそのまま取り込める（失敗は取り込み済み・確認待ちに数えない）', async () => {
    const B = 'K261221-AAAA';
    const [id] = await makeBatch(B, 1);
    let r = await imp(ans(B, [Object.assign({ label: 'R1' }, EMPTY)]));
    assert.ok(r.ok && r.failed.length === 1, '失敗の結果を記録していない: ' + JSON.stringify(r));
    let s = await page.evaluate(i => ({ failed: AI.failedRcs().map(x => x.id), ready: AI.readyForReview().length, aiFailed: AI.aiFailed(Store.st.rc.get(i)) }), id);
    assert.deepStrictEqual(s, { failed: [id], ready: 0, aiFailed: true });
    assert.deepStrictEqual(await st(B), ['failed']);
    // 修正された回答（同じバッチID）: 確認なしで取り込める
    r = await imp(ans(B, [Object.assign({}, INVOICE, { label: 'R1' })]));
    assert.ok(r.ok && r.applied === 1 && !r.needConfirm && !r.failed.length, '修正された回答を取り込めない: ' + JSON.stringify(r));
    s = await page.evaluate(i => ({ failed: AI.failedRcs().length, ready: AI.readyForReview().map(x => x.id), f: Store.st.rc.get(i).ai.fields, batch: Store.st.rc.get(i).ai.batch }), id);
    assert.strictEqual(s.failed, 0); assert.deepStrictEqual(s.ready, [id]);
    assert.strictEqual(s.f.amount, 163780); assert.strictEqual(s.batch, B);
    assert.deepStrictEqual(await st(B), ['read']);
  });

  await step('R2. 保存前の修正: 内容が違う回答は確認してから置き換える（前の結果を残す）。同じ内容は取り込まない', async () => {
    const B = 'K261221-BBBB';
    const [id] = await makeBatch(B, 1);
    let r = await imp(ans(B, [rec('R1', { total: 1000 })]));
    assert.ok(r.ok);
    r = await imp(ans(B, [rec('R1', { total: 1000 })]));
    assert.ok(!r.ok && /取り込み済み/.test(r.error) && r.same.length === 1, '同じ内容の回答を取り込んだ: ' + JSON.stringify(r));
    r = await imp(ans(B, [rec('R1', { total: 1200 })]));
    assert.ok(!r.ok && r.needConfirm && r.overwrite.length === 1 && /1,000/.test(r.overwrite[0].before) && /1,200/.test(r.overwrite[0].after), '置き換えの確認が無い: ' + JSON.stringify(r));
    assert.strictEqual(await page.evaluate(i => Store.st.rc.get(i).ai.fields.amount, id), 1000, '確認の前に置き換えた');
    r = await imp(ans(B, [rec('R1', { total: 1200 })]), { overwrite: true });
    assert.ok(r.ok && r.replaced.length === 1, JSON.stringify(r));
    const ai = await page.evaluate(i => Store.st.rc.get(i).ai, id);
    assert.strictEqual(ai.fields.amount, 1200); assert.strictEqual(ai.prev.fields.amount, 1000, '前の結果が残っていない');
    // 読み取れた結果を、読み取れなかった回答では置き換えない
    r = await imp(ans(B, [Object.assign({ label: 'R1' }, EMPTY)]));
    assert.ok(!r.ok && r.keptOld.length === 1, JSON.stringify(r));
    assert.strictEqual(await page.evaluate(i => Store.st.rc.get(i).ai.fields.amount, id), 1200);
  });

  await step('R3. 保存済みの支出は二重登録しない（登録後・補完の確認後の同じバッチの回答は拒否）', async () => {
    const B = 'K261221-BBBB'; // R2 で取り込み済み・未保存
    await page.evaluate(() => AI.openReview(['K261221-BBBB-rc1']));
    await page.waitForSelector('#ai-review .ai-row');
    await page.click('#ai-register');
    await page.waitForFunction(() => !!Store.st.rc.get('K261221-BBBB-rc1').txId, null, { timeout: 10000 });
    const n0 = await page.evaluate(() => Store.txs().length);
    assert.deepStrictEqual(await st(B), ['registered']);
    for (const t of [rec('R1', { total: 1200 }), rec('R1', { total: 999 }), Object.assign({ label: 'R1' }, EMPTY)]) {
      const r = await imp(ans(B, [t]), { overwrite: true });
      assert.ok(!r.ok && r.saved.length === 1 && /二重登録/.test(r.error), '保存済みの画像に取り込んだ: ' + JSON.stringify(r));
    }
    assert.strictEqual(await page.evaluate(() => Store.txs().length), n0, '取引が増えた');
    assert.strictEqual(await page.evaluate(() => Store.txs().find(t => t.receiptIds.includes('K261221-BBBB-rc1')).amount), 1200);
    // 補完（登録済みの取引に付いた領収書）: 確認するまでは取り込み直せ、確認後は拒否
    await page.evaluate(() => Store.put('tx', { id: 'txFill', kind: 'exp', date: '2026-12-06', payee: '', amount: 500, jpy: 500, cur: 'JPY', cat: '', method: '', burden: 'self', receiptIds: ['K261221-CCCC-rc1'], memo: '', created: nowIso(), updated: nowIso() }));
    const F = 'K261221-CCCC';
    await makeBatch(F, 1, { fill: ['txFill'] });
    let r = await imp(ans(F, [Object.assign({ label: 'R1' }, EMPTY)]));
    assert.ok(r.ok && r.failed.length === 1);
    r = await imp(ans(F, [rec('R1', { total: 500, payee: '補完の店' })]));
    assert.ok(r.ok, '補完の失敗を取り込み直せない: ' + JSON.stringify(r));
    await page.evaluate(() => AI.openReview(['K261221-CCCC-rc1']));
    await page.waitForSelector('#ai-review .ai-fill');
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.st.tx.get('txFill').payee === '補完の店', null, { timeout: 10000 });
    r = await imp(ans(F, [rec('R1', { total: 500, payee: '別の店' })]), { overwrite: true });
    assert.ok(!r.ok && r.saved.length === 1, JSON.stringify(r));
    assert.strictEqual(await page.evaluate(() => Store.st.tx.get('txFill').payee), '補完の店');
  });

  await step('R4. 複数画像の一部だけ失敗 → 失敗した画像だけ取り込み直す（保存済み・取り込み済みには触れない）', async () => {
    const B = 'K261221-DDDD';
    const ids = await makeBatch(B, 3);
    let r = await imp(ans(B, [rec('R1', { total: 111 }), Object.assign({ label: 'R2' }, EMPTY), rec('R3', { total: 333 })]));
    assert.ok(r.ok && r.applied === 3 && r.failed.join() === 'R2', JSON.stringify(r));
    assert.deepStrictEqual(await st(B), ['read', 'failed', 'read']);
    // R1 だけ登録（保存）
    await page.evaluate(id => AI.openReview([id]), ids[0]);
    await page.waitForSelector('#ai-review .ai-row');
    await page.click('#ai-register');
    await page.waitForFunction(id => !!Store.st.rc.get(id).txId, ids[0], { timeout: 10000 });
    assert.deepStrictEqual(await st(B), ['registered', 'failed', 'read']);
    const n0 = await page.evaluate(() => Store.txs().length);
    // 修正された回答（3枚分。R1・R3 は前と同じ内容、R2 だけ読み取れた）
    r = await imp(ans(B, [rec('R1', { total: 111 }), rec('R2', { total: 222 }), rec('R3', { total: 333 })]));
    assert.ok(r.ok && r.applied === 1 && r.rcIds[0] === ids[1] && r.saved.join() === 'R1' && r.same.join() === 'R3', JSON.stringify(r));
    assert.deepStrictEqual(await st(B), ['registered', 'read', 'read']);
    assert.strictEqual(await page.evaluate(() => Store.txs().length), n0);
    // 失敗した画像だけの回答でも取り込める（ほかの番号が無くてもよい）
    const B2 = 'K261221-EEEE';
    const ids2 = await makeBatch(B2, 2);
    await imp(ans(B2, [Object.assign({ label: 'R1' }, EMPTY), Object.assign({ label: 'R2' }, EMPTY)]));
    r = await imp(ans(B2, [rec('R2', { total: 50 })]));
    assert.ok(r.ok && r.rcIds.join() === ids2[1], JSON.stringify(r));
    assert.deepStrictEqual(await st(B2), ['failed', 'read']);
  });

  await step('R5. 請求書: 発行日・支払期限を利用日にしない。支払済みにしない（支払い方法は空・メモに未払い）', async () => {
    const B = 'K261221-FFFF';
    const [id] = await makeBatch(B, 1);
    const inv = Object.assign({}, INVOICE, { label: 'R1', payment_method: 'card', billing_stage: 'deposit', total: 150000, amounts: [{ kind: 'deposit', amount: 150000 }, { kind: 'billed', amount: 150000 }], breakdown: [] });
    const r = await imp(ans(B, [inv]));
    assert.ok(r.ok && !r.failed.length, JSON.stringify(r));
    const f = await page.evaluate(i => Store.st.rc.get(i).ai.fields, id);
    assert.strictEqual(f.date, undefined, '発行日を利用日にした');
    assert.strictEqual(f.issueDate, '2026-12-01'); assert.strictEqual(f.dueDate, '2026-12-25');
    assert.strictEqual(f.docType, 'invoice'); assert.strictEqual(f.paid, 'unpaid'); assert.strictEqual(f.stage, 'deposit');
    assert.strictEqual(f.method, undefined, '請求書の読み取りだけで支払い方法を決めた');
    assert.deepStrictEqual(f.amounts, { deposit: 150000, billed: 150000 });
    await page.evaluate(i => AI.openReview([i]), id);
    await page.waitForSelector('#ai-review .doc-info');
    const t = await page.textContent('#ai-review');
    for (const s of ['請求書（予納金）・未払い', '発行日', '支払期限', 'テスト国際大会', '予納金', '支払済みにしません', '発行日・支払期限は利用日ではありません']) assert.ok(t.includes(s), s + ' が表示されていない');
    // 利用日は遠征期間の初日（本人の決定 2026-12-21、K-40）。発行日・支払期限は使わない
    assert.strictEqual(await page.inputValue('#air-date-0'), '2026-11-10', '利用日が遠征期間の初日になっていない');
    assert.ok(t.includes('遠征期間の初日') && t.includes('「未払い」として登録'), '利用日・未払いの説明が無い');
    await shot('5-invoice');
    await page.click('#ai-register');
    await page.waitForFunction(i => !!Store.st.rc.get(i).txId, id, { timeout: 10000 });
    const tx = await page.evaluate(i => Store.st.tx.get(Store.st.rc.get(i).txId), id);
    assert.strictEqual(tx.date, '2026-11-10'); assert.strictEqual(tx.amount, 150000); assert.strictEqual(tx.method, '');
    assert.ok(/請求書（予納金）・未払い/.test(tx.memo) && /支払期限/.test(tx.memo), 'メモに支払状況が無い: ' + tx.memo);
    assert.deepStrictEqual([tx.payStatus, tx.dueDate, tx.bill.stage, tx.bill.issue], ['unpaid', '2026-12-25', 'deposit', '2026-12-01'], '未払いの請求として登録していない');
  });

  await step('R6. 遠征費精算書（予納金差引後）・振込明細・返金の書類', async () => {
    const B = 'K261221-GGGG';
    const ids = await makeBatch(B, 3);
    const r = await imp(ans(B, [
      Object.assign({}, INVOICE, { label: 'R1', doc_type: 'expense_report', date: '2026-11-10', date_certain: true }),
      rec('R2', { doc_type: 'bank_transfer', payment_status: 'paid', total: 163780, payee: 'テスト競技協会', date: '2026-12-20', payment_method: 'unknown', category: null }),
      rec('R3', { doc_type: 'refund', payment_status: 'paid', total: 5000, payee: 'テスト競技協会', category: null, amounts: [{ kind: 'refund', amount: 5000 }] })]));
    assert.ok(r.ok && r.applied === 3, JSON.stringify(r));
    const f1 = await page.evaluate(i => Store.st.rc.get(i).ai.fields, ids[0]);
    assert.strictEqual(f1.amount, 163780, '予納金をもう一度差し引いた・総額にした');
    assert.deepStrictEqual(f1.amounts, { total_cost: 313780, deposit: 150000, additional: 163780 });
    assert.strictEqual(f1.breakdown.length, 2); assert.strictEqual(f1.periodTo, '2026-11-18');
    await page.evaluate(ids => AI.openReview(ids), ids);
    await page.waitForSelector('#ai-review .ai-row');
    const t = await page.textContent('#ai-review');
    for (const s of ['遠征費精算書（遠征後の最終請求）', '予納金 ', '追加請求額', '内訳: 航空券', '振込明細', '二重に登録しないでください', '返金の書類', '支出としては登録しません']) assert.ok(t.includes(s), s + ' が表示されていない');
    // 振込明細は同じ回の精算書を支払済みにする・返金の書類は元の支出（R5 の予納金）に返金を記録する（どちらも新しい支出は作らない。K-40）
    const mode = i => page.getAttribute('#ai-review .ai-row[data-rc="' + ids[i] + '"] .doc-act', 'data-mode');
    assert.deepStrictEqual([await mode(1), await mode(2)], ['pay', 'refund']);
    assert.ok(/新しい支出は作りません/.test(t) && /に返金 /.test(t), '反映先の説明が無い');
    await shot('6-report');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('R7. 画面: 置き換えの確認 → 読み取り失敗の一覧（修正された回答を取り込む・再読み取り・手入力）・やること', async () => {
    const B = 'K261221-HHHH';
    const [id] = await makeBatch(B, 1);
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#receipts'); await ready();
    // 失敗の回答を画面から取り込む → 確認の画面ではなく「読み取りに失敗した画像」へ
    await page.evaluate(t => { window.__clip = t; AI.openImport(); }, ans(B, [Object.assign({ label: 'R1' }, EMPTY)]));
    await page.click('#gpt-paste');
    await page.waitForSelector('#ai-failed');
    assert.ok(/読み取りに失敗しました/.test(await page.textContent('#ai-failed')));
    for (const s of ['#ai-failed-import', '#ai-failed-gpt']) assert.ok(await page.$(s), s + ' が無い');
    await shot('7-failed');
    // ホームの「やること」に項目
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#home'); await ready();
    await page.waitForSelector('#todo-ai-failed');
    assert.ok(/AI読み取りの失敗/.test(await page.textContent('#todo-ai-failed')));
    // 「修正された回答を取り込む」→ 取り込み（確認なし）→ 確認画面
    await page.click('#todo-ai-failed .home-todo-main');
    await page.waitForSelector('#ai-failed-import');
    await page.evaluate(t => { window.__clip = t; }, ans(B, [rec('R1', { total: 4321, payee: '画面の店' })]));
    await page.click('#ai-failed-import');
    await page.click('#gpt-paste');
    await page.waitForSelector('#ai-review .ai-row');
    assert.strictEqual(await page.inputValue('#air-amt-0'), '4321');
    await page.evaluate(() => Sheet.closeAll());
    // 内容が違う回答 → 置き換えの確認（キャンセルでは変えない・OK で置き換え）
    await page.evaluate(t => { window.__clip = t; AI.openImport(); }, ans(B, [rec('R1', { total: 4400, payee: '画面の店' })]));
    await page.click('#gpt-paste');
    await page.waitForSelector('.dlg-wrap #dlg-ok');
    assert.ok(/置き換えますか/.test(await page.textContent('.dlg-wrap')) && /4,321/.test(await page.textContent('.dlg-wrap')));
    await page.click('.dlg-wrap .dlg-btns .btn:not(#dlg-ok)');
    await page.waitForSelector('#gpt-import-err:not([hidden])');
    assert.strictEqual(await page.evaluate(i => Store.st.rc.get(i).ai.fields.amount, id), 4321);
    await page.click('#gpt-paste');
    await page.click('.dlg-wrap #dlg-ok');
    await page.waitForSelector('#ai-review .ai-row');
    assert.strictEqual(await page.evaluate(i => Store.st.rc.get(i).ai.fields.amount, id), 4400);
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('R8. 再読み取り: 失敗した画像を送信待ちに戻す（前の結果は aiPrev に残る）・回答待ちの一覧で画像ごとの状態', async () => {
    const B = 'K261221-JJJJ';
    const ids = await makeBatch(B, 2);
    await imp(ans(B, [Object.assign({ label: 'R1' }, EMPTY), rec('R2')]));
    // 回答待ちの一覧（取り込み済みのバッチは出ない）。画像ごとの状態の表示名
    const labels = await page.evaluate(id => { const x = JSON.parse(localStorage.getItem('kh_ai_batches')).find(y => y.id === id); return AI.batchInfo(x).items.map(i => AI.ITEM_LABEL[i.state]); }, B);
    assert.deepStrictEqual(labels, ['読み取り失敗', '取り込み済み・未保存']);
    await page.evaluate(() => { AI.openFailed(); });
    await page.waitForSelector('#ai-failed-gpt');
    await page.click('#ai-failed-gpt');
    await page.waitForSelector('#gpt-run');
    const s = await page.evaluate(id => ({ ai: !!Store.st.rc.get(id).ai, prev: !!Store.st.rc.get(id).aiPrev, st: AI.runState(AI.getRun()) }), ids[0]);
    assert.ok(!s.ai && s.prev, '前の結果の扱いが違う');
    assert.ok(s.st.queued.includes(ids[0]) || s.st.waiting.includes(ids[0]), '送信待ちに戻っていない');
    await page.click('#gpt-run-end');
    await page.click('.dlg-wrap #dlg-ok').catch(() => {});
    await page.evaluate(() => Sheet.closeAll());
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
  console.log('\n=== 結果（読み取り失敗後の再取り込み・請求書' + (WEBKIT ? '・WebKit' : '') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
