/* 画面の描き直し（保存・同期の受信）と、押している途中のタップ・保存前の入力の E2E（K-48）。
   D1. ボタンを押している間に描き直しが起きても、そのタップは効く
   D2. カードの登録：保存前の名前と下4桁は、描き直しても残る。登録したら空になる
   D3. 設定の一覧（カテゴリー）：直している間に、もう一方の端末の変更が届いても、入力は残り、保存すると両方の変更が残る
   D4. 設定の一覧：もう一方の端末で消した項目は、保存しても戻らない。自分が足した項目は1つだけ
   D5. チケットのルール・企業名・勘定科目：直した欄だけを保存し、届いた変更を古い値で上書きしない
   D6. 精算書のテンプレート：届いたテンプレートを消さずに、直した内容を保存する
   D7. 保存前の入力がある間は、新しい版へ自動で切り替えない
   実行: node test/drafts-e2e.js（DRAFTS_BROWSER=webkit で Safari のエンジン） */
const pw = require('playwright');
const { spawn } = require('child_process');
const path = require('path'), assert = require('assert');
const WEBKIT = process.env.DRAFTS_BROWSER === 'webkit';
const PORT = +process.env.DRAFTS_E2E_PORT || (WEBKIT ? 8942 : 8941), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
async function step(name, f) {
  try { await f(); results.push(1); console.log('PASS', name); }
  catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 12).join('\n     ')); }
}
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = WEBKIT ? await pw.webkit.launch() : await pw.chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, timezoneId: 'Asia/Tokyo', locale: 'ja-JP' });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
  const settle = () => page.waitForTimeout(700); // 40ms の通知＋250ms の描き直しが終わるまで
  // もう一方の端末の設定の変更が届いたのと同じ形（Store.applyRemote）で反映する
  const remote = f => page.evaluate(async src => {
    const s = JSON.parse(JSON.stringify(Object.assign({}, Store.st.settings, Store.st.misc.get('settings') || { id: 'settings', _t: 'settings' })));
    (0, eval)('(' + src + ')')(s); s.updated = new Date(Date.now() + 1000).toISOString();
    await Store.applyRemote('misc', s);
  }, f.toString());
  const S = () => page.evaluate(() => JSON.parse(JSON.stringify(Store.st.settings)));
  const ed = t => page.locator('details.more', { has: page.locator('summary', { hasText: t }) });
  const blur = () => page.evaluate(() => document.activeElement && document.activeElement.blur());

  await page.evaluate(async () => {
    Store.put('tx', { id: 't1', kind: 'exp', date: today(), cur: 'JPY', amount: 1000, rate: 1, jpy: 1000, payee: 'A', cat: '交通費', burden: 'self', tax: 'review', method: '現金' });
    Store.saveSettings({ company: '元の会社' }); await Store.flush();
  });

  await step('D1. 押してから離すまでの間に保存・受信があっても、「やること」のタップが効く', async () => {
    await page.goto(BASE + '#home'); await settle();
    const more = page.locator('#todo-more'); if (await more.count() && await more.isVisible()) { await more.click(); await settle(); }
    const row = page.locator('#view .home-todo-main').first(); await row.scrollIntoViewIfNeeded();
    const b = await row.boundingBox(); assert.ok(b, 'やることの行がある');
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down();
    await page.evaluate(() => { document.querySelector('#view .home-todo-main').dataset.mark = '1'; Store.put('tx', Object.assign({}, Store.st.tx.get('t1'), { memo: 'x' })); });
    await settle();
    assert.ok(await page.locator('[data-mark]').count(), '押している間は作り直さない');
    await page.mouse.up(); await settle();
    assert.notStrictEqual(await page.evaluate(() => location.hash), '#home', '画面が開いた');
    // 離した後は、待たせていた描き直しが行われる
    await page.goto(BASE + '#home'); await settle();
    await page.mouse.move(5, 450); await page.mouse.down();
    await page.evaluate(() => { document.querySelector('#view').firstElementChild.dataset.mark2 = '1'; const x = document.querySelector('#view .home-todo-main'); if (x) x.dataset.mark = '1'; Store.put('tx', Object.assign({}, Store.st.tx.get('t1'), { memo: 'y' })); });
    await settle(); await page.mouse.up(); await settle();
    assert.strictEqual(await page.locator('[data-mark]').count(), 0, '離したら描き直す');
  });

  await step('D2. カードの登録の途中で描き直されても、入力が残る。登録すると空になる', async () => {
    await page.goto(BASE + '#card'); await settle();
    await page.fill('#cc-name', '試験カード'); await page.fill('#cc-last4', '1234'); await blur();
    await page.evaluate(() => { document.querySelector('#cc-name').dataset.mark = '1'; Store.put('tx', Object.assign({}, Store.st.tx.get('t1'), { memo: 'z' })); });
    await settle();
    assert.strictEqual(await page.locator('[data-mark]').count(), 0, '描き直された');
    assert.strictEqual(await page.inputValue('#cc-name'), '試験カード'); assert.strictEqual(await page.inputValue('#cc-last4'), '1234');
    await page.click('#cc-add'); await settle();
    assert.strictEqual(await page.inputValue('#cc-name'), ''); assert.strictEqual(await page.inputValue('#cc-last4'), '');
    assert.deepStrictEqual((await S()).cards.map(c => [c.name, c.last4]), [['試験カード', '1234']]);
  });

  await step('D3. カテゴリーの名前を直している間に変更が届いても、入力が残り、保存で両方が残る', async () => {
    await page.goto(BASE + '#config'); await settle();
    const e = ed('支出カテゴリー'); await e.locator('summary').click();
    const before = (await S()).expCats.map(c => c.name);
    await e.locator('input[type=text]').first().fill('直した名前'); await blur();
    await remote(s => { s.expCats.push({ name: 'Macで追加', sport: true }); s.expCats[1].sport = !s.expCats[1].sport; });
    const want = (await S()).expCats[1].sport; await settle();
    assert.strictEqual(await e.locator('input[type=text]').first().inputValue(), '直した名前');
    assert.ok(await e.evaluate(x => x.open), '開いたまま');
    await e.getByRole('button', { name: '保存' }).click(); await settle();
    const after = (await S()).expCats;
    assert.deepStrictEqual(after.map(c => c.name), ['直した名前', ...before.slice(1), 'Macで追加']);
    assert.strictEqual(after[1].sport, want, '届いた区分の変更を戻さない');
    assert.strictEqual(await page.locator('#view [data-dirty]').count(), 0);
  });

  await step('D4. 届いた削除は保存しても戻らない。続けて2回保存しても二重にならない', async () => {
    const e = ed('支払い方法'); await e.locator('summary').click();
    const gone = (await S()).methods.slice(-1)[0];
    await e.getByRole('button', { name: '追加' }).click(); await e.locator('input[type=text]').last().fill('新しい方法'); await blur();
    await remote(s => { s.methods = s.methods.slice(0, -1); }); await settle();
    await e.getByRole('button', { name: '保存' }).click();
    let m = (await S()).methods; assert.ok(!m.includes(gone), gone + ' は消えたまま'); assert.strictEqual(m.filter(x => x === '新しい方法').length, 1);
    await settle();
    const e2 = ed('支払い方法'); if (!(await e2.evaluate(x => x.open))) await e2.locator('summary').click();
    await e2.locator('button[aria-label="削除"]').last().click(); await e2.getByRole('button', { name: '保存' }).click(); await settle();
    m = (await S()).methods; assert.ok(!m.includes('新しい方法'), '消した項目が戻らない');
  });

  await step('D5. チケットのルール・企業名・勘定科目は、直した欄だけを保存する', async () => {
    await page.fill('#tk-unitPrice', '7000'); await page.fill('#cf-company', '新しい会社');
    await page.locator('#acc-section summary').click(); await page.fill('#acc-exp-credit', '未払金'); await blur();
    await remote(s => { s.ticket = Object.assign({}, s.ticket, { expiryMonths: 9 }); s.accountMap = Object.assign({}, s.accountMap, { taxClass: '対象外' }); }); await settle();
    assert.strictEqual(await page.inputValue('#tk-unitPrice'), '7000'); assert.strictEqual(await page.inputValue('#cf-company'), '新しい会社'); assert.strictEqual(await page.inputValue('#acc-exp-credit'), '未払金');
    await page.click('#tk-save'); await settle();
    assert.strictEqual(await page.inputValue('#cf-company'), '新しい会社', 'ほかの欄を保存しても残る');
    await page.click('#acc-save'); await settle();
    const s = await S();
    assert.strictEqual(s.ticket.unitPrice, 7000); assert.strictEqual(s.ticket.expiryMonths, 9);
    assert.strictEqual(s.accountMap.expCredit, '未払金'); assert.strictEqual(s.accountMap.taxClass, '対象外');
    assert.strictEqual(s.company, '元の会社', '保存を押していない欄は保存しない');
  });

  await step('D6. テンプレートを直している間に別のテンプレートが届いても、両方が残る', async () => {
    await page.locator('#tpl-section summary').click(); await page.fill('#tpl-recipient', '提出先A'); await blur();
    await remote(s => { const l = Fin.templates(s).map(t => JSON.parse(JSON.stringify(t))); l.push(Object.assign(JSON.parse(JSON.stringify(l[0])), { id: 'tpl_mac', name: 'Macのテンプレート' })); s.settleTemplates = l; }); await settle();
    assert.strictEqual(await page.inputValue('#tpl-recipient'), '提出先A');
    await page.click('#tpl-save'); await settle();
    const l = await page.evaluate(() => Fin.templates(Store.st.settings).map(t => [t.id, t.name, t.recipient || '']));
    assert.strictEqual(l[0][2], '提出先A'); assert.ok(l.some(t => t[0] === 'tpl_mac'), '届いたテンプレートが残る');
  });

  await step('D7. 保存前の入力がある間は、新しい版への自動の切り替えを待つ。保存すると待たない', async () => {
    assert.strictEqual(await page.inputValue('#cf-company'), '新しい会社');
    assert.strictEqual(await page.evaluate(() => Updater.busyReason(true)), 'draft');
    await page.locator('#cf-company').locator('xpath=ancestor::section').getByRole('button', { name: '保存' }).click(); await settle();
    assert.strictEqual((await S()).company, '新しい会社');
    assert.notStrictEqual(await page.evaluate(() => Updater.busyReason(true)), 'draft');
  });

  assert.deepStrictEqual(errors, []);
  await browser.close(); srv.kill();
  const ok = results.filter(Boolean).length; console.log(`\n${ok}/${results.length} passed`); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
