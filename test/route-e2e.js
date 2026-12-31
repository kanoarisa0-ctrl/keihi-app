/* ChatGPT の回答の自動判別（v2.10.2）の E2E。実ブラウザ（Chromium）で、アプリのコードは模擬なし。データはすべて合成。
   回答待ちの領収書バッチ（K…）2つ＋カード利用明細の依頼（S…）2つが混在する状態で:
   RT1. 領収書の取り込み画面にカード利用明細の JSON（kind: card_statement, batch: S…）を貼る → エラーにならずカード請求額の画面で明細として取り込まれる。
        領収書バッチは2つとも回答待ちのまま（破棄しない）。明細の依頼は番号が一致する方だけ取り込み済み
   RT2. 明細を反映 → 既存の取引が明細と照合済みになる（新しい取引は作らない）
   RT3. カード請求額の画面に領収書の JSON（batch: K…）を貼る → 領収書として、番号が一致するバッチ（2つのうち後の方）に紐付く。もう一方は回答待ちのまま
   RT4. 同じ領収書の回答をもう一度 → 取り込み済みとして拒否（二重登録なし）。同じ明細をもう一度 → 反映済みの行は出ず、取引は増えない
   RT5. 回答待ちの明細の依頼は11件以上あっても消えない（取り込み済みだけを整理）
   実行: node test/route-e2e.js（ポート ROUTE_E2E_PORT、既定 8898） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.ROUTE_E2E_PORT || 8898, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc;
function startServer() {
  return new Promise(resolve => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
/* 照合状況のまとめて確定（v2.14.0）: 確定候補をすべてチェック → 要確認は候補を本人が「この領収書にする」で選ぶ → 下の「確定」。必要なら領収書なしを新規登録 */
const applyAll = async (page, withNew) => {
  for (const tab of ['sure', 'review'].concat(withNew ? ['norc'] : [])) {
    if (!(await page.$('#cm-tab [data-v="' + tab + '"]:not(.zero)'))) continue;
    await page.click('#cm-tab [data-v="' + tab + '"]');
    if (tab === 'norc') { if (!(await page.$('#cm-new-all'))) continue; await page.click('#cm-new-all'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.waitForTimeout(500); continue; }
    if (tab === 'sure') { if (!(await page.$('#cm-sure'))) continue; await page.click('#cm-sure'); }
    else { const n = await page.evaluate(() => { let k = 0, b; while ((b = document.querySelector('#ci-results [id^="ci-use-"]')) && k < 500) { b.click(); k++; } return k; }); if (!n) continue; }
    if (await page.$('#cm-confirm:disabled')) continue;
    await page.click('#cm-confirm'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.waitForTimeout(500);
  }
};
const lineTab = async (page, idx) => { for (const tab of ['sure', 'review', 'norc', 'hold']) { if (!(await page.$('#cm-tab [data-v="' + tab + '"]:not(.zero)'))) continue; await page.click('#cm-tab [data-v="' + tab + '"]'); if (await page.$('#ci-pick-' + idx)) return true; } return false; };

async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 12).join('\n     ')); }
}
const KA = 'K261207-AAAA', KB = 'K261208-BBBB', SA = 'S261207-OLD1', SB = 'S261208-RQ9K';
// ユーザーの報告と同じ形の明細の回答（説明文＋コードブロック）
const stmt = { batch: SB, kind: 'card_statement', card_last4: '1111', lines: [
  { date: '2026-12-01', post_date: null, payee: 'CAFE TEST', amount_jpy: 1320, fee_jpy: null, foreign_amount: null, currency: 'JPY', refund: false },
  { date: '2026-12-03', post_date: null, payee: 'BOOK STORE TEST', amount_jpy: 2750, fee_jpy: null, foreign_amount: null, currency: 'JPY', refund: false } ] };
const stmtText = '明細を読み取りました。\n```json\n' + JSON.stringify(stmt, null, 2) + '\n```\n確認してください。';
const rcAnswer = (batch, labels) => JSON.stringify({ batch, kind: 'receipts', receipts: labels.map((l, i) => ({ label: l, is_receipt: true, date: '2026-12-0' + (i + 4), date_certain: true, time: null, total: 500 + i * 10, currency: 'JPY', tax: null, tax_rate: null,
  payee: 'Route Shop ' + batch.slice(-4) + l, payment_method: 'cash', category: '交通費', description: null, receipt_number: null, invoice_reg_no: null, notes: null })) });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile-route');
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => {
    window.open = () => null;
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => clip }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', d => d.accept());
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  await page.evaluate(({ KA, KB, SA, SB }) => {
    Store.saveSettings({ cards: [{ id: 'cdR', name: 'テストカード', last4: '1111', at: nowIso() }] });
    AI.setCfg({ mode: 'chatgpt', consentChatgpt: nowIso() });
    // 回答待ちの領収書4枚（バッチ2つ）
    for (let i = 1; i <= 4; i++) Store.put('rc', { id: 'rcT' + i, created: nowIso(), updated: nowIso(), name: 'r' + i + '.jpg', type: 'image/jpeg', size: 10, imageId: null });
    localStorage.setItem('kh_ai_batches', JSON.stringify([
      { id: KA, created: nowIso(), items: [{ label: 'R1', rcId: 'rcT1' }, { label: 'R2', rcId: 'rcT2' }], imported: false, sent: nowIso() },
      { id: KB, created: nowIso(), items: [{ label: 'R1', rcId: 'rcT3' }, { label: 'R2', rcId: 'rcT4' }], imported: false, sent: nowIso() }]));
    // 回答待ちの明細の依頼2つ
    localStorage.setItem('kh_card_ai_req', JSON.stringify([
      { id: SA, at: nowIso(), method: 'クレジットカード', card: 'cdR', pages: 1, file: 'old.pdf' },
      { id: SB, at: nowIso(), method: 'クレジットカード', card: 'cdR', pages: 1, file: 'dec.pdf' }]));
    // 明細と対応する登録済みのカード払い
    Store.put('tx', { kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], memo: '', id: 'txC1', date: '2026-12-01', payee: 'Cafe Test', amount: 1320, cur: 'JPY', jpy: 1320, method: 'クレジットカード', cat: '食費', burden: 'self', created: nowIso(), updated: nowIso() });
    Store.put('tx', { kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], memo: '', id: 'txC2', date: '2026-12-03', payee: 'Book Store Test', amount: 2750, cur: 'JPY', jpy: 2750, method: 'クレジットカード', cat: '消耗品費', burden: 'self', created: nowIso(), updated: nowIso() });
  }, { KA, KB, SA, SB });
  await page.evaluate(() => Store.flush());
  const state = () => page.evaluate(() => ({
    batches: JSON.parse(localStorage.getItem('kh_ai_batches')).map(b => [b.id, !!b.imported, !!b.discarded]),
    reqs: JSON.parse(localStorage.getItem('kh_card_ai_req')).map(r => [r.id, !!r.imported]),
    nTx: Store.txs().length, nRc: Store.rcs().length }));
  const before = await state();

  await step('RT1. 領収書の取り込み画面に明細の JSON（S…）を貼る → カード請求額の画面で明細として取り込む。領収書バッチは回答待ちのまま', async () => {
    assert.strictEqual(await page.evaluate(t => AI.importChatgpt(t).kind, stmtText), 'statement');
    await page.evaluate(() => AI.openImport());
    await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', stmtText);
    await page.click('#gpt-import');
    await page.waitForSelector('#ci-sum', { timeout: 10000 });
    assert.strictEqual(await page.evaluate(() => location.hash), '#card');
    assert.ok(!await page.$('#gpt-import-err:not([hidden])'), 'エラーが出た');
    const r = await page.evaluate(() => ({ n: CardUI.imp.lines.length, card: CardUI.imp.card, file: CardUI.imp.file }));
    assert.strictEqual(r.n, 2); assert.strictEqual(r.card, 'cdR'); assert.ok(r.file.includes(SB), r.file);
    const st = await state();
    assert.deepStrictEqual(st.batches, before.batches, '領収書バッチが変わった');
    assert.deepStrictEqual(st.reqs, [[SA, false], [SB, true]], '番号が一致する明細の依頼だけが取り込み済みになるはず');
    assert.strictEqual(st.nTx, before.nTx); assert.strictEqual(st.nRc, before.nRc);
  });

  await step('RT2. 明細を反映 → 既存の取引が明細と照合済みになる（新しい取引は作らない）', async () => {
    await applyAll(page, false);
    const r = await page.evaluate(() => ({ n: Store.txs().length, b1: !!Store.st.tx.get('txC1').cardMatched, b2: !!Store.st.tx.get('txC2').cardMatched }));
    assert.deepStrictEqual(r, { n: before.nTx, b1: true, b2: true }, '明細と照合済みにならない');
  });

  await step('RT3. カード請求額の画面に領収書の JSON（K…）を貼る → 番号が一致するバッチに紐付く（回答待ちが2つあっても）', async () => {
    await page.evaluate(() => { Sheet.closeAll(); CardUI.imp = null; CardSession.clear(); });
    await page.goto(BASE + '#card'); await ready();
    await page.click('#ci-json'); await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', '```json\n' + rcAnswer(KB, ['R1', 'R2']) + '\n```');
    await page.click('#ci-ai-import');
    await page.waitForFunction(() => Store.st.rc.get('rcT3').ai && Store.st.rc.get('rcT4').ai, null, { timeout: 10000 });
    const r = await page.evaluate(() => ({ t1: !!Store.st.rc.get('rcT1').ai, t3: Store.st.rc.get('rcT3').ai.fields.payee, t4: Store.st.rc.get('rcT4').ai.fields.amount, imp: CardUI.imp }));
    assert.strictEqual(r.t1, false, '別のバッチの領収書に結果が入った');
    assert.strictEqual(r.t3, 'Route Shop BBBBR1'); assert.strictEqual(r.t4, 510);
    assert.strictEqual(r.imp, null, '領収書の回答が明細として取り込まれた');
    const st = await state();
    assert.deepStrictEqual(st.batches, [[KA, false, false], [KB, true, false]]);
    assert.strictEqual(st.nTx, before.nTx, '確認前に取引が作られた');
  });

  await step('RT4. 同じ回答をもう一度取り込む → 領収書は取り込み済みとして拒否、明細は反映済みの行が出ず取引も増えない', async () => {
    await page.evaluate(() => Sheet.closeAll());
    await page.evaluate(() => AI.openImport()); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', rcAnswer(KB, ['R1', 'R2']));
    await page.click('#gpt-import');
    await page.waitForSelector('#gpt-import-err:not([hidden])');
    assert.ok(/取り込み済み/.test(await page.textContent('#gpt-import-err')));
    // 明細の再取り込み（カード請求額の画面から）
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#card'); await ready();
    await page.click('#ci-json'); await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', stmtText);
    await page.click('#ci-ai-import'); await page.waitForSelector('#ci-sum');
    const r = await page.evaluate(() => ({ open: CardUI.imp.results.filter(x => x.status !== 'done').length, n: Store.txs().length }));
    assert.deepStrictEqual(r, { open: 0, n: before.nTx });
    // 番号のない領収書の回答は、回答待ちが1つ（KA）だけなので KA に紐付く
    await page.evaluate(() => { Sheet.closeAll(); CardUI.imp = null; CardSession.clear(); });
    const k = await page.evaluate(t => AI.importChatgpt(t), JSON.stringify([{ label: 'R1', is_receipt: true, date: '2026-12-06', total: 800, currency: 'JPY', payee: 'No Batch Shop' }]));
    assert.strictEqual(k.batch, KA, JSON.stringify(k));
    assert.strictEqual((await state()).nTx, before.nTx);
  });

  await step('RT5. 回答待ちの明細の依頼は11件以上あっても消えない（取り込み済みだけを整理）', async () => {
    const r = await page.evaluate(() => {
      const list = [];
      for (let i = 0; i < 30; i++) list.push({ id: 'S261201-D' + String(i).padStart(3, '0'), at: nowIso(), imported: nowIso() });
      for (let i = 0; i < 15; i++) list.push({ id: 'S261202-W' + String(i).padStart(3, '0'), at: nowIso() });
      localStorage.setItem('kh_card_ai_req', JSON.stringify(list));
      // 新しい依頼を1件追加したときと同じ保存処理を通す（明細の取り込み → 依頼の記録を更新）
      CardUI.pendingAnswer = JSON.stringify({ batch: 'S261202-W000', kind: 'card_statement', lines: [{ date: '2026-12-05', payee: 'X', amount_jpy: 100 }] });
      return true;
    });
    assert.ok(r);
    await page.goto(BASE + '#home'); await ready();
    await page.goto(BASE + '#card'); await ready();
    await page.waitForSelector('#ci-sum');
    const left = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_ai_req')));
    assert.strictEqual(left.filter(x => !x.imported).length, 14, '回答待ちの依頼が消えた');
    assert.strictEqual(left.filter(x => x.imported).length, 20);
    assert.ok(left.find(x => x.id === 'S261202-W000').imported);
    await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); });
    assert.deepStrictEqual(errors, []);
  });

  await ctx.close();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（ChatGPT の回答の自動判別） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
