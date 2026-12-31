/* 精算先の団体の区別（K-15 の8「精算先の管理」）の E2E。データはすべて架空。
   O1. 精算先を使わなければ、画面・Excel の列・保存の形はいままでと同じ
   O2. 支出の入力で団体名を入れられ、次からボタンで選べる。負担区分を変えると消える
   O3. 経費精算の画面を団体ごとに絞れ、金額・件数・申請が団体ごとに分かれる。違う団体を混ぜて申請できない
   O4. 精算書と Excel を団体ごとに出せる。会社への立替には影響しない
   実行: node test/org-e2e.js（ORG_E2E_PORT、既定 8956。ORG_BROWSER=webkit） */
const pw = require('playwright'), { spawn } = require('child_process'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.ORG_BROWSER === 'webkit', PORT = +process.env.ORG_E2E_PORT || 8956, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); } }
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo' }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
  const show = async (target, tab) => { await page.evaluate(([t, b]) => { Sheet.closeAll(true); V.settle.target = t; V.settle.tab = b; V.settle.org = ''; V.settle.picked.clear(); location.hash = '#home'; }, [target, tab || 'unfiled']); await page.waitForTimeout(100); await page.evaluate(() => { location.hash = '#settle'; }); await page.waitForSelector('#settle-target'); };
  const org = name => page.locator('#settle-orgs button', { hasText: name }).first().click();
  const edit = async (id, f) => { await page.evaluate(id => { Sheet.closeAll(true); openTxForm('exp', Store.st.tx.get(id)); }, id); await page.waitForSelector('#tx-save'); await f(); await page.click('#tx-save'); await page.waitForSelector('#tx-save', { state: 'detached' }); return page.evaluate(id => Store.st.tx.get(id), id); };
  await page.evaluate(async () => {
    const mk = (id, jpy, burden) => Store.put('tx', { id, kind: 'exp', date: '2027-02-01', cur: 'JPY', rate: 1, amount: jpy, jpy, cat: '交通費', payee: '架空商店' + id, burden, settle: { status: 'unfiled' }, tripId: 'T', receiptIds: [] });
    Store.put('misc', { id: 'T', _t: 'trip', name: '架空オープン', start: '2027-02-01', end: '2027-02-03' });
    mk('a', 1000, 'adv_other'); mk('b', 2000, 'adv_other'); mk('c', 4000, 'adv_other'); mk('k', 8000, 'adv_company'); await Store.flush();
  });
  await step('O1. 使わなければ、いままでと同じ', async () => {
    await show('adv_other'); assert.strictEqual(await page.locator('#settle-orgs').count(), 0);
    const cols = await page.evaluate(() => [settleRows(Store.txs()), IO.txRows(Store.txs())].map(r => '精算先' in r[0])); assert.deepStrictEqual(cols, [false, false]);
    const t = await edit('c', async () => {}); assert.ok(!('claimTo' in t));
  });
  await step('O2. 団体名を入れられ、次からボタンで選べる。負担区分を変えると消える', async () => {
    assert.strictEqual((await edit('a', () => page.fill('#f-claimto', '架空協会'))).claimTo, '架空協会');
    assert.strictEqual((await edit('b', () => page.locator('#f-claimto-names button', { hasText: '架空協会' }).click())).claimTo, '架空協会');
    assert.strictEqual((await edit('c', () => page.fill('#f-claimto', '架空クラブ'))).claimTo, '架空クラブ');
    await page.evaluate(() => { Sheet.closeAll(true); openTxForm('exp', Store.st.tx.get('k')); }); await page.waitForSelector('#tx-save'); assert.ok(!(await page.isVisible('#f-claimto')));
    let t = await edit('b', () => page.click('#f-burden [data-v="self"]')); assert.ok(!('claimTo' in t)); t = await edit('b', async () => { await page.click('#f-burden [data-v="adv_other"]'); await page.fill('#f-claimto', '架空協会'); }); assert.strictEqual(t.claimTo, '架空協会');
  });
  await step('O3. 団体ごとに絞れ、申請が分かれる。違う団体を混ぜて申請できない', async () => {
    await show('adv_other'); await page.click('#pick-all'); assert.ok(/3件 ¥7,000/.test(await page.textContent('.pick-sum'))); await page.click('#pick-file'); assert.strictEqual(await page.locator('#bt-ok').count(), 0);
    await org('架空協会'); await page.click('#pick-all'); assert.ok(/2件 ¥3,000/.test(await page.textContent('.pick-sum'))); await page.click('#pick-file'); assert.ok(/架空協会/.test(await page.inputValue('#bt-title'))); await page.click('#bt-ok'); await page.waitForSelector('.batch');
    assert.ok(/¥3,000/.test(await page.textContent('.stats'))); await org('架空クラブ'); assert.strictEqual(await page.locator('.batch').count(), 0); assert.ok(/¥4,000/.test(await page.textContent('.stats')));
    await org('すべて'); assert.strictEqual(await page.locator('.batch').count(), 1); assert.ok(/¥7,000/.test(await page.textContent('.stats')));
    await show('adv_company'); assert.strictEqual(await page.locator('#settle-orgs').count(), 0); assert.ok(/¥8,000/.test(await page.textContent('.stats')));
    if (process.env.SHOT) { await show('adv_other', 'filed'); await org('架空協会'); await page.waitForTimeout(3500); await page.screenshot({ path: process.env.SHOT }); }
  });
  await step('O4. 精算書と Excel を団体ごとに出せる', async () => {
    await page.evaluate(() => { Sheet.closeAll(true); openSettleExport({ scope: 'trip', id: 'T', burdens: ['adv_company', 'adv_other'], org: '架空クラブ' }); }); await page.waitForSelector('#se-org');
    assert.ok(/合計金額\s*¥12,000/.test(await page.innerText('#se-preview'))); await page.selectOption('#se-org', ''); assert.ok(/合計金額\s*¥12,000/.test(await page.innerText('#se-preview')), 'ほかの申請に入っている分は出ない');
    const r = await page.evaluate(() => settleRows(Store.txs().filter(t => t.burden === 'adv_other')).map(x => x['精算先']).sort()); assert.deepStrictEqual(r, ['架空クラブ', '架空協会', '架空協会']);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); assert.deepStrictEqual(errors, []);
  });
  await browser.close(); srv.kill();
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
