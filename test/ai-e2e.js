/* AI読み取り（ChatGPT半自動・Claude API自動）の E2E テスト。実ブラウザ（Chromium）で実際の画面を操作する。
   Claude API の中継サーバーは本物を使わず、ブラウザの通信を横取りして応答を再現する（費用は発生しない）。
   実行: node test/ai-e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.AI_E2E_PORT || 8768, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const PROXY = 'https://proxy.keihi-test.example';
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
async function launch(name) {
  const dir = path.join(OUT, 'profile-' + name);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 420, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('    [pageerror]', e.message));
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  return { ctx, page };
}
async function closeSheets(page) { await page.evaluate(() => Sheet.closeAll()); }

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();

  // ---------------- ChatGPT Plus 半自動 ----------------
  await step('22. ChatGPT半自動: 未処理の領収書をまとめて番号付きで送り、回答を貼り付けると元の画像に自動で対応づけて一括登録できる', async () => {
    const { ctx, page } = await launch('ai-chatgpt');
    // 設定画面で読み取り方法を「ChatGPT Plus（半自動）」にし、送信に同意する
    await page.goto(BASE + '#config'); await page.waitForSelector('#ai-mode');
    await page.locator('#ai-mode .pick-btn', { hasText: 'ChatGPT Plus' }).click();
    await page.check('#ai-consent-gpt');
    // 領収書2枚を写真から追加（まとめて取り込むと「未処理」にたまる）
    const f1 = await makePng(ctx, 'ChatGPT test receipt A 1,980', 'gpt_a.png');
    const f2 = await makePng(ctx, 'ChatGPT test receipt B 25.50', 'gpt_b.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await chooser.setFiles([f1, f2]);
    await page.waitForFunction(() => Store.rcs().length === 2, null, { timeout: 15000 });
    await page.goto(BASE + '#home'); await page.goto(BASE + '#receipts');
    await page.waitForSelector('#ai-gpt-start:not([disabled])', { timeout: 10000 });
    await page.click('#ai-gpt-start');
    await page.waitForSelector('#gpt-send', { timeout: 20000 });
    const batch = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_ai_batches')).pop());
    assert.strictEqual(batch.items.length, 2, 'バッチに2枚含まれていない');
    const prompt = await page.textContent('#gpt-prompt');
    assert.ok(prompt.includes(batch.id) && prompt.includes('R1') && prompt.includes('撮影日や今日の日付で補完しない'), '指示文が正しく自動生成されていない');
    // 番号付きの画像（写し）が作れること（共有メニューが無い環境では保存ボタン）
    assert.ok(await page.locator('#gpt-download').count(), '画像の保存ボタンがない');
    await page.click('#gpt-goto-import');
    await page.waitForSelector('#gpt-answer');
    // ChatGPT の回答（説明文・コードブロック付き）を貼り付けて取り込む
    const answer = '読み取り結果です。\n```json\n' + JSON.stringify({ batch: batch.id, receipts: [
      { label: 'R1', is_receipt: true, date: '2026-11-20', date_certain: true, total: 1980, currency: 'JPY', tax: 180, payee: '見本食堂', payment_method: 'cash', category: '食費', description: '昼食', receipt_number: null, invoice_reg_no: null, notes: null },
      { label: 'R2', is_receipt: true, date: null, date_certain: false, total: 25.5, currency: 'USD', tax: null, payee: 'Sample Taxi', payment_method: 'card', category: '交通費', description: 'タクシー', receipt_number: null, invoice_reg_no: null, notes: '日付が判読できません' },
    ] }) + '\n```';
    await page.fill('#gpt-answer', answer);
    await page.click('#gpt-import');
    await page.waitForSelector('#ai-review .ai-row', { timeout: 10000 });
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 2);
    // 日付が読めなかった2件目は、日付を入れるまで登録対象にならない（撮影日を使わない）
    const row2 = page.locator('#ai-review .ai-row').nth(1);
    assert.ok(await row2.locator('.ai-check').isDisabled(), '日付不明の行が登録できる状態になっている');
    await row2.locator('input[type=date]').fill('2026-11-21');
    await row2.locator('input[type=date]').dispatchEvent('change');
    await page.waitForFunction(() => !document.querySelectorAll('#ai-review .ai-row')[1].querySelector('.ai-check').disabled);
    await page.locator('#ai-review .ai-row').nth(1).locator('.ai-check').check();
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().length === 2, null, { timeout: 15000 });
    const txs = await page.evaluate(() => Store.txs().map(t => ({ amount: t.amount, cur: t.cur, date: t.date, payee: t.payee, cat: t.cat, method: t.method, rc: t.receiptIds[0], linked: Store.st.rc.get(t.receiptIds[0]).txId === t.id })));
    const a = txs.find(t => t.amount === 1980), b = txs.find(t => t.amount === 25.5);
    assert.ok(a && a.cur === 'JPY' && a.date === '2026-11-20' && a.payee === '見本食堂' && a.cat === '食費' && a.method === '現金' && a.linked, '1件目の登録内容が違う: ' + JSON.stringify(a));
    assert.ok(b && b.cur === 'USD' && b.date === '2026-11-21' && b.method === 'クレジットカード' && b.linked, '2件目の登録内容が違う: ' + JSON.stringify(b));
    assert.notStrictEqual(a.rc, b.rc, '同じ画像に2件が紐付いている');
    await ctx.close();
  });

  // ---------------- Claude API 自動（中継サーバー経由） ----------------
  await step('23. Claude API: 設定・接続確認 → オンラインでは撮影するだけで自動入力、オフライン分は復帰後に確認してまとめて読み取り・一括登録できる。APIキーはブラウザに無い', async () => {
    const { ctx, page } = await launch('ai-api');
    const calls = [];
    await ctx.route(PROXY + '/**', async route => {
      const req = route.request();
      const cors = { 'access-control-allow-origin': 'http://localhost:' + PORT, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      calls.push({ url: req.url(), auth: req.headers()['authorization'], body: req.postData() ? JSON.parse(req.postData()) : null });
      if (req.headers()['authorization'] !== 'Bearer test-token') return route.fulfill({ status: 401, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized', message: 'アクセストークンが正しくありません' }) });
      if (req.url().endsWith('/v1/status')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ ok: true, problems: [], model: 'claude-haiku-5-5', modelName: 'Claude Haiku 5.5', budgetUsd: 1, spentUsd: 0.0123, monthReceipts: 15, todayReceipts: 0, dailyMax: 200 }) });
      const body = JSON.parse(req.postData()), k = calls.filter(c => c.body).length;
      const receipts = body.items.map((it, i) => ({ label: it.label, is_receipt: true, date: '2026-11-' + String(10 + k + i).padStart(2, '0'), date_certain: true, total: 1000 + k * 100 + i, currency: 'JPY', tax: null, payee: 'API見本店' + k, payment_method: 'emoney', category: '交通費', description: null, receipt_number: null, invoice_reg_no: null, notes: null }));
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ receipts, model: 'claude-haiku-5-5', costUsd: 0.0008, spentUsd: 0.0131, budgetUsd: 1 }) });
    });
    await page.goto(BASE + '#config'); await page.waitForSelector('#ai-mode');
    await page.locator('#ai-mode .pick-btn', { hasText: 'Claude API' }).click();
    await page.fill('#ai-proxy-url', PROXY);
    await page.fill('#ai-token', 'test-token');
    await page.check('#ai-consent-api');
    await page.click('#ai-save');
    await page.click('#ai-test');
    await page.waitForFunction(() => /接続できました/.test(document.querySelector('#ai-status').textContent), null, { timeout: 10000 });
    assert.ok(/上限 \$1/.test(await page.textContent('#ai-status')), '利用額・上限が表示されていない');
    // ブラウザ側に Anthropic の APIキーが存在しないこと（保存されているのは中継サーバー用のトークンのみ）
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!/sk-ant-/.test(stored), 'ブラウザに APIキーらしき値が保存されている');

    // オンラインで撮影 → AIが読み取り、入力フォームに自動入力される
    const f1 = await makePng(ctx, 'API online receipt 1,100', 'api_a.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [ch1] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await ch1.setFiles(f1);
    await page.waitForSelector('#f-amount', { timeout: 15000 });
    await page.waitForFunction(() => /AI（Claude）で読み取りました/.test((document.getElementById('ocr-state') || {}).textContent || ''), null, { timeout: 20000 });
    assert.strictEqual(await page.inputValue('#f-amount'), '1100');
    assert.ok((await page.inputValue('#f-payee')).startsWith('API見本店'));
    const sent = calls.find(c => c.body);
    assert.ok(sent && sent.body.items[0].label === 'R1' && sent.body.items[0].mime === 'image/jpeg' && sent.body.items[0].data.length > 100, '画像が送られていない');
    assert.ok(sent.body.context.categories.includes('交通費'), 'カテゴリー一覧が送られていない');
    await page.click('#tx-save');
    await page.waitForFunction(() => Store.txs().length === 1, null, { timeout: 10000 });

    // オフラインで撮影 → 画像は保存され、AIには送らない
    await ctx.setOffline(true);
    const nCalls = calls.length;
    const f2 = await makePng(ctx, 'API offline receipt 2,200', 'api_b.png');
    const f3 = await makePng(ctx, 'API offline receipt 3,300', 'api_c.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch2] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch2.setFiles([f2, f3]);
    await page.waitForFunction(() => Store.rcs().length === 3, null, { timeout: 15000 });
    assert.strictEqual(calls.length, nCalls, 'オフラインなのに送信しようとした');
    assert.strictEqual(await page.evaluate(() => AI.pending().length), 2, '未処理として2件たまっていない');
    // オンライン復帰 → 案内が出る → 本人が確認して読み取る → 一括確認 → 一括登録
    await ctx.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForSelector('#ai-banner-pending', { timeout: 10000 });
    assert.ok(/2 件/.test(await page.textContent('#ai-banner-pending')));
    await page.click('#ai-read-pending');
    await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForSelector('#ai-review .ai-row', { timeout: 20000 });
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 2);
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().length === 3, null, { timeout: 15000 });
    const methods = await page.evaluate(() => Store.txs().map(t => t.method));
    assert.ok(methods.filter(m => m === '電子決済').length >= 2, '支払い方法（電子決済）が反映されていない');
    assert.strictEqual(await page.evaluate(() => AI.pending().length), 0);
    await ctx.close();
  });

  await step('24. Claude API: 月の上限超過・接続エラー時も画像は失われず未処理に残り、端末内OCRで読み取りを続ける', async () => {
    const { ctx, page } = await launch('ai-api-limit');
    await ctx.route(PROXY + '/**', route => {
      const cors = { 'access-control-allow-origin': 'http://localhost:' + PORT, 'access-control-allow-headers': 'authorization, content-type' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      return route.fulfill({ status: 402, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: 'budget_exceeded', message: '今月の利用上限（1ドル）に達するため読み取りを止めました。画像は端末に保存されています。' }) });
    });
    await page.evaluate(p => AI.setCfg({ mode: 'api', proxyUrl: p, token: 't', consentApi: new Date().toISOString(), autoOnCapture: true }), PROXY);
    const f = await makePng(ctx, 'Budget test receipt 2026/11/05 合計 ¥500', 'api_budget.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await ch.setFiles(f);
    await page.waitForSelector('#f-amount', { timeout: 15000 });
    // AIが使えなくても端末内OCRにフォールバックし、画面が固まらない
    await page.waitForFunction(() => { const t = (document.getElementById('ocr-state') || {}).textContent || ''; return t && !/読み取り中/.test(t); }, null, { timeout: 60000 });
    const rc = await page.evaluate(() => Store.rcs()[0]);
    assert.ok(rc && rc.aiErr && /上限/.test(rc.aiErr), 'AIの失敗理由が記録されていない');
    assert.ok(await page.evaluate(id => Store.imageBlob(Store.st.rc.get(id)).then(b => !!b && b.size > 0), rc.id), '画像が保存されていない');
    await closeSheets(page);
    await ctx.close();
  });

  serverProc.kill();
  console.log('\n=== 結果（AI） ===');
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log(pass + '/' + results.length + ' PASS');
  if (fail.length) { console.log('FAILED:'); fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
