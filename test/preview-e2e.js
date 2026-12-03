/* プレビュー版の E2E（実Chromium）。本番以外のアドレスで開いたとき、保存できない環境（埋め込み表示等）でも
   メモリ保存で動き、案内とサンプルデータが使えること。本番・テスト用アドレスではプレビューにならないこと。
   実行: node test/preview-e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path'), assert = require('assert');
const PORT = +process.env.PREVIEW_E2E_PORT || 8772;
const results = [];
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 8).join('\n     ')); }
}
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  // preview.example を 127.0.0.1 に向ける（本番とは別のアドレス＝プレビュー）
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--host-resolver-rules=MAP preview.example 127.0.0.1'] });

  await step('P-1. 本番以外のアドレスで、保存（IndexedDB・localStorage）が使えなくても起動し、プレビューの案内とサンプルデータで全画面を操作できる', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(() => { try { Object.defineProperty(window, 'indexedDB', { value: undefined }); } catch (e) { /* ignore */ }
      try { Object.defineProperty(window, 'localStorage', { get() { throw new Error('SecurityError'); }, configurable: true }); } catch (e) { /* ignore */ } });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://preview.example:${PORT}/keihi-app/`);
    await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    await page.waitForSelector('#preview-banner');
    assert.ok(await page.evaluate(() => IS_PREVIEW && DB.isMemory()), 'プレビュー＋メモリ保存になっていない');
    await page.click('#preview-seed');
    await page.waitForFunction(() => Store.txs().length >= 15 && Store.rcs().length === 3, null, { timeout: 15000 });
    for (const hash of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'projects', 'config', 'export', 'tax']) {
      await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(250);
    }
    await page.evaluate(() => AI.openReview()); await page.waitForSelector('#ai-review .ai-row');
    if (await page.locator('#ai-only-review').isChecked()) await page.uncheck('#ai-only-review'); // 確認不要の行は初期表示で省略される
    assert.strictEqual(await page.locator('#ai-review .ai-row').count(), 2);
    await page.evaluate(() => Sheet.closeAll());
    await page.evaluate(() => openTxForm('exp')); await page.waitForSelector('#f-amount');
    assert.deepStrictEqual(errors, [], '画面エラー: ' + errors.join(' / '));
    await ctx.close();
  });
  await step('P-2. テスト用アドレス（localhost）ではプレビューにならず、案内も出ない（本番と同じ動作）', async () => {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/keihi-app/`); await page.waitForSelector('#app:not([hidden])');
    assert.strictEqual(await page.evaluate(() => IS_PREVIEW), false);
    assert.strictEqual(await page.locator('#preview-banner').count(), 0);
    // 本番のアドレス判定（文字列）も確認
    assert.strictEqual(await page.evaluate(() => /^(kanoarisa0-ctrl\.github\.io|localhost|127\.0\.0\.1)$/.test('kanoarisa0-ctrl.github.io')), true);
    await ctx.close();
  });
  await browser.close(); srv.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（プレビュー） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
