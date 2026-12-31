/* E2E（v2.9.0）: 取引一覧での複数選択と一括操作、一覧の表示
   一覧の表示（店名を2行まで・円換算未確定は「¥0」と出さない・横にはみ出さない）/ 選択モード（行のタップで選択・絞り込み結果を全選択・全期間・全解除・件数と合計）/
   カテゴリー・負担区分・支払い方法とカード・遠征とプロジェクトの一括変更と「元に戻す」/ 為替レートの一括取得 /
   選んだ取引の領収書を ChatGPT でまとめて読み取り（既存の取引の空欄だけを補完し、新しい取引は作らない）/ 選んだ取引だけをカード明細と照合 /
   経費精算・確定申告の一覧からも同じ操作。データはすべて合成。
   実行: node test/bulk-e2e.js（BULK_BROWSER=webkit で WebKit・タッチ操作）。ポート: BULK_E2E_PORT（既定 8795） */
const { chromium, webkit } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.BULK_BROWSER === 'webkit';
const OUT = path.join(__dirname, 'out-bulk');
const PORT = (+process.env.BULK_E2E_PORT || 8795) + (WEBKIT ? 1 : 0), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc;

function startServer() {
  return new Promise((resolve, reject) => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    serverProc.stderr.on('data', d => console.error('[server]', String(d)));
    serverProc.on('error', reject);
    setTimeout(resolve, 1500);
  });
}
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 12).join('\n     ')); }
}
const okDlg = async page => { await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await page.click('#dlg-ok'); await page.waitForTimeout(250); };
const tx = (page, id) => page.evaluate(id => Store.st.tx.get(id), id);
const closeSheets = page => page.evaluate(() => Sheet.closeAll());

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile' + (WEBKIT ? '-webkit' : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = WEBKIT ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    : await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  // 為替レート: 香港ドルだけ答える（ほかの通貨は取得できない）。WebKit では Service Worker 経由の通信を ctx.route で捕まえられないため、ページの fetch で代役にする
  await ctx.addInitScript(() => {
    const orig = window.fetch.bind(window);
    window.fetch = (u, o) => { const s = String(u && u.url || u); if (!/frankfurter/.test(s)) return orig(u, o);
      return /from=HKD/.test(s) ? Promise.resolve(new Response(JSON.stringify({ amount: 1, base: 'HKD', date: '2026-11-20', rates: { JPY: 19.6 } }), { status: 200, headers: { 'content-type': 'application/json' } })) : Promise.reject(new TypeError('offline')); };
  });
  await ctx.addInitScript(() => {
    window.open = () => null; navigator.canShare = () => true; navigator.share = async () => {};
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => clip }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
  const tap = sel => (WEBKIT ? page.tap(sel) : page.click(sel));

  const LONG = '添好運 TIM HO WAN 深水埗本店 Kweilin Street Sham Shui Po Hong Kong';
  await page.evaluate(async LONG => {
    const jpg = await new Promise(res => { const c = document.createElement('canvas'); c.width = 40; c.height = 40; const x = c.getContext('2d'); x.fillStyle = '#777'; x.fillRect(0, 0, 40, 40); c.toBlob(res, 'image/jpeg'); });
    for (const [id, txId] of [['rcH1', 'h1'], ['rcH2', 'h2']]) { const ref = await Store.saveImage(id, jpg); Store.put('rc', Object.assign({ id, status: 'done', name: id, size: jpg.size, txId }, ref)); }
    Store.saveSettings({ methods: ['クレジットカード', '現金', '電子決済', 'その他', '楽天テスト'], cards: [{ id: 'cd1', name: '楽天テスト', last4: '4321' }] });
    Store.put('misc', { id: 'T1', _t: 'trip', name: '香港大会', kind: '大会', country: '香港', city: '香港', start: '2026-11-18', end: '2026-11-24', cur: 'HKD' });
    Store.put('misc', { id: 'P1', _t: 'proj', name: 'アジア遠征' });
    const E = o => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], selfJpy: null, memo: '', burden: 'self', method: '現金', cat: '食費' }, o));
    // 外貨のカード払い（円換算未確定）: 長い店名
    E({ id: 'h1', date: '2026-11-20', payee: LONG, cat: '', cur: 'HKD', amount: 55.5, rate: 0, jpy: 0, rateMissing: true, method: '楽天テスト', card: 'cd1', receiptIds: ['rcH1'] });
    E({ id: 'h2', date: '2026-11-20', payee: 'Tim Ho Wan', cat: '食費', cur: 'HKD', amount: 0, rate: 0, jpy: 0, rateMissing: true, method: '楽天テスト', card: 'cd1', receiptIds: ['rcH2'] });
    E({ id: 'h3', date: '2026-11-21', payee: 'Octopus', cat: '交通費', cur: 'HKD', amount: 12.5, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'j1', date: '2026-11-22', payee: 'ローソン 羽田空港店', cat: '食費', cur: 'JPY', amount: 1200, rate: 1, jpy: 1200 });
    E({ id: 'j2', date: '2026-11-23', payee: 'タクシー', cat: '交通費', cur: 'JPY', amount: 800, rate: 1, jpy: 800, burden: 'adv_company', settle: { status: 'filed', batchId: 'B0' } });
    E({ id: 'k1', date: '2026-11-21', payee: 'Lawson Hong Kong', cat: '食費', cur: 'JPY', amount: 2500, rate: 1, jpy: 2500, method: '楽天テスト', card: 'cd1' });
    E({ id: 'o1', date: '2026-10-02', payee: '先月の支出', cat: '食費', cur: 'JPY', amount: 500, rate: 1, jpy: 500 });
    Store.put('misc', { id: 'B0', _t: 'batch', title: '立替', target: 'adv_company', txIds: ['j2'], status: 'filed', filedDate: '2026-11-25' });
    App.period = '2026-11'; App.mode = 'month';
    await Promise.all(['h1', 'h2', 'h3', 'j1', 'j2', 'k1', 'o1', 'B0', 'T1', 'P1', 'rcH1', 'rcH2'].map(id => Store.written(id)));
  }, LONG);
  const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

  await step('B1. 一覧: 円換算未確定は「¥0」ではなく「円換算未確定」、外貨の金額を表示し、長い店名は2行まで表示（横にはみ出さない）', async () => {
    await page.goto(BASE + '#tx'); await page.waitForSelector('.tx-row[data-id="h1"]');
    const r = await page.evaluate(el0 => { const el = document.querySelector(el0); /* 探すのと測るのを同時に（間に描き直しが入ると、外れた要素を測ってしまう） */ return { right: el.querySelector('.tx-right').textContent, payeeH: el.querySelector('.tx-payee').getBoundingClientRect().height, lh: parseFloat(getComputedStyle(el.querySelector('.tx-payee')).lineHeight) || 20, clamp: getComputedStyle(el.querySelector('.tx-payee')).webkitLineClamp, pills: el.querySelector('.tx-main .tx-pills') ? el.querySelector('.tx-main .tx-pills').textContent : '' }; }, '.tx-row[data-id="h1"]');
    assert.ok(/円換算未確定/.test(r.right), r.right); assert.ok(!/¥0|￥0/.test(r.right), '¥0 と表示: ' + r.right);
    assert.ok(/55\.50|55\.5/.test(r.right) && /HKD/.test(r.right), '外貨の金額がない: ' + r.right);
    assert.strictEqual(String(r.clamp), '2');
    assert.ok(r.payeeH > r.lh * 1.5, '店名が1行で切れている: ' + JSON.stringify(r));
    assert.ok(/カード請求額未確定/.test(r.pills), '状態の表示が店名の下にない: ' + r.pills);
    assert.ok(/円換算未確定 3件/.test(await page.textContent('#tx-sum-miss')), await page.textContent('#tx-sum-miss'));
    assert.ok(await noOverflow(), '横にはみ出している');
    await page.screenshot({ path: path.join(OUT, 'bulk-list' + (WEBKIT ? '-webkit' : '') + '.png'), fullPage: true });
  });

  await step('B2. 選択モード: 行のタップで選択（入力画面は開かない）、件数・合計・未確定の件数、絞り込み結果を全選択・全期間・全解除', async () => {
    await tap('#tx-select');
    await page.waitForSelector('.pick-row #pk-h1');
    await tap('.tx-row[data-id="h1"]'); await tap('.tx-row[data-id="j1"]');
    assert.strictEqual(await page.locator('.sheet').count(), 0, '入力画面が開いた');
    assert.ok(await page.$eval('#pk-h1', e => e.checked));
    const sum = await page.textContent('#bulk-sum');
    assert.ok(/2件選択/.test(sum) && /1,200/.test(sum) && /円換算未確定 1件/.test(sum), sum);
    await tap('#bulk-sel-visible');
    assert.ok(/6件選択/.test(await page.textContent('#bulk-sum')), await page.textContent('#bulk-sum'));
    await tap('#bulk-sel-all');
    assert.ok(/7件選択/.test(await page.textContent('#bulk-sum')) && /表示外 1件/.test(await page.textContent('#bulk-sum')), await page.textContent('#bulk-sum'));
    await tap('#bulk-clear');
    assert.ok(/0件選択/.test(await page.textContent('#bulk-sum')));
    assert.ok(await page.$eval('#bulk-actions', e => e.disabled));
    assert.ok(await noOverflow(), '選択モードで横にはみ出している');
    assert.ok(!/null|undefined/.test(await page.textContent('#tx-bulk')), 'バーに不要な文字: ' + await page.textContent('#tx-bulk'));
    await page.screenshot({ path: path.join(OUT, 'bulk-select' + (WEBKIT ? '-webkit' : '') + '.png'), fullPage: true });
  });

  const pick = async ids => { if (await page.$eval('#bulk-clear', e => !e.disabled)) await tap('#bulk-clear'); for (const id of ids) await tap('.tx-row[data-id="' + id + '"]'); await tap('#bulk-actions'); await page.waitForSelector('#bulk-act-sum'); };
  await step('B3. カテゴリーの一括変更（支出だけ）と、直前の一括変更を元に戻す', async () => {
    await pick(['h1', 'j1']);
    await tap('#bulk-cat'); await page.waitForSelector('#bulk-cat-exp');
    await tap('#bulk-cat-exp [data-v="交通費"]'); await tap('#bulk-ok');
    await page.waitForTimeout(300);
    assert.strictEqual((await tx(page, 'h1')).cat, '交通費'); assert.strictEqual((await tx(page, 'j1')).cat, '交通費');
    await page.waitForSelector('#bulk-undo'); await tap('#bulk-undo'); await page.waitForTimeout(300);
    assert.strictEqual((await tx(page, 'h1')).cat, ''); assert.strictEqual((await tx(page, 'j1')).cat, '食費');
  });

  await step('B4. 負担区分の一括変更: 申請済みの立替は変えない。立替にすると「未申請」になる', async () => {
    await pick(['j1', 'j2']);
    await tap('#bulk-burden'); await page.waitForSelector('#bulk-burden-v');
    await tap('#bulk-burden-v [data-v="adv_company"]'); await tap('#bulk-ok'); await page.waitForTimeout(300);
    const j1 = await tx(page, 'j1'), j2 = await tx(page, 'j2');
    assert.strictEqual(j1.burden, 'adv_company'); assert.deepStrictEqual(j1.settle, { status: 'unfiled' });
    assert.strictEqual(j2.settle.status, 'filed'); assert.strictEqual(j2.settle.batchId, 'B0');
  });

  await step('B5. 支払い方法・カードの一括変更（カード以外にするとカードの指定を外す）', async () => {
    await pick(['j1']);
    await tap('#bulk-method'); await page.waitForSelector('#bulk-method-v');
    await tap('#bulk-method-v [data-v="楽天テスト"]'); await tap('#bulk-card-v [data-v="cd1"]'); await tap('#bulk-ok'); await page.waitForTimeout(300);
    let j1 = await tx(page, 'j1'); assert.strictEqual(j1.method, '楽天テスト'); assert.strictEqual(j1.card, 'cd1');
    await pick(['j1']);
    await tap('#bulk-method'); await page.waitForSelector('#bulk-method-v');
    await tap('#bulk-method-v [data-v="現金"]'); await tap('#bulk-ok'); await page.waitForTimeout(300);
    j1 = await tx(page, 'j1'); assert.strictEqual(j1.method, '現金'); assert.ok(!j1.card, 'カードの指定が残った');
  });

  await step('B6. 遠征・プロジェクトの一括設定', async () => {
    await pick(['h1', 'h2', 'h3']);
    await tap('#bulk-assign'); await page.waitForSelector('#bulk-trip-v');
    await tap('#bulk-trip-v [data-v="T1"]'); await tap('#bulk-proj-v [data-v="P1"]'); await tap('#bulk-ok'); await page.waitForTimeout(300);
    for (const id of ['h1', 'h2', 'h3']) { const t = await tx(page, id); assert.strictEqual(t.tripId, 'T1'); assert.strictEqual(t.projId, 'P1'); }
  });

  await step('B7. 為替レートの一括取得: 利用日のレートで円換算（カード請求額は確定しない）', async () => {
    await pick(['h3', 'j1']);
    assert.ok(/1件/.test(await page.textContent('#bulk-fx')), await page.textContent('#bulk-fx'));
    await tap('#bulk-fx');
    await page.waitForFunction(() => !Store.st.tx.get('h3').rateMissing, null, { timeout: 8000 });
    const h3 = await tx(page, 'h3');
    assert.strictEqual(h3.rate, 19.6); assert.strictEqual(h3.jpy, 245); assert.ok(!h3.billed); assert.ok(!h3.fxSource.provisional);
    assert.ok(!/円換算未確定/.test(await page.$eval('.tx-row[data-id="h3"] .tx-right', e => e.textContent)));
  });

  await step('B8. 選んだ取引の領収書を ChatGPT でまとめて読み取り: 既存の取引の空欄だけ補完し、新しい取引を作らない', async () => {
    await page.evaluate(() => AI.setCfg({ mode: 'chatgpt' }));
    const before = await page.evaluate(() => Store.txs().length);
    await pick(['h1', 'h2', 'h3']);
    assert.ok(/領収書 2枚/.test(await page.textContent('#bulk-gpt')), await page.textContent('#bulk-gpt'));
    await tap('#bulk-gpt');
    await okDlg(page); // 読み取りの確認
    await okDlg(page); // ChatGPT への送信の同意
    await page.waitForSelector('#gpt-run #gpt-prompt', { state: 'attached', timeout: 20000 });
    const run = await page.evaluate(() => AI.getRun());
    assert.deepStrictEqual(run.rcIds.slice().sort(), ['rcH1', 'rcH2']); assert.deepStrictEqual(run.fill.slice().sort(), ['rcH1', 'rcH2']);
    const b = await page.evaluate(() => AI.runState(AI.getRun()).cur);
    const ans = { batch: b.id, receipts: b.items.map(x => ({ label: x.label, is_receipt: true, date: '2026-11-20', date_certain: true, time: null,
      total: x.rcId === 'rcH1' ? 55.5 : 42, currency: 'HKD', tax: null, tax_rate: null, payee: x.rcId === 'rcH1' ? 'Tim Ho Wan (Sham Shui Po)' : 'Tim Ho Wan', payment_method: 'credit_card', category: '食費', description: null, receipt_number: null, invoice_reg_no: null, notes: null })) };
    await tap('#gpt-goto-import'); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', JSON.stringify(ans)); await tap('#gpt-import');
    await page.waitForSelector('#gpt-review', { timeout: 15000 });
    await tap('#gpt-review'); await page.waitForSelector('#ai-review');
    const fillRows = await page.$$eval('.ai-row.ai-fill', els => els.map(e => ({ tx: e.dataset.tx, text: e.textContent })));
    // 食い違いのある h1 だけが「要確認」として表示され、空欄の補完だけの h2 は確認不要としてまとめられる
    assert.deepStrictEqual(fillRows.map(r => r.tx), ['h1'], JSON.stringify(fillRows));
    assert.ok(/手入力の値とAIの結果が違います/.test(fillRows.find(r => r.tx === 'h1').text), '食い違いがまとめて表示されない');
    await tap('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(() => ({ n: Store.txs().length, h1: Store.st.tx.get('h1'), h2: Store.st.tx.get('h2') }));
    assert.strictEqual(r.n, before, '新しい取引が作られた');
    assert.strictEqual(r.h1.cat, '食費', '空欄のカテゴリーが補完されない');
    assert.ok(r.h1.payee.startsWith('添好運'), '手入力の店名を上書きした: ' + r.h1.payee);
    assert.strictEqual(r.h2.amount, 42, '空欄の金額が補完されない');
    assert.ok(!r.h1.billed && !r.h2.billed && r.h1.rateMissing, 'カード請求額・円換算を AI で確定した');
    await closeSheets(page); await page.waitForTimeout(300);
  });

  await step('B9. 選んだ取引だけをカード明細と照合: ほかの取引に当たる行は対象外（新規登録しない）。解除すると全体と照合', async () => {
    await closeSheets(page);
    await page.goto(BASE + '#tx'); await page.waitForSelector('#tx-select');
    await page.evaluate(() => { App.period = '2026-11'; App.mode = 'month'; route(true); }); await page.waitForSelector('.tx-row[data-id="h1"]');
    if (!(await page.locator('#bulk-sum').count())) await tap('#tx-select');
    await pick(['h1', 'h2']);
    await tap('#bulk-card');
    await page.waitForSelector('#ci-focus');
    assert.ok(/2件/.test(await page.textContent('#ci-focus')), await page.textContent('#ci-focus'));
    const ST = { batch: 'S-BULK', kind: 'card_statement', card_last4: '4321', lines: [
      { date: '2026-11-20', payee: 'TIM HO WAN SHAM SHUI PO', amount_jpy: 1182, refund: false },
      { date: '2026-11-21', payee: 'LAWSON HK', amount_jpy: 2500, refund: false },
      { date: '2026-11-22', payee: 'MANNINGS', amount_jpy: 640, foreign_amount: 32, currency: 'HKD', refund: false },
    ] };
    await tap('#ci-json'); await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', JSON.stringify(ST)); await tap('#ci-ai-import');
    await page.waitForSelector('#ci-sum');
    const res = await page.evaluate(() => CardUI.imp.results.map(r => ({ status: r.status, best: r.best, cands: r.cands.map(c => c.id) })));
    assert.strictEqual(res[0].best, 'h1', '逆算レートで h1（55.50 HKD）が最有力にならない: ' + JSON.stringify(res));
    assert.ok(res[0].cands.every(id => ['h1', 'h2'].includes(id)), '選んでいない取引が候補に入った');
    assert.strictEqual(res[1].status, 'outside', '選んでいない取引に当たる行: ' + JSON.stringify(res[1]));
    assert.strictEqual(res[2].status, 'none');
    assert.ok(!(await tx(page, 'h1')).billed, '本人が確定する前に請求額を反映した');
    await tap('#ci-focus-clear'); await page.waitForTimeout(300);
    const res2 = await page.evaluate(() => CardUI.imp.results.map(r => ({ status: r.status, cands: r.cands.map(c => c.id) })));
    assert.ok(res2[1].cands.includes('k1'), '解除後に全体と照合されない: ' + JSON.stringify(res2[1]));
    assert.strictEqual(await page.locator('#ci-focus').count(), 0);
    await page.evaluate(() => { CardUI.imp = null; localStorage.removeItem('kh_card_session'); });
  });

  await step('B10. 経費精算（未申請・申請済み）・確定申告・カード請求額の照合状況の一覧からも「まとめて操作」を開ける', async () => {
    await page.goto(BASE + '#settle'); await page.waitForSelector('#pick-j1');
    await page.check('#pick-j1');
    await tap('#settle-bulk'); await page.waitForSelector('#bulk-act-sum');
    assert.ok(/1件/.test(await page.textContent('#bulk-act-sum')));
    await closeSheets(page); await page.waitForTimeout(300);
    await page.evaluate(() => { const t = Store.st.tx.get('h3'); Store.put('tx', Object.assign({}, t, { tax: 'review' })); });
    await page.goto(BASE + '#tax'); await page.waitForSelector('#tax-bulk');
    await page.locator('.pick-row .chk').first().check();
    await tap('#tax-bulk'); await page.waitForSelector('#bulk-act-sum');
    await closeSheets(page);
    // v2.10.0: 申請済みの申請（まとめ）と、カード請求額画面の照合状況の一覧からも
    await page.evaluate(() => {
      const t = Store.st.tx.get('j1');
      Store.put('misc', { id: 'bT', _t: 'batch', title: 'テスト申請', target: t.burden, txIds: ['j1'], filedDate: '2026-11-30', status: 'filed' });
      Store.put('tx', Object.assign({}, t, { settle: { status: 'filed', batchId: 'bT' } }));
      Store.put('tx', { id: 'ub1', kind: 'exp', date: '2026-11-20', payee: 'Unbilled Cafe', amount: 12, cur: 'EUR', rate: 160, jpy: 1920, method: 'クレジットカード', burden: 'self', cat: '食費', receiptIds: [], created: nowIso() });
    });
    await page.goto(BASE + '#settle'); await page.waitForSelector('#settle-target');
    await page.evaluate(() => { V.settle.tab = 'filed'; V.settle.target = Store.st.tx.get('j1').burden; route(true); });
    await page.waitForSelector('#batch-bulk-bT');
    await tap('#batch-bulk-bT'); await page.waitForSelector('#bulk-act-sum');
    assert.ok(/1件/.test(await page.textContent('#bulk-act-sum')));
    await closeSheets(page);
    await page.goto(BASE + '#card'); await page.waitForSelector('#cm-tab');
    await page.evaluate(() => { CardUI.tab = 'unbilled'; route(true); });
    await page.waitForSelector('#cm-bulk-unbilled');
    await tap('#cm-bulk-unbilled'); await page.waitForSelector('#bulk-act-sum');
    assert.ok(await page.$('#bulk-fx'), '為替レートの取得がメニューに無い');
    await closeSheets(page);
  });

  await step('B11. 画面エラーが発生していない', async () => {
    assert.deepStrictEqual(errors, []);
  });

  await ctx.close(); serverProc.kill();
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n=== 結果 ===\n' + (results.length - fails.length) + '/' + results.length + ' PASS');
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
