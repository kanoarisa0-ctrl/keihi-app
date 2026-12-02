/* 本番相当の E2E テスト。window.claude のような模擬オブジェクトは一切使わない。
   実行: node test/real-server.js 8766 /keihi-app  (別ターミナルで起動)
         node test/real-e2e.js
   このファイル自身が test/real-server.js を子プロセスとして起動するので、上記は手動実行不要。 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = 8766, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const yenNum = s => +String(s).replace(/[^\d-]/g, '');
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
function stopServer() { if (serverProc) serverProc.kill(); }

async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 20).join('\n     ')); }
}

function makeReceiptPng(dir) {
  return dir; // プレースホルダ（下で生成）
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();

  const consoleErrors = [];

  // ---- シナリオ1 + 2: window.claude が存在しない環境 + GitHub Pages同様のサブディレクトリ構成で起動 ----
  const profileDir1 = path.join(OUT, 'profile-main');
  fs.rmSync(profileDir1, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(profileDir1, { viewport: { width: 420, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push('PAGEERROR: ' + e.message));

  await step('1. window.claude が存在しない環境で正常に起動する', async () => {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    const hasClaude = await page.evaluate(() => typeof window.claude !== 'undefined');
    assert.strictEqual(hasClaude, false, 'window.claude が定義されている（依存が残っている）');
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    // hidden プロパティだけでなく、実際の描画（CSS display）も確認する。
    // IDセレクタのCSSが [hidden] の詳細度に勝ち、hidden=trueでも表示され続ける不具合が過去に実在したため。
    const splashState = await page.evaluate(() => {
      const el = document.getElementById('splash');
      return { hiddenProp: el.hidden, computedDisplay: getComputedStyle(el).display, visibleRect: el.getBoundingClientRect().height > 0 };
    });
    assert.ok(splashState.hiddenProp, 'スプラッシュ画面から進まない（起動失敗）');
    assert.strictEqual(splashState.computedDisplay, 'none', 'スプラッシュがhidden=trueでも画面上に表示され続けている（CSS詳細度バグ）: display=' + splashState.computedDisplay);
    assert.ok(!splashState.visibleRect, 'スプラッシュが描画領域を占有し続けている');
    const appState = await page.evaluate(() => { const el = document.getElementById('app'); return { hiddenProp: el.hidden, computedDisplay: getComputedStyle(el).display }; });
    assert.ok(!appState.hiddenProp && appState.computedDisplay !== 'none', 'アプリ本体が表示されていない');
    const status = await page.evaluate(() => Store.st.status);
    assert.strictEqual(status, 'ready', 'Store.status が ready になっていない: ' + status);
    // クラウド同期（Supabase）未設定の状態で「同期済み」と表示される不具合の回帰確認
    const syncLabel = await page.textContent('#sync');
    assert.notStrictEqual(syncLabel.trim(), '同期済み', 'Supabase未設定なのに「同期済み」と表示されている: ' + syncLabel);
  });

  await step('2. GitHub Pagesと同じサブディレクトリ構成（/keihi-app/）で正常動作する（404なし）', async () => {
    const fails = [];
    page.on('requestfailed', r => fails.push(r.url()));
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const badErrors = consoleErrors.filter(e => /404|Failed to load resource/i.test(e));
    assert.strictEqual(badErrors.length, 0, '読み込みエラーあり: ' + badErrors.slice(0, 5).join(' | '));
    // Service Worker が正しい scope (/keihi-app/) で登録されていること
    await page.waitForFunction(() => navigator.serviceWorker.getRegistrations().then(rs => rs.length > 0), { timeout: 15000 });
    const scope = await page.evaluate(async () => { const rs = await navigator.serviceWorker.getRegistrations(); return rs[0] && rs[0].scope; });
    assert.ok(scope && scope.endsWith('/keihi-app/'), 'Service Worker の scope が不正: ' + scope);
  });

  // SW が初回キャッシュを終えるまで少し待つ（install→activate）
  await page.waitForTimeout(2000);

  await step('3. 支出・収入を登録・編集・削除できる', async () => {
    await page.goto(BASE + '#home');
    await page.waitForSelector('#q-exp');
    const before = await page.evaluate(() => Store.txs().length);
    await page.click('#q-exp');
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '12345');
    await page.fill('#f-payee', 'テスト商店');
    await page.selectOption('#f-cat', { index: 1 });
    await page.click('#tx-save');
    await page.waitForTimeout(300);
    const afterAdd = await page.evaluate(() => Store.txs().length);
    assert.strictEqual(afterAdd, before + 1, '支出が追加されていない');
    const added = await page.evaluate(() => Store.txs().find(t => t.payee === 'テスト商店'));
    assert.strictEqual(added.amount, 12345);

    // 編集
    await page.goto(BASE + '#tx');
    await page.click('text=テスト商店');
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '9999');
    await page.click('#tx-save');
    await page.waitForTimeout(300);
    const edited = await page.evaluate(() => Store.txs().find(t => t.payee === 'テスト商店'));
    assert.strictEqual(edited.amount, 9999, '編集が反映されていない');

    // 収入登録
    await page.goto(BASE + '#home');
    await page.click('#q-inc');
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '50000');
    await page.fill('#f-payee', 'テストスポンサー');
    await page.selectOption('#f-cat', { index: 1 });
    await page.click('#tx-save');
    await page.waitForTimeout(300);
    const inc = await page.evaluate(() => Store.txs().find(t => t.payee === 'テストスポンサー'));
    assert.ok(inc && inc.kind === 'inc', '収入が登録されていない');

    // 削除
    await page.goto(BASE + '#tx');
    await page.click('text=テストスポンサー');
    await page.waitForSelector('#tx-delete');
    await page.click('#tx-delete');
    await page.waitForTimeout(200);
    page.once('dialog', d => d.accept());
    const confirmBtn = page.locator('#dlg-ok');
    if (await confirmBtn.count()) await confirmBtn.click();
    await page.waitForTimeout(300);
    const afterDel = await page.evaluate(() => Store.txs().find(t => t.payee === 'テストスポンサー'));
    assert.ok(!afterDel, '削除（ごみ箱移動）が反映されていない');
  });

  await step('7. Excel・CSVの入出力ができる', async () => {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => IO.saveCsv('e2e_test.csv', IO.txRows(Store.txs()))),
    ]);
    const csvPath = path.join(OUT, 'e2e_test.csv');
    await download.saveAs(csvPath);
    const csvText = fs.readFileSync(csvPath, 'utf8');
    assert.ok(csvText.includes('テスト商店'), 'CSVに登録した取引が含まれない');

    const [download2] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => IO.saveXlsx('e2e_test.xlsx', { 取引: IO.txRows(Store.txs()) })),
    ]);
    const failure = await download2.failure();
    if (failure) throw new Error('xlsx download failed: ' + failure);
    const xlsxPath = path.join(OUT, 'e2e_test.xlsx');
    await download2.saveAs(xlsxPath);
    const XLSX = require('../vendor/xlsx.full.min.js');
    // このvendorバンドルは readFile(path) がNode上で使えないため、バイト列から読む（ブラウザ内の XLSX.read と同じ経路）
    const wb = XLSX.read(fs.readFileSync(xlsxPath), { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['取引']);
    assert.ok(rows.some(r => r['支払先/支払元'] === 'テスト商店'), 'XLSXに登録した取引が含まれない');
  });

  await step('6. オフラインで領収書のOCRが動作する（ネットワーク完全遮断）', async () => {
    // Tesseract.js はCDNへ一切アクセスしないこと自体を厳密に検証するため、全リクエストを監視
    const netReqs = [];
    // blob:/data: はブラウザ内メモリの参照であり外部ネットワークへは一切出ない。実際の外部通信のみを検出する
    const onReq = r => { const u = r.url(); if (/^blob:|^data:/.test(u)) return; if (!u.startsWith(BASE.replace(/\/$/, ''))) netReqs.push(u); };
    page.on('request', onReq);
    await ctx.setOffline(true);
    await page.goto(BASE + '#home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });

    // テスト用の領収書画像を作成
    const shotPage = await ctx.newPage();
    await shotPage.setContent('<body style="font:22px/1.6 sans-serif;padding:24px;background:#fff;color:#000"><div style="font-size:28px;font-weight:bold">ホテルサンプル東京</div><div>2026年11月28日</div><div>宿泊料　　¥11,636</div><div style="font-size:28px;font-weight:bold">合計　　¥12,800</div></body>');
    const receiptPng = path.join(OUT, 'receipt.png');
    await shotPage.screenshot({ path: receiptPng });
    await shotPage.close();

    await page.click('#q-exp');
    await page.waitForSelector('#f-amount');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('text=写真・PDFを追加')]);
    await chooser.setFiles(receiptPng);
    await page.waitForFunction(() => { const t = document.getElementById('ocr-state'); return t && /読み取り結果を入力しました|読み取れた項目がありませんでした/.test(t.textContent); }, { timeout: 30000 });
    const ocrText = await page.textContent('#ocr-state');
    page.off('request', onReq);
    assert.strictEqual(netReqs.length, 0, 'オフラインなのに外部へのリクエストが発生: ' + netReqs.slice(0, 5).join(','));
    assert.ok(/読み取り/.test(ocrText), 'OCR処理が実行されていない: ' + ocrText);
    await page.click('#tx-save').catch(() => {});
    await ctx.setOffline(false);
  });

  await step('5. ネットワークを完全に遮断しても起動できる（再読み込み）', async () => {
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const status = await page.evaluate(() => Store.st.status);
    assert.strictEqual(status, 'ready');
    const n = await page.evaluate(() => Store.txs().length);
    assert.ok(n > 0, 'オフライン再読み込み後にデータが読めていない');
    await ctx.setOffline(false);
  });

  await step('10. 同期の失敗（到達不能なSupabase設定）があってもデータが消えない・起動を妨げない', async () => {
    await page.evaluate(() => { localStorage.setItem('sb_url', 'https://nonexistent-project-e2e-test.supabase.co'); localStorage.setItem('sb_key', 'invalid_anon_key_for_test'); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    const status = await page.evaluate(() => Store.st.status);
    assert.strictEqual(status, 'ready', '到達不能なSupabase設定があると起動できない');
    const before = await page.evaluate(() => Store.txs().length);
    await page.click('#q-exp');
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '777');
    await page.fill('#f-payee', '同期失敗テスト');
    await page.selectOption('#f-cat', { index: 1 });
    await page.click('#tx-save');
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => Store.txs().length);
    assert.strictEqual(after, before + 1, '同期失敗時にローカル保存ができていない');
    await page.evaluate(() => { localStorage.removeItem('sb_url'); localStorage.removeItem('sb_key'); });
  });

  let n9before = 0;
  await step('9. アップデート（再読み込み・SW更新相当）しても既存データが消えない', async () => {
    n9before = await page.evaluate(() => Store.txs().length);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const after = await page.evaluate(() => Store.txs().length);
    assert.strictEqual(after, n9before, '再読み込みでデータ件数が変化した');
  });

  await ctx.close();

  // ---- シナリオ4: ブラウザを閉じて再起動してもデータが残る（同じプロファイルを再度開く） ----
  await step('4. ブラウザを閉じて再起動してもデータが残る（同一プロファイル再起動）', async () => {
    const ctx2 = await chromium.launchPersistentContext(profileDir1, { viewport: { width: 420, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
    const page2 = await ctx2.newPage();
    await page2.goto(BASE, { waitUntil: 'networkidle' });
    await page2.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const n = await page2.evaluate(() => Store.txs().length);
    assert.ok(n >= n9before && n > 0, '再起動後にデータが残っていない（件数: ' + n + '）');
    const found = await page2.evaluate(() => Store.txs().some(t => t.payee === 'テスト商店'));
    assert.ok(found, '再起動後に以前登録した取引が見つからない');
    await ctx2.close();
  });

  // ---- シナリオ8: 暗号化バックアップを作成し、別の環境（別プロファイル=別IndexedDB）で復元できる ----
  await step('8. 暗号化バックアップ（領収書画像含む）を作成し、別環境で復元できる', async () => {
    const ctxA = await chromium.launchPersistentContext(profileDir1, { viewport: { width: 420, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
    const pageA = await ctxA.newPage();
    await pageA.goto(BASE + '#export', { waitUntil: 'networkidle' });
    await pageA.waitForSelector('#app:not([hidden])');
    const bytesB64 = await pageA.evaluate(async () => {
      const bytes = await Store.exportEncryptedBackup('TestPassw0rd!');
      let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    });
    const origCount = await pageA.evaluate(() => Store.txs().length);
    await ctxA.close();
    assert.ok(bytesB64.length > 100, '暗号化バックアップの生成に失敗');

    // 別環境 = 全く新しいプロファイル（別デバイス相当）
    const profileDir2 = path.join(OUT, 'profile-restore');
    fs.rmSync(profileDir2, { recursive: true, force: true });
    const ctxB = await chromium.launchPersistentContext(profileDir2, { viewport: { width: 420, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
    const pageB = await ctxB.newPage();
    await pageB.goto(BASE, { waitUntil: 'networkidle' });
    await pageB.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const before = await pageB.evaluate(() => Store.txs().length);
    assert.strictEqual(before, 0, '新しい環境なのにすでにデータがある（テスト前提が崩れている）');
    const result = await pageB.evaluate(async (b64) => {
      const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const prepared = await Store.planEncryptedRestore(bytes, 'TestPassw0rd!');
      const n = await Store.applyEncryptedRestore(prepared);
      return { addPlan: prepared.plan.add.length, images: n };
    }, bytesB64);
    assert.ok(result.addPlan > 0, '復元プランに追加項目がない');
    await pageB.waitForTimeout(300);
    const afterCount = await pageB.evaluate(() => Store.txs().length);
    assert.strictEqual(afterCount, origCount, '復元後の取引件数が一致しない（期待 ' + origCount + ', 実際 ' + afterCount + '）');
    const found = await pageB.evaluate(() => Store.txs().some(t => t.payee === 'テスト商店'));
    assert.ok(found, '復元後に元の取引が見つからない');
    // パスワード間違いは復元できないこと
    let badPwRejected = false;
    try {
      await pageB.evaluate(async (b64) => {
        const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await Store.planEncryptedRestore(bytes, 'WrongPassword!!');
      });
    } catch (e) { badPwRejected = true; }
    assert.ok(badPwRejected, '誤ったパスワードでも復元できてしまう（暗号化が機能していない）');
    await ctxB.close();
  });

  // ---- 今回の修正分の回帰テスト: 為替レート自動取得、日付UI、レイアウト崩れ ----
  const profileDir3 = path.join(OUT, 'profile-fx');
  fs.rmSync(profileDir3, { recursive: true, force: true });
  const ctxC = await chromium.launchPersistentContext(profileDir3, { viewport: { width: 375, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
  const pageC = await ctxC.newPage();
  // Service WorkerはページのfetchとCDPのネットワーク層の間で先にリクエストを処理してしまい、
  // page.route() によるAPIモックより先にSW内部のfetch()が実行されてしまう（Playwrightの既知の制約）。
  // このテストブロックではFXモジュール自体の挙動だけを見たいため、SW登録を無効化しておく。
  await pageC.addInitScript(() => { try { navigator.serviceWorker.register = () => Promise.resolve({}); } catch (e) {} });

  const isFrankfurter = url => url.hostname.includes('frankfurter.app');
  // unroute()後も直前のハンドラが残るケースがあり得るため、1つのハンドラ内でモードを切り替える方式にする
  let fxMockMode = 'success';
  await pageC.route(isFrankfurter, route => {
    if (fxMockMode === 'abort') return route.abort('failed');
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ amount: 1, base: 'USD', date: '2026-11-28', rates: { JPY: 150 } }) });
  });
  await step('11. 為替レートをオンラインで自動取得し、日本円換算額も自動入力される', async () => {
    fxMockMode = 'success';
    await pageC.goto(BASE, { waitUntil: 'networkidle' });
    await pageC.waitForSelector('#app:not([hidden])');
    await pageC.click('#q-exp');
    await pageC.waitForSelector('#f-amount');
    await pageC.fill('#f-amount', '100');
    await pageC.selectOption('#f-cur', 'USD');
    await pageC.waitForFunction(() => document.getElementById('f-rate').value === '150', { timeout: 10000 });
    const jpy = await pageC.inputValue('#f-jpy');
    assert.strictEqual(jpy, '15000', '日本円換算額が自動計算されていない: ' + jpy);
    const note = await pageC.textContent('.fx-box-wrap .note');
    assert.ok(/自動取得しました/.test(note), 'オンライン取得の説明文が表示されていない: ' + note);
    await pageC.click('#tx-save');
    await pageC.waitForTimeout(300);
  });

  await step('12. 為替レート取得に失敗しても領収書・外貨金額を保存できる（レート未確定）', async () => {
    fxMockMode = 'abort';
    await pageC.evaluate(() => localStorage.removeItem('kh_fx_cache_v1'));
    await pageC.reload({ waitUntil: 'networkidle' });
    await pageC.waitForSelector('#app:not([hidden])');
    const before = await pageC.evaluate(() => Store.txs().length);
    await pageC.click('#q-exp');
    await pageC.waitForSelector('#f-amount');
    // フォームを開くと前回使った通貨（USD）がデフォルトで入り、自動取得が走る。
    // それが完全に収まってから通貨をEURへ切り替えないと、2つの自動取得が競合してテストが不安定になるため待つ
    await pageC.waitForFunction(() => !/自動取得しています/.test(document.querySelector('.fx-box-wrap .note').textContent), { timeout: 10000 });
    await pageC.fill('#f-amount', '200');
    await pageC.fill('#f-payee', 'レート不明テスト');
    await pageC.selectOption('#f-cat', { index: 1 });
    await pageC.selectOption('#f-cur', 'EUR');
    await pageC.waitForFunction(() => /自動取得できませんでした|暫定レート/.test(document.querySelector('.fx-box-wrap .note').textContent), { timeout: 10000 });
    await pageC.click('#tx-save'); // レート未入力のまま保存 -> ブロックされないこと
    await pageC.waitForTimeout(300);
    const after = await pageC.evaluate(() => Store.txs().length);
    assert.strictEqual(after, before + 1, 'レート不明のため保存がブロックされてしまっている');
    const saved = await pageC.evaluate(() => Store.txs().find(t => t.payee === 'レート不明テスト'));
    assert.ok(saved && saved.rateMissing, '保存された取引に rateMissing フラグが付いていない');
    await pageC.goto(BASE + '#tx');
    await pageC.waitForSelector('text=レート不明テスト');
    assert.ok(await pageC.locator('.pill', { hasText: 'レート未確定' }).count(), '一覧に「レート未確定」のピルが表示されていない');
  });

  await step('13. 日付入力欄が西暦（グレゴリオ暦）表示に固定されている', async () => {
    await pageC.goto(BASE + '#home');
    await pageC.click('#q-exp');
    await pageC.waitForSelector('#f-date');
    const lang = await pageC.getAttribute('#f-date', 'lang');
    assert.strictEqual(lang, 'ja-JP-u-ca-gregory', '日付入力に lang=ja-JP-u-ca-gregory が設定されていない（iOSで和暦表示になる恐れ）: ' + lang);
  });

  await step('14. 利用日と支払先の入力欄が重ならない（iPhone幅）', async () => {
    const [dateBox, payeeBox] = await Promise.all([
      pageC.locator('#f-date').boundingBox(),
      pageC.locator('#f-payee').boundingBox(),
    ]);
    assert.ok(dateBox && payeeBox, '入力欄の位置を取得できない');
    const overlapX = Math.max(0, Math.min(dateBox.x + dateBox.width, payeeBox.x + payeeBox.width) - Math.max(dateBox.x, payeeBox.x));
    const overlapY = Math.max(0, Math.min(dateBox.y + dateBox.height, payeeBox.y + payeeBox.height) - Math.max(dateBox.y, payeeBox.y));
    assert.ok(!(overlapX > 2 && overlapY > 2), '利用日と支払先の入力欄が重なっている (date=' + JSON.stringify(dateBox) + ' payee=' + JSON.stringify(payeeBox) + ')');
    await pageC.click('#tx-save').catch(() => {});
  });

  await ctxC.close();

  // ---- 完全オフライン環境での撮影〜画像即保存〜OCR〜登録〜再起動後の保持 ----
  const profileDir4 = path.join(OUT, 'profile-offline-capture');
  fs.rmSync(profileDir4, { recursive: true, force: true });
  let rcIdD;
  await step('15. 完全オフライン環境で撮影した領収書が即座に保存され、OCR・取引登録・再起動後も画像が残る', async () => {
    let ctxD = await chromium.launchPersistentContext(profileDir4, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
    let pageD = await ctxD.newPage();
    // 初回だけはどのPWAも通信が必要（ファイル自体をダウンロードするため）。SWのインストール完了まで待つ
    const swReady = pageD.waitForEvent('console', m => /App\] Service Worker registered/.test(m.text())).catch(() => {});
    await pageD.goto(BASE, { waitUntil: 'networkidle' });
    await pageD.waitForSelector('#app:not([hidden])');
    await swReady;
    await pageD.waitForTimeout(2000); // install/activateでのキャッシュ書き込み完了を待つ

    // ここから先は完全にネットワークを遮断する
    await ctxD.setOffline(true);
    await pageD.reload({ waitUntil: 'domcontentloaded' });
    await pageD.waitForSelector('#app:not([hidden])', { timeout: 10000 });

    const shotPage = await ctxD.newPage();
    await shotPage.setContent('<body style="font:22px sans-serif;padding:24px;background:#fff;color:#000"><div style="font-size:28px;font-weight:bold">7-ELEVEN</div><div>2026年11月28日</div><div style="font-size:26px;font-weight:bold">合計　　¥540</div></body>');
    const receiptPng = path.join(OUT, 'receipt_offline.png');
    await shotPage.screenshot({ path: receiptPng });
    await shotPage.close();

    await pageD.goto(BASE + '#receipts');
    await pageD.waitForSelector('#rc-file');
    const [chooser] = await Promise.all([pageD.waitForEvent('filechooser'), pageD.click('#rc-file')]);
    await chooser.setFiles(receiptPng);

    // 画像はOCRの完了を待たず、即座にIndexedDBへ保存されているはず
    await pageD.waitForSelector('.rc-card', { timeout: 10000 });
    const rcId = await pageD.evaluate(() => Store.rcs()[0] && Store.rcs()[0].id);
    assert.ok(rcId, '領収書がIndexedDBに保存されていない');
    const hasImageRightAway = await pageD.evaluate(async id => { const rc = Store.st.rc.get(id); const blob = await Store.imageBlob(rc); return !!blob; }, rcId);
    assert.ok(hasImageRightAway, '画像がIndexedDBに即座に保存されていない（撮影後に何も起きない不具合の回帰確認）');

    // 1件だけの取り込みなので、OCR完了を待つ間に支出フォームが自動で開いている（これはそのまま使う。
    // 裏の領収書一覧を別途クリックしようとすると、開いているシートに遮られてしまうため）
    await pageD.waitForSelector('#f-amount', { timeout: 10000 });

    // 完全オフラインのまま端末内OCRが完了し、フォームの支払先欄にチェーン名の表記ゆれ正規化が反映される
    await pageD.waitForFunction(id => { const rc = Store.st.rc.get(id); return rc && (rc.ocr || rc.ocrErr); }, rcId, { timeout: 60000 });
    const rcAfterOcr = await pageD.evaluate(id => Store.st.rc.get(id), rcId);
    assert.ok(rcAfterOcr.ocr, 'オフラインで端末内OCRが完了しなかった: ' + JSON.stringify(rcAfterOcr.ocrErr));
    await pageD.waitForFunction(() => document.getElementById('f-payee').value === 'セブンイレブン', { timeout: 5000 })
      .catch(async () => { throw new Error('支払先欄にチェーン名の表記ゆれ正規化（7-ELEVEN→セブンイレブン）が反映されていない。読み取り結果: ' + JSON.stringify(rcAfterOcr.ocr.fields) + ' / 現在の入力値: ' + await pageD.inputValue('#f-payee')); });

    await pageD.fill('#f-amount', '540');
    await pageD.selectOption('#f-cat', { index: 1 });
    await pageD.click('#tx-save');
    await pageD.waitForTimeout(300);
    rcIdD = rcId;
    await ctxD.close();

    // 完全ネットワーク遮断状態のまま、プロファイルを閉じて再起動する
    const ctxD2 = await chromium.launchPersistentContext(profileDir4, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium', offline: true });
    const pageD2 = await ctxD2.newPage();
    await pageD2.goto(BASE, { waitUntil: 'domcontentloaded' });
    await pageD2.waitForSelector('#app:not([hidden])', { timeout: 10000 });
    const stillThere = await pageD2.evaluate(async id => { const rc = Store.st.rc.get(id); if (!rc) return false; const blob = await Store.imageBlob(rc); return !!blob; }, rcId);
    assert.ok(stillThere, '完全ネットワーク遮断下での再起動後、領収書画像が失われている');
    const txSaved = await pageD2.evaluate(() => Store.txs().some(t => t.amount === 540 && t.payee === 'セブンイレブン'));
    assert.ok(txSaved, '再起動後に取引が残っていない');
    await ctxD2.close();
  });

  // ---- OCRエンジンが初期化できない状況でも画像は保存され、エラー表示・再読み取りができること ----
  // (実機iPhoneで報告された「オフライン撮影後に何も起きない」不具合の疑わしい原因は、WebKit固有の
  //  Service Worker と専用Workerのフェッチ横取りの既知のギャップだが、本サンドボックスにWebKitは
  //  インストールされておらず実機検証はできない。ここでは「OCRエンジンが読み込めない」という
  //  同種の失敗モードを人為的に再現し、画像の保持とエラー表示・再試行が機能することを検証する)
  const profileDir5 = path.join(OUT, 'profile-ocr-engine-fail');
  fs.rmSync(profileDir5, { recursive: true, force: true });
  const ctxE = await chromium.launchPersistentContext(profileDir5, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  let blockTesseract = true;
  // page.route() はこのページ自身のリクエストしか横取りできず、Service Workerが自分でインストール時に
  // 行うキャッシュ取得（cache.addAll）までは横取りできない。ここでは「OCRエンジン本体が本当にどこからも
  // 取得できない」状況を再現したいので、ブラウザコンテキスト単位の ctx.route() を使う（SW自身のフェッチも含めて横取りできる）
  await ctxE.route(url => /tesseract\.min\.js$/.test(url.pathname), route => blockTesseract ? route.abort('failed') : route.continue());
  const pageE = await ctxE.newPage();
  await step('16. OCRエンジンが読み込めない状況でも領収書画像は保存され、エラーと再読み取りが提示される（画像を失わない）', async () => {
    await pageE.goto(BASE, { waitUntil: 'networkidle' });
    await pageE.waitForSelector('#app:not([hidden])');

    const shotPage = await ctxE.newPage();
    await shotPage.setContent('<body style="font:22px sans-serif;padding:24px;background:#fff;color:#000">テスト領収書（OCRエンジン不調時）</body>');
    const png = path.join(OUT, 'receipt_ocrfail.png');
    await shotPage.screenshot({ path: png });
    await shotPage.close();

    await pageE.goto(BASE + '#receipts');
    await pageE.waitForSelector('#rc-file');
    const [chooser] = await Promise.all([pageE.waitForEvent('filechooser'), pageE.click('#rc-file')]);
    await chooser.setFiles(png);

    await pageE.waitForSelector('.rc-card', { timeout: 10000 });
    const rcId = await pageE.evaluate(() => Store.rcs()[0].id);
    const hasImage = await pageE.evaluate(async id => !!(await Store.imageBlob(Store.st.rc.get(id))), rcId);
    assert.ok(hasImage, 'OCRエンジンが読み込めない状況でも画像は保存されるはずが、保存されていない');

    await pageE.waitForFunction(id => { const rc = Store.st.rc.get(id); return rc && rc.ocrErr; }, rcId, { timeout: 20000 });
    const rc1 = await pageE.evaluate(id => Store.st.rc.get(id), rcId);
    assert.ok(rc1.ocrErr, 'OCR失敗の理由（ocrErr）が記録されていない');
    assert.ok(!rc1.ocr, 'OCRが失敗したはずなのに読み取り結果が入っている');

    // 1件だけの取り込みで自動的に開いた支出フォーム（OCR失敗のため空のまま）を閉じてから一覧へ
    await pageE.evaluate(() => Sheet.closeAll());
    await pageE.goto(BASE + '#receipts');
    assert.ok(await pageE.locator('.rc-card', { hasText: '読み取り失敗' }).count(), '一覧に「読み取り失敗」の表示がない');
    assert.ok(await pageE.locator('.rc-card button', { hasText: '再読み取り' }).count(), '「再読み取り」ボタンが表示されていない');

    // エンジンの不調が解消したあとに再読み取りすると成功すること
    blockTesseract = false;
    await pageE.locator('.rc-card button', { hasText: '再読み取り' }).click();
    await pageE.waitForFunction(id => { const rc = Store.st.rc.get(id); return rc && rc.ocr; }, rcId, { timeout: 60000 }); // 初回のOCRエンジン初期化は遅いことがある
    const rc2 = await pageE.evaluate(id => Store.st.rc.get(id), rcId);
    assert.ok(rc2.ocr && !rc2.ocrErr, '再読み取り後もOCRが成功していない');
  });
  await ctxE.close();

  stopServer();

  console.log('\n=== 結果 ===');
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log(pass + '/' + results.length + ' PASS');
  if (fail.length) { console.log('FAILED:'); fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  process.exit(process.exitCode || 0); // 稀に残るブラウザ/子プロセスのハンドルでプロセスが終了しない場合があるため明示的に終了する
})().catch(e => { console.error('FATAL', e); stopServer(); process.exit(1); });
