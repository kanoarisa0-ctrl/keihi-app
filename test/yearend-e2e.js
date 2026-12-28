/* 年またぎ（2027年1月1日の朝7時半・日本時間。UTC ではまだ12月31日）の E2E。端末の時計だけを進め、実ブラウザで実際の画面を操作する。
   Y1. ホームは新しい年の1月。新しい支出の利用日は 1/1（UTC の 12/31 にならない）で、前年の集計に入らない
   Y2. やること「確定申告の区分が未確認」は前年（経費計上日で判定）の件数で、押すと前年の画面が開く
   Y3. 確定申告の Excel（変更履歴の時刻は端末の時刻）と領収書の ZIP は、どちらも経費計上日の年でそろう
   Y4. 応援チケットの有効期限の初期値が、月末でも翌月にはみ出さない
   実行: node test/yearend-e2e.js（YE_BROWSER=webkit で Safari のエンジン） */
const pw = require('playwright');
const { spawn } = require('child_process');
const path = require('path'), assert = require('assert');
const WEBKIT = process.env.YE_BROWSER === 'webkit';
const PORT = +process.env.YE_E2E_PORT || (WEBKIT ? 8932 : 8931), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
async function step(name, f) {
  try { await f(); results.push(1); console.log('PASS', name); }
  catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 12).join('\n     ')); }
}
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const browser = WEBKIT ? await pw.webkit.launch() : await pw.chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo', locale: 'ja-JP' });
  await ctx.addInitScript(off => {
    const R = Date;
    class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
    Object.defineProperty(D, 'name', { value: 'Date' }); globalThis.Date = D;
  }, Date.parse('2026-12-31T22:30:00Z') - Date.now());
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });

  await page.evaluate(async () => {
    const tx = (id, date, o) => Store.put('tx', Object.assign({ id, kind: 'exp', date, cur: 'JPY', amount: 1000, rate: 1, jpy: 1000, payee: id, cat: '交通費', burden: 'self', tax: 'review', method: '現金' }, o));
    tx('dec', '2026-12-31'); tx('late', '2026-12-30', { bookDate: '2027-01-10' }); tx('early', '2027-01-01', { bookDate: '2026-12-31' });
    // 変更履歴は 2027-01-01 07:30（日本時間）＝ UTC では前日の 22:30
    tx('hist', '2026-11-01', { tax: 'target', hist: [{ at: '2026-12-31T22:30:00.000Z', c: { tax: ['review', 'target'] } }] });
    for (const id of ['late', 'early']) Store.put('rc', { id: 'rc_' + id, txId: id, status: 'done', created: '2026-12-31T00:00:00.000Z', name: id + '.png', type: 'image/png' });
    await Store.flush();
  });

  await step('Y1. ホームは2027年1月。新しい支出の利用日は 2027-01-01 で、2026年の集計は変わらない', async () => {
    await page.goto(BASE + '#home'); await page.waitForSelector('#period-label');
    assert.strictEqual((await page.textContent('#period-label')).replace(/\s/g, ''), '2027年1月');
    assert.strictEqual(await page.evaluate(() => today()), '2027-01-01');
    assert.strictEqual(await page.evaluate(() => txDefaults('exp').date), '2027-01-01');
    assert.strictEqual(await page.evaluate(() => Calc.summary(Store.txs(), Store.st.misc, Store.st.settings.expCats, '2026').paid), 3000);
  });

  await step('Y2. 確定申告の「要確認」は前年の経費計上日の分（2件）で、押すと2026年の画面が開く', async () => {
    const more = page.locator('#todo-more'); if (await more.count() && await more.isVisible()) await more.click();
    assert.strictEqual(await page.getAttribute('#todo-tax', 'data-count'), '2');
    // 保存の直後はホームが1回描き直される（scheduleRefresh）。押してから離すまでの間に描き直されるとタップが消えるため、落ち着くのを待つ（TODO.md「描き直し中のタップ」）
    await page.evaluate(() => new Promise(res => { let el = null, since = 0; const t = setInterval(() => { const now = document.querySelector('#todo-tax'); if (now !== el) { el = now; since = performance.now(); } else if (el && performance.now() - since > 600) { clearInterval(t); res(); } }, 50); }));
    await page.click('#todo-tax .home-todo-main');
    await page.waitForSelector('#tax-xlsx');
    assert.match(await page.textContent('#tax-xlsx'), /2026年/);
    assert.strictEqual(await page.locator('.pick-row .tx-row').count(), 2);
  });

  await step('Y3. 確定申告の Excel の変更履歴は端末の時刻。領収書の ZIP は Excel の「領収書一覧」と同じ範囲', async () => {
    const r = await page.evaluate(async () => {
      const wb = IO.taxWorkbook(2026), names = [];
      const img = Store.imageBlob; Store.imageBlob = async rc => { names.push(rc.id); return null; }; // 対象の選び方だけを見る（画像は読まない）
      const btn = document.querySelector('#tax-zip'); btn.click();
      await new Promise(res => setTimeout(res, 1500)); Store.imageBlob = img;
      return { hist: wb['修正履歴'][0]['変更日時'], list: wb['領収書一覧'].map(x => x['支払先']), names };
    });
    assert.strictEqual(r.hist, '2027-01-01 07:30');
    assert.deepStrictEqual(r.list, ['early']); assert.deepStrictEqual(r.names, ['rc_early']);
  });

  await step('Y4. 月末からの有効期限は、その月の末日で止まる', async () => {
    assert.deepStrictEqual(await page.evaluate(() => [addMonths('2026-08-31', 6), addMonths('2026-12-31', 12), addMonths('2028-02-29', 12), addMonths('2026-12-15', 1)]), ['2027-02-28', '2027-12-31', '2029-02-28', '2027-01-15']);
  });
  await step('画面のエラーが出ていない', async () => assert.deepStrictEqual(errors, []));

  await browser.close(); srv.kill();
  console.log('\n' + results.filter(Boolean).length + ' / ' + results.length + ' 件成功' + (WEBKIT ? '（WebKit）' : ''));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
