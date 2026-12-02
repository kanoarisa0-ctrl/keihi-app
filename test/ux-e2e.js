/* 操作性・入力保護の E2E（実Chromium）。入力途中の自動保存（下書き）と、誤って閉じたときの確認。
   実行: node test/ux-e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.UX_E2E_PORT || 8770, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 10).join('\n     ')); }
}
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const dir = path.join(OUT, 'profile-ux'); fs.rmSync(dir, { recursive: true, force: true });
  let ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  let page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
  const openExp = async () => { await page.evaluate(() => openTxForm('exp')); await page.waitForSelector('#f-amount'); };

  await step('25. 入力途中で×を押すと確認が出て、「入力に戻る」で内容が残る（誤操作による消失防止）', async () => {
    await openExp();
    await page.fill('#f-amount', '4321'); await page.fill('#f-payee', '下書きテスト商店');
    await page.click('.sheet-head .icon-btn');
    await page.waitForSelector('.dlg');
    await page.locator('.dlg .btn', { hasText: '入力に戻る' }).click();
    assert.strictEqual(await page.inputValue('#f-amount'), '4321', '入力内容が消えた');
  });
  await step('26. アプリが途中で終了しても、次に開いたときに入力途中の内容を復元できる（自動保存）', async () => {
    await page.waitForTimeout(500); // 下書きの保存（300ms）を待つ
    await ctx.close(); // 異常終了相当
    ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
    page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    await openExp();
    await page.waitForSelector('#draft-banner');
    await page.click('#draft-restore');
    assert.strictEqual(await page.inputValue('#f-amount'), '4321');
    assert.strictEqual(await page.inputValue('#f-payee'), '下書きテスト商店');
    await page.locator('#f-cat .pick-btn:not(.more):not(.add)').first().click();
    if (!(await page.inputValue('#f-date'))) await page.fill('#f-date', '2026-11-01');
    await page.click('#tx-save');
    await page.waitForFunction(() => Store.txs().some(t => t.amount === 4321));
    assert.strictEqual(await page.evaluate(() => Store.txs().filter(t => t.amount === 4321).length), 1, '二重登録された');
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('kh_draft_tx')), null, '保存後に下書きが残っている');
  });
  await step('27. 何も入力していない画面は確認なしで閉じられ、下書きも残らない', async () => {
    await openExp();
    await page.click('.sheet-head .icon-btn');
    await page.waitForTimeout(300);
    assert.strictEqual(await page.locator('.dlg').count(), 0, '未入力なのに確認が出た');
    assert.strictEqual(await page.locator('#f-amount').count(), 0, '閉じていない');
    await openExp();
    assert.strictEqual(await page.locator('#draft-banner').count(), 0, '下書きの案内が誤って出た');
  });
  await step('28. 支援者（応援金）を登録すると収入にも1件だけ連動して記録され、編集で更新・削除でごみ箱へ（二重入力・二重計上なし）', async () => {
    await page.evaluate(() => openSupForm());
    await page.waitForSelector('#sp-name');
    await page.fill('#sp-name', '見本 支援者'); await page.fill('#sp-amount', '30000');
    await page.click('#sp-save');
    await page.waitForFunction(() => Store.txs().some(t => t.supId));
    let inc = await page.evaluate(() => Store.txs().filter(t => t.supId));
    assert.strictEqual(inc.length, 1); assert.strictEqual(inc[0].amount, 30000); assert.strictEqual(inc[0].kind, 'inc'); assert.strictEqual(inc[0].payStatus, 'unpaid');
    const supId = inc[0].supId;
    // 編集（入金済みに変更）→ 同じ収入が更新され、増えない
    await page.evaluate(id => openSupForm(Store.st.misc.get(id)), supId);
    await page.waitForSelector('#sp-amount');
    await page.fill('#sp-amount', '50000');
    await page.locator('#sp-pay button', { hasText: '入金済み' }).click();
    await page.click('#sp-save');
    await page.waitForFunction(() => Store.txs().some(t => t.supId && t.amount === 50000));
    inc = await page.evaluate(() => Store.txs().filter(t => t.supId));
    assert.strictEqual(inc.length, 1, '連動した収入が重複した'); assert.strictEqual(inc[0].payStatus, 'paid');
    // 削除 → 支援者と連動収入がごみ箱へ（復元可能）
    await page.evaluate(id => openSupForm(Store.st.misc.get(id)), supId);
    await page.waitForSelector('#sp-amount');
    await page.locator('.sheet-foot .btn', { hasText: '削除' }).click();
    await page.click('#dlg-ok');
    await page.waitForFunction(() => !Store.txs().some(t => t.supId));
    assert.ok(await page.evaluate(() => [...Store.st.tx.values()].some(t => t.supId && t.del)), '連動収入がごみ箱にない');
  });
  await step('29. 回帰: 設定を続けて保存しても前の内容が消えず、再起動後も残る', async () => {
    await page.evaluate(() => { Store.saveSettings({ rates: Object.assign({}, Store.st.settings.rates, { USD: 151.5 }) }); });
    await page.evaluate(() => { Store.saveSettings({ rates: Object.assign({}, Store.st.settings.rates, { EUR: 162.25 }) }); });
    await page.waitForTimeout(400);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    const r = await page.evaluate(() => Store.st.settings.rates);
    assert.strictEqual(r.USD, 151.5, '先に保存した設定が消えた'); assert.strictEqual(r.EUR, 162.25);
  });
  await step('30. 異常系: 保存容量不足で書き込みに失敗しても、画面上のデータは残り、警告が出て、回復後に保存できる', async () => {
    await page.evaluate(() => {
      window.__origPut = DB.put;
      DB.put = () => Promise.reject(Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' }));
      Store.put('tx', { id: 'quota-test', kind: 'exp', date: '2026-11-02', amount: 777, cur: 'JPY', rate: 1, jpy: 777, payee: '容量テスト', cat: '食費', burden: 'self', tax: 'review', receiptIds: [] });
    });
    await page.waitForFunction(() => /保存に失敗/.test(Store.st.error || ''), null, { timeout: 5000 });
    assert.ok(await page.evaluate(() => Store.txs().some(t => t.id === 'quota-test')), '失敗時に画面上のデータが消えた');
    await page.waitForFunction(() => /保存に失敗/.test(document.getElementById('banner').textContent), null, { timeout: 3000 }).catch(() => { throw new Error('利用者に警告が表示されていない'); });
    await page.evaluate(() => { DB.put = window.__origPut; Store.put('tx', Store.st.tx.get('quota-test')); });
    await page.evaluate(id => Store.written(id), 'quota-test');
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    assert.ok(await page.evaluate(() => Store.txs().some(t => t.id === 'quota-test')), '回復後の保存ができていない');
  });
  await step('31. 回帰: 日本時間0〜9時の記録日時が前日として表示されない', async () => {
    const d = await page.evaluate(() => { const iso = new Date(2026, 10, 3, 2, 30).toISOString(); return [iso.slice(0, 10), localDate(iso)]; });
    assert.strictEqual(d[1], '2026-11-03', '端末の現地日付になっていない: ' + d);
  });
  await ctx.close(); srv.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（UX） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
