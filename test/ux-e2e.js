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
  await require('./send-ok')(ctx);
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
    await require('./send-ok')(ctx);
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
  await step('32. 読み取り結果の一括確認で、選んだ行のカテゴリー・支払方法をまとめて変更して登録できる', async () => {
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) {
        const c = document.createElement('canvas'); c.width = 60; c.height = 80;
        const blob = await new Promise(r => c.toBlob(r, 'image/jpeg'));
        const id = 'bulk-rc-' + i, ref = await Store.saveImage(id, blob);
        const fields = { amount: 1000 + i, cur: 'JPY', date: '2026-11-1' + i, dateConfident: true, payee: '一括テスト' + i, cat: '食費' };
        Store.put('rc', Object.assign({ id, status: 'review', name: 'x.jpg', size: blob.size, txId: null, ai: { via: 'claude', at: nowIso(), fields, issues: [], isReceipt: true }, ocr: { fields } }, ref));
      }
      AI.openReview(['bulk-rc-0', 'bulk-rc-1', 'bulk-rc-2']);
    });
    await page.waitForSelector('#ai-review .ai-row');
    await page.locator('#ai-review .ai-check').nth(2).uncheck();
    await page.click('#ai-bulk-cat'); await page.locator('#ai-pick .pick-btn', { hasText: '交通費' }).first().click();
    await page.click('#ai-bulk-method'); await page.locator('#ai-pick .pick-btn', { hasText: '現金' }).first().click();
    await page.click('#ai-register');
    await page.waitForFunction(() => Store.txs().filter(t => /^一括テスト[01]$/.test(t.payee)).length === 2);
    const r = await page.evaluate(() => Store.txs().filter(t => /^一括テスト/.test(t.payee)).map(t => [t.payee, t.cat, t.method]).sort());
    assert.deepStrictEqual(r, [['一括テスト0', '交通費', '現金'], ['一括テスト1', '交通費', '現金']]);
    await page.evaluate(() => Sheet.closeAll());
  });
  await step('33. 遠征ごとの既定値の学習: その遠征でよく使った外貨・支払方法を、手入力の新規登録で初期値にする（領収書からの登録では支払方法を推測しない）', async () => {
    const r = await page.evaluate(async () => {
      Store.saveSettings({ currencies: [...new Set(Store.st.settings.currencies.concat(['USD']))] });
      const d = today(), from = new Date(); from.setDate(from.getDate() - 2); const to = new Date(); to.setDate(to.getDate() + 2);
      const ymd = x => x.getFullYear() + '-' + pad2(x.getMonth() + 1) + '-' + pad2(x.getDate());
      Store.put('misc', { id: 'trip-learn', _t: 'trip', name: '学習テスト遠征', start: ymd(from), end: ymd(to) });
      for (let i = 0; i < 3; i++) Store.put('tx', Object.assign(txDefaults('exp'), { id: 'tl' + i, date: d, payee: 'L' + i, amount: 10, cur: 'USD', rate: 150, jpy: 1500, cat: i ? '交通費' : '食費', method: '現金', tripId: 'trip-learn' }));
      return { td: tripDefaults('trip-learn', Store.txs()) };
    });
    assert.strictEqual(r.td.cur, 'USD'); assert.strictEqual(r.td.method, '現金'); assert.strictEqual(r.td.cats[0], '交通費');
    await page.evaluate(() => { localStorage.setItem('kh_last', JSON.stringify({ method: 'クレジットカード' })); openTxForm('exp'); });
    await page.waitForSelector('#f-amount');
    const v = await page.evaluate(() => [document.querySelector('#f-trip').value, document.querySelector('#f-cur').value, document.querySelector('#f-method').value, document.querySelector('#f-cat .pick-btn').textContent]);
    assert.deepStrictEqual(v, ['trip-learn', 'USD', '現金', '交通費']);
    await page.evaluate(() => Sheet.closeAll(true));
    await page.evaluate(() => openTxForm('exp', null, { fromReceipt: { id: 'dummy-rc' } }));
    await page.waitForSelector('#f-amount');
    assert.strictEqual(await page.evaluate(() => document.querySelector('#f-method').value), '', '領収書からの登録で支払方法を推測した');
    await page.evaluate(() => Sheet.closeAll(true));
    await page.evaluate(() => { for (const id of ['tl0', 'tl1', 'tl2']) Store.hardDelete('tx', id); Store.hardDelete('misc', 'trip-learn'); });
  });
  await step('34. 分析: 月別・年別・遠征別・プロジェクト別・負担区分別に切り替えられ、選んだ見方は次回も残る', async () => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.evaluate(() => { location.hash = 'analysis'; }); await page.waitForSelector('#an-axis');
    for (const [label, sel] of [['年別', '#an-year-table'], ['遠征別', 'h2:has-text("遠征別")'], ['プロジェクト別', 'h2:has-text("プロジェクト別")'], ['負担区分別', 'h2:has-text("負担区分別")'], ['月別', '.mchart']]) {
      await page.locator('#an-axis button', { hasText: label }).click(); await page.waitForSelector(sel);
    }
    await page.locator('#an-axis button', { hasText: '負担区分別' }).click();
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#an-axis');
    assert.strictEqual(await page.locator('#an-axis button.on').textContent(), '負担区分別');
    assert.deepStrictEqual(errors, []);
  });
  await step('35. 確定申告の修正履歴: 金額・区分の変更と削除が記録され、画面とExcelに表示される（メモだけの変更は残らない）', async () => {
    const y = await page.evaluate(() => {
      const t = Store.put('tx', Object.assign(txDefaults('exp'), { id: 'hist-1', date: today(), payee: '履歴テスト', amount: 1000, jpy: 1000, cat: '食費' }));
      Store.put('tx', Object.assign({}, Store.st.tx.get(t.id), { memo: 'メモだけ' }));
      Store.put('tx', Object.assign({}, Store.st.tx.get(t.id), { amount: 1500, jpy: 1500, tax: 'target' }));
      Store.trash('tx', t.id);
      App.period = today().slice(0, 7); return today().slice(0, 4);
    });
    const h = await page.evaluate(() => Store.st.tx.get('hist-1').hist.map(e => Object.keys(e.c).join(',')));
    assert.deepStrictEqual(h, ['amount,jpy,tax', 'del']);
    await page.evaluate(() => { location.hash = 'tax'; }); await page.waitForSelector('#tax-hist');
    await page.click('#tax-hist summary');
    const txt = await page.textContent('#tax-hist');
    assert.ok(/金額：1000 → 1500/.test(txt) && /確定申告：要確認 → 申告対象/.test(txt) && /削除：あり → 削除/.test(txt), txt.slice(0, 300));
    const sheet = await page.evaluate(yy => IO.taxWorkbook(+yy)['修正履歴'].filter(r => r['支払先/支払元'] === '履歴テスト').map(r => r['項目']), y);
    assert.deepStrictEqual(sheet, ['削除', '金額', '円換算', '確定申告']);
  });
  await step('36. ホーム画面アイコンのショートカット（?action=expense）で支出の入力画面が開き、アドレスから action が消える', async () => {
    await page.goto(BASE + '?action=expense', { waitUntil: 'networkidle' }); await page.waitForSelector('#f-amount');
    assert.ok(!/action=/.test(page.url()));
    await page.evaluate(() => Sheet.closeAll(true));
  });
  await step('37. パスワードの画面: 開いた直後に確認欄へ移っても、カーソルを1つ目の欄へ引き戻さない。触っていなければ1つ目の欄に入る', async () => {
    const at = touch => page.evaluate(async t => { passwordDialog('テスト', { confirm: true }); if (t) document.querySelector('#pwd-2').focus(); await new Promise(r => setTimeout(r, 200)); const id = document.activeElement.id; Sheet.closeAll(true); return id; }, touch);
    assert.strictEqual(await at(true), 'pwd-2'); assert.strictEqual(await at(false), 'pwd-1');
  });
  await ctx.close(); srv.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（UX） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
