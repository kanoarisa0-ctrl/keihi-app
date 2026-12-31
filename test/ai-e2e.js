/* AI読み取り（ChatGPT半自動・Claude API自動）の E2E テスト。実ブラウザ（Chromium）で実際の画面を操作する。
   Claude API の中継サーバーは本物を使わず、ブラウザの通信を横取りして応答を再現する（費用は発生しない）。
   実行: node test/ai-e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert'), http = require('http');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.AI_E2E_PORT || 8768, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
  await require('./send-ok')(ctx);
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
    await page.waitForSelector('#gpt-run #gpt-prompt', { state: 'attached', timeout: 20000 });
    const batch = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_ai_batches')).pop());
    assert.strictEqual(batch.items.length, 2, 'バッチに2枚含まれていない');
    const prompt = await page.textContent('#gpt-prompt');
    assert.ok(prompt.includes(batch.id) && prompt.includes('R1') && prompt.includes('撮影日や今日の日付で補完しない'), '指示文が正しく自動生成されていない');
    // 番号付きの画像（写し）が作れること（共有メニューが無い環境では保存ボタン）
    assert.ok(await page.locator('#gpt-download').count(), '画像の保存ボタンがない');
    await page.click('#gpt-goto-import');
    await page.waitForSelector('#gpt-answer', { state: 'attached' });
    // ChatGPT の回答（説明文・コードブロック付き）を貼り付けて取り込む
    const answer = '読み取り結果です。\n```json\n' + JSON.stringify({ batch: batch.id, receipts: [
      { label: 'R1', is_receipt: true, date: '2026-11-20', date_certain: true, total: 1980, currency: 'JPY', tax: 180, payee: '見本食堂', payment_method: 'cash', category: '食費', description: '昼食', receipt_number: null, invoice_reg_no: null, notes: null },
      { label: 'R2', is_receipt: true, date: null, date_certain: false, total: 25.5, currency: 'USD', tax: null, payee: 'Sample Taxi', payment_method: 'card', category: '交通費', description: 'タクシー', receipt_number: null, invoice_reg_no: null, notes: '日付が判読できません' },
    ] }) + '\n```';
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', answer);
    await page.click('#gpt-import');
    // 一括読み取りの進行画面に戻り、読み取り完了2枚 → 「確認して登録」
    await page.waitForSelector('#gpt-review', { timeout: 10000 });
    assert.strictEqual(await page.textContent('#gpt-prog [data-k=read] b'), '2');
    await page.click('#gpt-review');
    await page.waitForSelector('#ai-review .ai-row', { timeout: 10000 });
    // 初期表示は確認が必要な行だけ（日付が読めなかった2件目）。全件を表示して確認する
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 1, '確認が必要な行だけの表示になっていない');
    await page.uncheck('#ai-only-review');
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 2);
    // 日付が読めなかった2件目は、日付を入れるまで登録対象にならない（撮影日を使わない）
    const row2 = page.locator('#ai-review .ai-row').nth(1);
    assert.ok(await row2.locator('.ai-check').isDisabled(), '日付不明の行が登録できる状態になっている');
    await row2.locator('input[type=date]').fill('2026-11-21');
    await row2.locator('input[type=date]').dispatchEvent('change');
    await page.waitForFunction(() => !document.querySelectorAll('#ai-review .ai-row')[1].querySelector('.ai-check').disabled);
    await page.locator('#ai-review .ai-row').nth(1).locator('.ai-check').check();
    // 選択中の行にまとめて「会社への立替」を設定 → 立替（未申請）として登録される
    await page.click('#ai-bulk-burden');
    await page.locator('#ai-pick .pick-btn', { hasText: '会社への立替' }).click();
    await page.waitForFunction(() => /負担区分: 会社への立替/.test(document.getElementById('ai-review').textContent));
    // 要確認の行だけ表示（AIのメモ付きの2件目が要確認）
    await page.check('#ai-only-review');
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 1, '要確認の絞り込みが効いていない');
    await page.uncheck('#ai-only-review');
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().length === 2, null, { timeout: 15000 });
    const txs = await page.evaluate(() => Store.txs().map(t => ({ amount: t.amount, cur: t.cur, date: t.date, payee: t.payee, cat: t.cat, method: t.method, rc: t.receiptIds[0], linked: Store.st.rc.get(t.receiptIds[0]).txId === t.id })));
    const a = txs.find(t => t.amount === 1980), b = txs.find(t => t.amount === 25.5);
    assert.ok(a && a.cur === 'JPY' && a.date === '2026-11-20' && a.payee === '見本食堂' && a.cat === '食費' && a.method === '現金' && a.linked, '1件目の登録内容が違う: ' + JSON.stringify(a));
    assert.ok(b && b.cur === 'USD' && b.date === '2026-11-21' && b.method === 'クレジットカード' && b.linked, '2件目の登録内容が違う: ' + JSON.stringify(b));
    assert.notStrictEqual(a.rc, b.rc, '同じ画像に2件が紐付いている');
    const adv = await page.evaluate(() => Store.txs().map(t => [t.burden, t.settle && t.settle.status, t.src]));
    assert.ok(adv.every(x => x[0] === 'adv_company' && x[1] === 'unfiled' && x[2] === 'receipt-ai'), 'まとめて設定した負担区分・登録元が反映されていない: ' + JSON.stringify(adv));
    const fxs = await page.evaluate(() => Store.txs().find(t => t.cur === 'USD').fxSource);
    assert.ok(fxs === undefined || fxs.src, '為替の取得元の記録形式が不正');
    await ctx.close();
  });

  // ---------------- Claude API 自動（本物の中継サーバーのコードをローカルで動かす。Claude API だけ偽物） ----------------
  // 中継サーバー（worker/src/index.js）を Node の HTTP サーバーで動かし、パスキー検証・利用上限・本人認証まで本番と同じコードで確認する
  const { handle } = await import('../worker/src/index.js');
  const { Guard } = await import('../worker/src/guard.js');
  const upstreamCalls = [];
  let upstreamDelay = 0, upstreamError = null; // 応答の遅れ（読み取り中の二重送信の確認）・Anthropic 側のエラー（残高不足など）の再現
  const upstream = http.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; });
    req.on('end', async () => {
      const b = JSON.parse(body || '{}'); upstreamCalls.push(b);
      if (upstreamDelay) await new Promise(r => setTimeout(r, upstreamDelay));
      if (upstreamError) { res.writeHead(upstreamError.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(upstreamError.body)); return; }
      const labels = b.messages[0].content.filter(c => c.type === 'text' && /^R\d+$/.test(c.text)).map(c => c.text);
      const k = upstreamCalls.length;
      if (b.output_config && b.output_config.format.schema.properties.lines) { // カード利用明細：1ページ目 A・B、2ページ目 B・C（スクロールの重なり）
        const L = (d, p, a) => ({ date: '2026-11-' + d, post_date: null, payee: p, amount_jpy: a, fee_jpy: null, foreign_amount: null, currency: null, refund: false, card_last4: null });
        const stmtN = upstreamCalls.filter(x => x.output_config && x.output_config.format.schema.properties.lines).length;
        const lines = stmtN % 2 ? [L('03', 'STMT SHOP A', 1200), L('04', 'STMT SHOP B', 3400)] : [L('04', 'STMT SHOP B', 3400), L('05', 'STMT SHOP C', 5600)];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_s' + k, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify({ card_last4: null, lines }) }], stop_reason: 'end_turn', usage: { input_tokens: 4200, output_tokens: 900 } }));
        return;
      }
      const receipts = labels.map((l, i) => ({ label: l, is_receipt: true, date: '2026-11-' + String(10 + k).padStart(2, '0'), date_certain: true, total: 1000 + k * 100 + i, currency: 'JPY', tax: null, payee: 'API見本店' + k, payment_method: 'emoney', category: '交通費', description: null, receipt_number: null, invoice_reg_no: null, notes: null }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_' + k, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify({ batch: null, receipts }) }], stop_reason: 'end_turn', usage: { input_tokens: 3700, output_tokens: 600 } }));
    });
  });
  await new Promise(r => upstream.listen(0, r));
  const SETUP = 'e2e-setup-code-0123456789abcdef';
  function startProxy(over) {
    const env = Object.assign({ ANTHROPIC_API_KEY: 'sk-ant-test-not-real', SETUP_CODE: SETUP, MONTHLY_BUDGET_USD: '1', MODEL: 'claude-haiku-5-5', ALLOWED_ORIGINS: 'http://localhost:' + PORT, RP_ID: 'localhost', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + upstream.address().port }, over || {});
    const store = new Map(), g = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
    env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => g.fetch(new Request(u, i)) }) };
    const srv = http.createServer(async (req, res) => {
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await handle(new Request('http://localhost' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body }), env);
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
    });
    return new Promise(r => srv.listen(0, () => r({ srv, url: 'http://localhost:' + srv.address().port })));
  }
  async function virtualAuthenticator(ctx, page) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  }
  async function setupApi(page, proxyUrl) {
    await page.goto(BASE + '#config'); await page.waitForSelector('#ai-mode');
    await page.locator('#ai-mode .pick-btn', { hasText: 'Claude API' }).click();
    await page.fill('#ai-proxy-url', proxyUrl);
    await page.check('#ai-consent-api');
    await page.click('#ai-save');
  }

  await step('23. Claude API: パスキー（Face ID相当）で本人だけが使える → 撮影するだけで自動入力、オフライン分は復帰後に確認してまとめて読み取り・一括登録。APIキーはブラウザに無い', async () => {
    const proxy = await startProxy();
    const { ctx, page } = await launch('ai-api');
    await virtualAuthenticator(ctx, page);
    await setupApi(page, proxy.url);
    // ログインしていない状態では読み取れない（通常の利用にはログイン不要）
    assert.ok(/未ログイン/.test(await page.textContent('#ai-login-state')));
    // 初回: 登録コード → パスキー登録
    await page.click('#ai-device-register');
    await page.fill('#ai-setup-code', SETUP);
    await page.click('#ai-reg-next');
    await page.waitForSelector('#ai-reg-go:not([hidden])', { timeout: 10000 });
    await page.click('#ai-reg-go');
    await page.waitForFunction(() => AI.loggedIn(), null, { timeout: 15000 });
    await page.waitForFunction(() => /ログイン中/.test(document.getElementById('ai-login-state').textContent), null, { timeout: 10000 });
    await page.click('#ai-test');
    await page.waitForFunction(() => /接続できました/.test(document.querySelector('#ai-status').textContent), null, { timeout: 10000 });
    assert.ok(/上限 \$1/.test(await page.textContent('#ai-status')) && /登録端末 1台/.test(await page.textContent('#ai-status')));
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!/sk-ant-/.test(stored), 'ブラウザに APIキーが保存されている');

    // オンラインで撮影 → AIが読み取り、入力フォームに自動入力される
    const f1 = await makePng(ctx, 'API online receipt 1,100', 'api_a.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [ch1] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await ch1.setFiles(f1);
    await page.waitForSelector('#f-amount', { timeout: 15000 });
    await page.waitForFunction(() => /AI（Claude）で読み取りました/.test((document.getElementById('ocr-state') || {}).textContent || ''), null, { timeout: 30000 });
    assert.strictEqual(await page.inputValue('#f-amount'), '1100');
    const sent = upstreamCalls[0];
    assert.ok(sent.messages[0].content.some(c => c.type === 'image'), '画像が送られていない');
    assert.strictEqual(sent.output_config.format.type, 'json_schema');
    await page.click('#tx-save');
    await page.waitForFunction(() => Store.txs().length === 1, null, { timeout: 10000 });

    // オフラインで撮影 → 画像は保存され、AIには送らない
    await ctx.setOffline(true);
    const nCalls = upstreamCalls.length;
    const f2 = await makePng(ctx, 'API offline receipt 2,200', 'api_b.png');
    const f3 = await makePng(ctx, 'API offline receipt 3,300', 'api_c.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch2] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch2.setFiles([f2, f3]);
    await page.waitForFunction(() => Store.rcs().length === 3, null, { timeout: 15000 });
    assert.strictEqual(upstreamCalls.length, nCalls, 'オフラインなのに送信しようとした');
    assert.strictEqual(await page.evaluate(() => AI.pending().length), 2, '未処理として2件たまっていない');
    // オンライン復帰 → 案内 → 本人の確認 → まとめて読み取り（1枚ずつ送信）→ 一括確認 → 一括登録
    await ctx.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForSelector('#ai-banner-pending', { timeout: 10000 });
    await page.click('#ai-read-pending');
    await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForSelector('#ai-review .ai-row', { timeout: 30000 });
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 2);
    assert.strictEqual(upstreamCalls.length, nCalls + 2, '1枚ずつ送信されていない');
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().length === 3, null, { timeout: 15000 });
    assert.strictEqual(await page.evaluate(() => AI.pending().length), 0);

    // すべての端末をログアウト：サーバーに届かないときは「解除しました」と言わず、もう一度押せる。届いたら前のセッションは使えない（CHANGELOG 103）
    const out = async () => { await closeSheets(page); await page.evaluate(() => { window.__out = AI.logoutAll(); }); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.evaluate(() => window.__out); };
    const token = await page.evaluate(() => AI.cfg().session.token);
    await ctx.setOffline(true); await out(); await ctx.setOffline(false);
    assert.ok(await page.getByText('ほかの端末のログインは解除していません').count(), '失敗したことが出ない');
    assert.strictEqual(await page.evaluate(() => (AI.cfg().session || {}).token), token, '失敗したのに、この端末のログインだけ消えた');
    await out(); assert.strictEqual(await page.evaluate(() => AI.cfg().session), null);
    await page.evaluate(t => AI.setCfg({ session: { token: t, exp: Date.now() + 1e9 } }), token); await out();
    assert.ok(await page.getByText('ほかの端末は解除していません').count(), '前のセッションがまだ使えるか、期限切れの説明が出ない');

    // ログアウト → 次の読み取りでは Face ID で本人確認してから読み取る
    await page.evaluate(() => AI.setCfg({ session: null }));
    const f4 = await makePng(ctx, 'API after logout 4,400', 'api_d.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch3] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch3.setFiles([f4]);
    await page.waitForFunction(() => AI.pending().length === 1, null, { timeout: 15000 });
    await closeSheets(page);
    await page.waitForSelector('#ai-api-start', { timeout: 10000 });
    await page.click('#ai-api-start');
    await page.waitForSelector('#ai-login-go:not([disabled])', { timeout: 10000 });
    await page.click('#ai-login-go');
    await page.waitForSelector('#dlg-ok', { timeout: 15000 }); await page.click('#dlg-ok');
    await page.waitForSelector('#ai-review .ai-row', { timeout: 30000 });
    await closeSheets(page);
    await ctx.close(); proxy.srv.close();
  });

  await step('24. Claude API: 月の上限超過時はサーバーが拒否し、画像は失われず端末内OCRで読み取りを続ける（予備の登録コードログイン）', async () => {
    const proxy = await startProxy({ MONTHLY_BUDGET_USD: '0.000001' });
    const { ctx, page } = await launch('ai-api-limit');
    await setupApi(page, proxy.url);
    // パスキーが使えない場合の予備ログイン（登録コード）
    await page.click('#ai-device-register');
    await page.fill('#ai-setup-code', SETUP);
    await page.click('#ai-code-login');
    await page.waitForFunction(() => AI.loggedIn(), null, { timeout: 10000 });
    const before = upstreamCalls.length;
    const f = await makePng(ctx, 'Budget test receipt 2026/11/05 合計 ¥500', 'api_budget.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await ch.setFiles(f);
    await page.waitForSelector('#f-amount', { timeout: 15000 });
    await page.waitForFunction(() => { const t = (document.getElementById('ocr-state') || {}).textContent || ''; return t && !/読み取り中/.test(t); }, null, { timeout: 60000 });
    const rc = await page.evaluate(() => Store.rcs()[0]);
    assert.ok(rc && rc.aiErr && /上限/.test(rc.aiErr), 'AIの失敗理由（上限）が記録されていない: ' + (rc && rc.aiErr));
    assert.strictEqual(upstreamCalls.length, before, '上限超過なのに Claude API を呼んだ');
    assert.ok(await page.evaluate(id => Store.imageBlob(Store.st.rc.get(id)).then(b => !!b && b.size > 0), rc.id), '画像が保存されていない');
    await closeSheets(page);
    await ctx.close(); proxy.srv.close();
  });
  await step('25. Claude API: 撮影直後の自動読み取り中に「AI自動読み取り」を押しても二重に送らない（費用の二重払い防止）', async () => {
    const proxy = await startProxy();
    const { ctx, page } = await launch('ai-api-dup');
    await setupApi(page, proxy.url);
    await page.click('#ai-device-register'); await page.fill('#ai-setup-code', SETUP); await page.click('#ai-code-login');
    await page.waitForFunction(() => AI.loggedIn(), null, { timeout: 10000 });
    upstreamDelay = 2500;
    const before = upstreamCalls.length;
    const f = await makePng(ctx, 'Dup test receipt 1,300', 'api_dup.png');
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-camera');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-camera')]);
    await ch.setFiles(f);
    await page.waitForSelector('#rc-choice-api', { timeout: 15000 });
    assert.ok(/\bon\b/.test(await page.getAttribute('#rc-choice-api', 'class')), '自動読み取り中なのに「AI自動読み取り」が選択済みになっていない');
    await page.waitForFunction(() => Store.rcs().some(r => AI.isReading(r.id)), null, { timeout: 10000 });
    await page.click('#rc-choice-api'); await page.click('#rc-ai-read');
    await page.waitForFunction(() => /AI（Claude）で読み取りました/.test((document.getElementById('ocr-state') || {}).textContent || ''), null, { timeout: 30000 });
    assert.ok(+(await page.inputValue('#f-amount')) > 0, '読み取り結果が入力されていない');
    await page.waitForTimeout(500);
    assert.strictEqual(upstreamCalls.length - before, 1, '同じ領収書を二重に送った');
    upstreamDelay = 0;
    await closeSheets(page);
    await ctx.close(); proxy.srv.close();
  });

  await step('26. Claude API: Anthropic のクレジット残高不足では1回で止め、残りは未処理のまま（画像は保存済み）', async () => {
    const proxy = await startProxy();
    const { ctx, page } = await launch('ai-api-billing');
    await setupApi(page, proxy.url);
    await page.click('#ai-device-register'); await page.fill('#ai-setup-code', SETUP); await page.click('#ai-code-login');
    await page.waitForFunction(() => AI.loggedIn(), null, { timeout: 10000 });
    await ctx.setOffline(true);
    const files = [];
    for (const k of [1, 2, 3]) files.push(await makePng(ctx, 'Billing test receipt ' + k, 'api_bill' + k + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(files);
    await page.waitForFunction(() => AI.pending().length === 3, null, { timeout: 15000 });
    await ctx.setOffline(false);
    upstreamError = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } } };
    const before = upstreamCalls.length;
    await page.evaluate(() => AI.readWithApi(AI.pending().map(r => r.id)));
    assert.strictEqual(upstreamCalls.length - before, 1, '残高不足なのに続けて送った');
    const st = await page.evaluate(() => ({ n: AI.pending().length, err: Store.rcs().map(r => r.aiErr || '').join('|') }));
    assert.strictEqual(st.n, 3, '未処理から外れた');
    assert.ok(/クレジット残高/.test(st.err), '失敗の理由が分からない: ' + st.err);
    upstreamError = null;
    await closeSheets(page);
    await ctx.close(); proxy.srv.close();
  });
  await step('27. Claude API: カード明細のスクリーンショット2枚を1ページずつ自動で読み取り、重なった行を除いて照合の画面へ（ChatGPT とのやり取りなし）', async () => {
    const proxy = await startProxy();
    const { ctx, page } = await launch('ai-api-stmt');
    await setupApi(page, proxy.url);
    await page.click('#ai-device-register'); await page.fill('#ai-setup-code', SETUP); await page.click('#ai-code-login');
    await page.waitForFunction(() => AI.loggedIn(), null, { timeout: 10000 });
    const files = [await makePng(ctx, 'STATEMENT PAGE 1', 'stmt1.png'), await makePng(ctx, 'STATEMENT PAGE 2', 'stmt2.png')];
    await page.goto(BASE + '#card'); await page.waitForSelector('#ci-photo');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#ci-photo')]);
    await fc.setFiles(files);
    await page.waitForSelector('#ci-tray-send', { timeout: 20000 });
    assert.ok(/AIで読み取る/.test(await page.textContent('#ci-tray-send')));
    await page.click('#ci-tray-send');
    await page.waitForSelector('#ci-api-read', { timeout: 20000 });
    assert.ok(await page.isVisible('#ci-ai-open') || await page.isVisible('#ci-ai-save') || await page.isVisible('#ci-ai-download'), 'ChatGPT の方法が残っていない');
    const before = upstreamCalls.length;
    await page.click('#ci-api-read');
    await page.waitForSelector('#dlg-ok', { timeout: 15000 }); await page.click('#dlg-ok');
    await page.waitForFunction(() => { const s = JSON.parse(localStorage.getItem('kh_card_session') || 'null'); return s && s.lines && s.lines.length; }, null, { timeout: 20000 });
    assert.strictEqual(upstreamCalls.length - before, 2, '1ページずつ送られていない');
    const ses = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_session')));
    assert.deepStrictEqual(ses.lines.map(l => l.payee), ['STMT SHOP A', 'STMT SHOP B', 'STMT SHOP C'], '重なりの除去・行の順番が違う');
    const req = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_ai_req') || '[]').pop());
    assert.ok(req && req.imported, '明細の依頼が取り込み済みにならない（回答待ちに残る）');
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!/sk-ant-/.test(stored), 'ブラウザに APIキーが保存されている');
    await closeSheets(page);
    await ctx.close(); proxy.srv.close();
  });
  upstream.close();
  serverProc.kill();
  console.log('\n=== 結果（AI） ===');
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log(pass + '/' + results.length + ' PASS');
  if (fail.length) { console.log('FAILED:'); fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
