/* 領収書の読み取り方針（2026-12-03 変更）の E2E。実ブラウザ（Chromium）で実際の画面を操作する。
   Q1. 初期設定では端末内OCRを自動実行しない。オフラインでも 金額・通貨・利用日・カテゴリー・負担区分 だけで登録できる（為替レートが無くても保存）
   Q2. 金額も入力せず「画像だけ保存」できる（取引は作らず「未処理」に残る）
   Q3. オンライン復帰後、未処理と「登録済みで空欄あり」を一覧から選び、ChatGPT にまとめて送る → 回答を取り込むと、
       未登録分は新規登録、登録済み分は空欄だけ補完（手入力の金額は変えず、食い違いは知らせる）。確認不要の行は省略。同じ回答の二重取り込みは拒否
   Q4. 実際の確認結果との一致（読み取り精度）を記録し、設定画面に表示する
   Q5. 設定で端末内OCRをオンにすると、撮影後に自動で読み取る（任意の補助機能として残す）
   Q7. 同じ領収書を2回撮った画像が一緒に読み取られたら知らせる（CHANGELOG 110） / Q8. 前に入力したレートは「暫定」として保存する（111）
   実行: node test/quick-e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.QUICK_E2E_PORT || 8792, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 12).join('\n     ')); }
}
async function makePng(ctx, text, file) {
  const p = await ctx.newPage();
  await p.setContent('<body style="font:28px sans-serif;padding:30px;background:#fff">' + text + '</body>');
  const f = path.join(OUT, file);
  await p.screenshot({ path: f }); await p.close();
  return f;
}
const tap = (page, grid, label) => page.locator('#' + grid + ' .pick-btn[data-v]', { hasText: label }).first().click();

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile-quick');
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  let fxDown = true; // 為替APIは「取得できない」状態から始める
  await ctx.route(/frankfurter/, route => fxDown ? route.abort() : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ amount: 1, base: 'EUR', date: '2026-11-27', rates: { JPY: 160 } }) }));
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
  await page.evaluate(() => navigator.serviceWorker.ready).catch(() => {});
  const fa = await makePng(ctx, 'CAFE RECEIPT TOTAL 28,50 EUR', 'quick_a.png');
  const fb = await makePng(ctx, 'HK RECEIPT TOTAL HK$1,280.00', 'quick_b.png');
  const shoot = async f => {
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await chooser.setFiles([f]);
    await page.waitForSelector('#tx-form', { timeout: 15000 });
  };

  await step('Q1. 初期設定では端末内OCRを自動実行せず、オフラインでも 金額・通貨・利用日・カテゴリー・負担区分 だけで登録できる（支払先は空欄・為替レート未確定のまま保存）', async () => {
    assert.strictEqual(await page.evaluate(() => AI.cfg().deviceOcr), false, '端末内OCRの自動実行が初期設定でオンになっている');
    await ctx.setOffline(true);
    await shoot(fa);
    await page.waitForFunction(() => /金額・通貨・利用日・カテゴリー・負担区分だけで登録できます/.test(document.getElementById('ocr-state').textContent), null, { timeout: 10000 });
    await page.waitForTimeout(1500);
    assert.strictEqual(await page.evaluate(() => { const r = Store.rcs()[0]; return !!(r.ocr || r.ocrErr); }), false, '端末内OCRが自動で実行された');
    assert.ok(await page.locator('#tx-image-only').count(), '「画像だけ保存」ボタンがない');
    // 撮影直後の「読み取り方法」：オフラインでは 手入力・画像だけ保存 が先頭、ChatGPT は使えない表示
    assert.deepStrictEqual(await page.$$eval('#read-choice .choice-btn', bs => bs.map(b => b.dataset.k)), ['manual', 'image', 'gpt', 'api']);
    assert.ok(await page.locator('#rc-choice-gpt').isDisabled(), 'オフラインなのに ChatGPT が押せる');
    await page.fill('#f-amount', '28,50');
    await tap(page, 'f-cur', 'EUR');
    await page.fill('#f-date', '2026-11-27');
    await tap(page, 'f-cat', '交通費');
    await page.locator('#f-burden button', { hasText: '他団体立替' }).click();
    await page.click('#tx-save');
    await page.waitForFunction(() => Store.txs().length === 1, null, { timeout: 10000 });
    const t = await page.evaluate(() => { const t = Store.txs()[0]; return { amount: t.amount, cur: t.cur, date: t.date, cat: t.cat, burden: t.burden, payee: t.payee, rateMissing: !!t.rateMissing, rc: Store.st.rc.get(t.receiptIds[0]).txId === t.id }; });
    assert.deepStrictEqual(t, { amount: 28.5, cur: 'EUR', date: '2026-11-27', cat: '交通費', burden: 'adv_other', payee: '', rateMissing: true, rc: true });
  });

  await step('Q2. 金額も入力せずに「画像だけ保存」できる（取引は作らず、領収書は「未処理」に残る）', async () => {
    await shoot(fb);
    await page.click('#tx-image-only');
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => ({ txs: Store.txs().length, rcs: Store.rcs().length, pending: AI.pending().length, sheet: !!document.getElementById('tx-form') }));
    assert.deepStrictEqual(r, { txs: 1, rcs: 2, pending: 1, sheet: false });
    await ctx.setOffline(false);
  });

  let answer;
  await step('Q3. 復帰後、未処理と「登録済みで支払先が空欄」の領収書を選んで ChatGPT に送り、回答を取り込むと、未登録は新規登録・登録済みは空欄だけ補完（手入力の金額は変えない）。二重取り込みは拒否', async () => {
    fxDown = false;
    await page.goto(BASE + '#home'); await page.goto(BASE + '#receipts');
    await page.waitForSelector('#ai-pick-open', { timeout: 10000 });
    assert.ok(/2件/.test(await page.textContent('#ai-pick-open')), '未処理・補完の件数が違う: ' + await page.textContent('#ai-pick-open'));
    await page.click('#ai-pick-open');
    await page.waitForSelector('#ai-picker');
    assert.strictEqual(await page.locator('#ai-picker .ai-pick-chk').count(), 2);
    assert.ok(/登録済み・支払先などが空欄/.test(await page.textContent('#ai-picker')));
    await page.click('#ai-pick-gpt');
    await page.click('#dlg-ok'); // ChatGPT への送信の同意（初回のみ）
    await page.waitForSelector('#gpt-run #gpt-prompt', { state: 'attached', timeout: 20000 });
    const batch = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_ai_batches')).pop());
    assert.strictEqual(batch.items.length, 2);
    const ids = await page.evaluate(() => ({ linked: Store.txs()[0].receiptIds[0], free: AI.pending()[0].id }));
    const lab = id => batch.items.find(x => x.rcId === id).label;
    answer = '```json\n' + JSON.stringify({ batch: batch.id, receipts: [
      { label: lab(ids.free), is_receipt: true, date: '2026-11-28', date_certain: true, time: '19:05', total: 1280, currency: 'HKD', tax: null, tax_rate: null, payee: '翠華餐廳', payment_method: 'unknown', category: '食費', description: '夕食', receipt_number: null, invoice_reg_no: null, notes: null },
      { label: lab(ids.linked), is_receipt: true, date: '2026-11-27', date_certain: true, time: '12:10', total: 30, currency: 'EUR', tax: 2.73, tax_rate: 10, payee: 'Café de Flore', payment_method: 'card', category: '食費', description: '昼食', receipt_number: null, invoice_reg_no: null, notes: null },
    ] }) + '\n```';
    await page.click('#gpt-goto-import'); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', answer); await page.click('#gpt-import');
    await page.waitForSelector('#gpt-review', { timeout: 10000 }); await page.click('#gpt-review');
    await page.waitForSelector('#ai-review', { timeout: 10000 });
    // 確認が必要な行（手入力と食い違いのある補完）だけ表示され、問題のない行は省略される
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 1, '確認不要の行まで表示されている');
    assert.ok(await page.locator('#ai-review .ai-fill').count(), '補完の行がない');
    const fillText = await page.textContent('#ai-review .ai-fill');
    assert.ok(/支払先: Café de Flore/.test(fillText) && /手入力のまま変更しません/.test(fillText) && /金額/.test(fillText), '補完の案・食い違いの表示が違う: ' + fillText);
    assert.ok(await page.locator('#ai-hidden-ok').count(), '省略した行の案内がない');
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().length === 2, null, { timeout: 15000 });
    const r = await page.evaluate(ids => { const t1 = Store.st.tx.get(Store.st.rc.get(ids.linked).txId), t2 = Store.st.tx.get(Store.st.rc.get(ids.free).txId);
      return { t1: [t1.amount, t1.cur, t1.payee, t1.method, t1.desc, t1.time, t1.date, t1.burden], t2: t2 && [t2.amount, t2.cur, t2.payee, t2.date, t2.cat, t2.method] }; }, ids);
    assert.deepStrictEqual(r.t1, [28.5, 'EUR', 'Café de Flore', 'クレジットカード', '昼食', '12:10', '2026-11-27', 'adv_other'], '補完の結果が違う（手入力の値が変わった等）');
    assert.deepStrictEqual(r.t2, [1280, 'HKD', '翠華餐廳', '2026-11-28', '食費', ''], '新規登録の内容が違う（支払い方法は推測しない）');
    // 同じ回答をもう一度取り込んでも二重登録しない
    await page.evaluate(() => Sheet.closeAll());
    const again = await page.evaluate(a => AI.importChatgpt(a), answer);
    assert.ok(!again.ok && /取り込み済み/.test(again.error), '二重取り込みが拒否されない');
    assert.strictEqual(await page.evaluate(() => Store.txs().length), 2);
    assert.strictEqual(await page.evaluate(() => AI.readyForFill().length + AI.readyForReview().length + AI.fillCandidates().length), 0, '処理済みの領収書が「確認待ち」に残っている');
  });

  await step('Q4. 実際の確認結果とAIの結果の一致（金額・利用日・店舗名・通貨）を記録し、設定画面に通貨別の精度を表示する', async () => {
    const chk = await page.evaluate(() => Store.rcs().filter(r => r.ai && r.ai.check).map(r => ({ cur: r.ai.check.txCur, amount: r.ai.check.amount, date: r.ai.check.date, payee: r.ai.check.payee })).sort((a, b) => a.cur.localeCompare(b.cur)));
    assert.deepStrictEqual(chk, [{ cur: 'EUR', amount: false, date: true, payee: undefined }, { cur: 'HKD', amount: true, date: true, payee: true }]);
    await page.goto(BASE + '#config'); await page.waitForSelector('#ai-accuracy');
    const txt = await page.textContent('#ai-accuracy');
    assert.ok(/ChatGPT（全体） 2枚/.test(txt) && /ChatGPT・HKD 1枚/.test(txt) && /50%（1\/2）/.test(txt), '精度の表示が違う: ' + txt);
  });

  await step('Q5. 設定で端末内OCRをオンにすると、撮影後に自動で読み取る（任意の補助機能）', async () => {
    await page.check('#ai-device-ocr');
    assert.strictEqual(await page.evaluate(() => AI.cfg().deviceOcr), true);
    const fc = await makePng(ctx, 'SHOP 2026/11/29 TOTAL ¥1,500', 'quick_c.png');
    await shoot(fc);
    await page.waitForFunction(() => { const t = (document.getElementById('ocr-state') || {}).textContent || ''; return /読み取り結果を入力しました|読み取れた項目がありませんでした|自動読み取りはできませんでした/.test(t); }, null, { timeout: 90000 });
    assert.ok(await page.evaluate(() => Store.rcs().some(r => r.ocr && r.ocr.via !== 'chatgpt')), '端末内OCRが実行されていない');
  });

  await step('Q6. 新規支出画面から直接 ChatGPT で読み取れる（API 未設定なら ChatGPT が先頭。「AI自動読み取り」を押しても ChatGPT を案内し、結果はその画面に入力される）', async () => {
    await page.evaluate(() => { Sheet.closeAll(); AI.setCfg({ deviceOcr: false }); });
    const fd = await makePng(ctx, 'TAIPEI RECEIPT NT$ 450', 'quick_d.png');
    await shoot(fd);
    assert.deepStrictEqual(await page.$$eval('#read-choice .choice-btn', bs => bs.map(b => b.dataset.k)), ['gpt', 'manual', 'image', 'api'], 'API 未設定のオンラインで ChatGPT が先頭でない');
    assert.ok(/primary/.test(await page.getAttribute('#rc-choice-gpt', 'class')));
    // 未設定の「AI自動読み取り（API）」を押してもエラーにせず、ChatGPT を案内する
    await page.click('#rc-choice-api');
    await page.waitForSelector('.dlg');
    assert.ok(/まだ設定されていません/.test(await page.textContent('.dlg')));
    await page.click('#dlg-ok');
    await page.waitForSelector('#gpt-send', { timeout: 20000 });
    const batch = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_ai_batches')).pop());
    assert.strictEqual(batch.items.length, 1, '入力中の領収書1枚だけを送っていない');
    await page.click('#gpt-goto-import'); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', JSON.stringify({ batch: batch.id, receipts: [{ label: 'R1', is_receipt: true, date: '2026-11-30', date_certain: true, time: null, total: 450, currency: 'TWD', tax: null, tax_rate: null, payee: '鼎泰豐', payment_method: 'cash', category: '交通費', description: null, receipt_number: null, invoice_reg_no: null, notes: null }] }));
    await page.click('#gpt-import');
    await page.waitForFunction(() => document.getElementById('f-payee') && document.getElementById('f-payee').value === '鼎泰豐', null, { timeout: 10000 });
    assert.strictEqual(await page.locator('#ai-review').count(), 0, '確認画面に移動した（入力画面に直接入れる）');
    assert.deepStrictEqual(await page.evaluate(() => [document.getElementById('f-amount').value, document.getElementById('f-cur').value, document.getElementById('f-date').value, document.getElementById('f-method').value]), ['450', 'TWD', '2026-11-30', '現金']);
    const n0 = await page.evaluate(() => Store.txs().length);
    await page.click('#tx-save');
    await page.waitForFunction(n => Store.txs().length === n + 1, n0, { timeout: 10000 });
    assert.ok(await page.evaluate(() => Store.txs().some(t => t.payee === '鼎泰豐' && t.amount === 450 && t.cur === 'TWD')));
  });

  await step('Q7. 同じ領収書を2回撮った画像が一緒に読み取られたら、どちらの行も「要確認」にして知らせる。片方のチェックを外すと1件だけ登録され、残りは登録済みの重複として知らせる', async () => {
    await page.evaluate(() => { Sheet.closeAll(); const f = (payee, amount) => ({ date: '2026-12-01', dateConfident: true, amount, cur: 'JPY', payee, cat: '交通費' });
      const at = nowIso(), mk = (id, x) => Store.put('rc', { id, name: id, status: 'pending', created: at, ai: { at, via: 'chatgpt', isReceipt: true, fields: x } });
      mk('rtwice1', f('東京メトロ', 210)); mk('rtwice2', f('東京メトロ', 210)); mk('ronce', f('都営バス', 210)); });
    const n0 = await page.evaluate(() => { const n = Store.txs().length; AI.openReview(['rtwice1', 'rtwice2', 'ronce']); return n; });
    await page.waitForSelector('#ai-review');
    assert.deepStrictEqual(await page.$$eval('#ai-review .ai-row', r => r.map(x => x.dataset.rc)), ['rtwice1', 'rtwice2'], '同じ領収書の2行だけが要確認になっていない');
    assert.ok(/同じ行がほかにもあります/.test(await page.textContent('#ai-review .ai-row')));
    await page.locator('#ai-review .ai-row[data-rc=rtwice2] .ai-check').uncheck();
    await page.click('#ai-register');
    await page.waitForFunction(n => Store.txs().length === n + 2, n0, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelectorAll('#ai-review .ai-row').length === 1 && /登録済みです（重複の可能性）/.test(document.querySelector('#ai-review .ai-row').textContent), null, { timeout: 5000 });
  });

  await step('Q8. レートを取得できない通貨で、前に入力した値を使ったときは「暫定」として保存する（手入力で確定したレートにしない）', async () => {
    fxDown = true;
    await page.evaluate(() => { Sheet.closeAll(); localStorage.removeItem('kh_fx_cache_v1'); Store.saveSettings({ rates: Object.assign({}, Store.st.settings.rates, { TWD: 4.8 }) }); openTxForm('exp'); });
    await page.waitForSelector('#tx-form');
    await page.fill('#f-amount', '100'); await tap(page, 'f-cur', 'TWD'); await page.fill('#f-date', '2026-12-02'); await tap(page, 'f-cat', '交通費');
    await page.waitForFunction(() => document.getElementById('f-rate').value === '4.8', null, { timeout: 10000 });
    await page.fill('#f-payee', 'RATE TEST'); await page.click('#tx-save');
    await page.waitForFunction(() => Store.txs().some(t => t.payee === 'RATE TEST'), null, { timeout: 10000 });
    const t = await page.evaluate(() => { const t = Store.txs().find(t => t.payee === 'RATE TEST'); return [t.jpy, t.fxSource.src, t.fxSource.provisional, Fin.jpyStatus(t), BulkOps.fxTargets([t]).targets.length]; });
    assert.deepStrictEqual(t, [480, '前回の入力値', true, 'provisional', 1]);
  });

  assert.deepStrictEqual(errors, [], '画面エラー: ' + errors.join(' / '));
  await ctx.close(); serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（読み取り方針・簡単登録） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
