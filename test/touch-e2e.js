/* iPhone のタッチ操作の E2E。WebKit（Safari と同じエンジン）があれば WebKit と Chromium の両方で、iPhone の画面・タッチを再現して実行する。
   すべての選択ボタン（通貨・カテゴリー・負担区分・支払方法・遠征・プロジェクト・管理区分・確定申告・収入区分・入金状況など）を
   実際にタップ → 濃い色で選択表示 → 保存 → 開き直して選択が残っていることまで確認する。
   2026-12 の不具合（iPhone で JPY 以外の通貨ボタンが反応しない）の再発防止。
   実行: node test/touch-e2e.js   （WebKit は `npx playwright install webkit` で入る。無ければ Chromium のみで実行し、その旨を表示） */
const pw = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const PORT = +process.env.TOUCH_E2E_PORT || 8774, BASE = `http://localhost:${PORT}/keihi-app/`;
const results = [];
let beforeStep = null;
async function step(name, f) {
  try { if (beforeStep) await beforeStep(); await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.message).split('\n').slice(0, 10).join('\n     ')); }
}
function webkitAvailable() { try { return fs.existsSync(pw.webkit.executablePath()); } catch (e) { return false; } }

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  const engines = [['chromium', { executablePath: '/opt/pw-browsers/chromium' }]];
  if (webkitAvailable()) engines.unshift(['webkit', {}]); else console.log('（WebKit が無いため Chromium のみで実行します。npx playwright install webkit で追加できます）');

  for (const [engine, launchOpts] of engines) {
    const browser = await pw[engine].launch(launchOpts);
    // Service Worker は止める（WebKit では Service Worker 経由の通信を差し替えられないため。オフライン起動・キャッシュは real-e2e で確認）
    const devOpts = Object.assign({}, pw.devices['iPhone 13']); delete devOpts.defaultBrowserType;
    const ctx = await browser.newContext({ ...devOpts, serviceWorkers: 'block' });
    await require('./send-ok')(ctx);
    let fxCalls = 0, fxDown = false;
    // 為替APIは本物の代わりに固定レートを返す（ネットワーク遮断時は失敗させる）。Service Worker 経由の通信も捕まえるため ctx.route
    await ctx.route(/api\.frankfurter\.app/, route => { if (fxDown) return route.abort('internetdisconnected'); fxCalls++; const cur = (route.request().url().match(/from=([A-Z]{3})/) || [])[1]; route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ amount: 1, base: cur, date: '2026-11-20', rates: { JPY: { USD: 150, EUR: 160, GBP: 190 }[cur] || 100 } }) }); });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])');
    await page.evaluate(() => {
      Store.saveSettings({ currencies: ['JPY', 'USD', 'EUR', 'GBP'], scopes: ['個人', '会社'] });
      Store.put('misc', { id: 'tt-trip1', _t: 'trip', name: 'タッチ遠征A', start: '2026-01-01', end: '2026-01-05' });
      Store.put('misc', { id: 'tt-trip2', _t: 'trip', name: 'タッチ遠征B', start: '2026-02-01', end: '2026-02-05' });
      Store.put('misc', { id: 'tt-proj1', _t: 'proj', name: 'タッチPJ', scope: '個人' });
    });
    const E = '[' + engine + '] ';
    beforeStep = () => page.evaluate(() => Sheet.closeAll());
    const tap = async (grid, label) => {
      const g = page.locator('#' + grid);
      const btn = g.locator('.pick-btn[data-v], button[data-v]').filter({ hasText: label }).first();
      if (!(await btn.count())) { const more = g.locator('.pick-btn.more'); if (await more.count()) await more.tap(); }
      await g.locator('.pick-btn[data-v], button[data-v]').filter({ hasText: label }).first().tap();
    };
    const sel = grid => page.evaluate(id => { const g = document.getElementById(id); const on = [...g.querySelectorAll('.on')]; return { value: g.value, on: on.map(b => b.textContent), dark: on[0] ? getComputedStyle(on[0]).backgroundColor : null }; }, grid);
    const openMore = async () => { const d = page.locator('#tx-form details.more'); if (await d.count() && !(await d.evaluate(x => x.open))) await d.locator('summary').tap(); };

    await step(E + 'T1. ボタンの並びが <label> の中に無い（iPhone でタップが先頭のボタンに回される原因）— 支出・収入・遠征・プロジェクト・支援者の各入力画面', async () => {
      const bad = [];
      for (const open of ["openTxForm('exp')", "openTxForm('inc')", 'openTripForm(null)', 'openProjForm(null)', 'openSupForm(null)']) {
        await page.evaluate(o => { Sheet.closeAll(); eval(o); }, open); await page.waitForTimeout(200);
        const n = await page.evaluate(() => [...document.querySelectorAll('label')].filter(l => l.querySelectorAll('button').length > 0).map(l => l.textContent.slice(0, 20)));
        if (n.length) bad.push(open + ': ' + n.join(' | '));
      }
      await page.evaluate(() => Sheet.closeAll());
      for (const hash of ['home', 'tx', 'receipts', 'analysis', 'settle', 'card', 'trips', 'projects', 'tickets', 'config', 'export', 'tax', 'import']) {
        await page.evaluate(x => { location.hash = x; }, hash); await page.waitForTimeout(250);
        const n = await page.evaluate(() => [...document.querySelectorAll('label')].filter(l => l.querySelectorAll('button').length > 0).map(l => l.textContent.slice(0, 20)));
        if (n.length) bad.push('#' + hash + ': ' + n.join(' | '));
      }
      assert.deepStrictEqual(bad, []);
    });

    await step(E + 'T2. 通貨: すべての通貨ボタンがタップで反応し、選んだ通貨だけが濃い色になり、レートの自動取得と円換算が行われる（小数・カンマ小数も正しく）', async () => {
      await page.evaluate(() => openTxForm('exp')); await page.waitForSelector('#f-cur');
      await page.locator('#f-amount').fill('12.34');
      for (const c of ['USD', 'EUR', 'GBP', 'JPY', 'USD']) {
        await tap('f-cur', c);
        const s = await sel('f-cur');
        assert.strictEqual(s.value, c, c + ' をタップしたのに ' + s.value); assert.deepStrictEqual(s.on, [c]);
        assert.ok(s.dark && s.dark !== 'rgba(0, 0, 0, 0)' && !/255, 255, 255/.test(s.dark), '濃い色になっていない: ' + s.dark);
      }
      await page.waitForFunction(() => document.querySelector('#f-rate').value === '150');
      assert.strictEqual(await page.inputValue('#f-jpy'), '1851'); // 12.34 × 150
      await page.locator('#f-amount').fill('28,50'); // 欧州式の小数（地域設定が欧州の iPhone の数字キー）
      await page.waitForFunction(() => document.querySelector('#f-jpy').value === '4275');
      assert.ok(fxCalls >= 1);
    });

    await step(E + 'T3. 支出のすべての選択ボタン（カテゴリー・負担区分・精算状況・支払方法・遠征・プロジェクト・確定申告・管理区分）をタップ → 保存 → 開き直しても通貨・小数・選択が残る', async () => {
      await page.evaluate(() => openTxForm('exp')); await page.waitForSelector('#f-cur');
      await tap('f-cur', 'USD'); await page.locator('#f-amount').fill('28,50');
      await page.waitForFunction(() => document.querySelector('#f-jpy').value === '4275');
      await page.fill('#f-payee', 'タッチ商店');
      await page.evaluate(() => { const d = document.querySelector('#f-date'); d.value = '2026-01-03'; d.dispatchEvent(new Event('input', { bubbles: true })); });
      await tap('f-cat', '交通費'); await tap('f-burden', '会社立替'); await tap('f-settle', '申請済み');
      await tap('f-method', '現金'); await tap('f-trip', 'タッチ遠征B'); await tap('f-proj', 'タッチPJ');
      await openMore(); await tap('f-tax', '申告対象'); await tap('f-scope', '会社');
      for (const [g, v] of [['f-cat', '交通費'], ['f-burden', 'adv_company'], ['f-settle', 'filed'], ['f-method', '現金'], ['f-trip', 'tt-trip2'], ['f-proj', 'tt-proj1'], ['f-tax', 'target'], ['f-scope', '会社'], ['f-cur', 'USD']]) {
        const s = await sel(g); assert.strictEqual(s.value, v, g + ' の選択が ' + s.value); assert.strictEqual(s.on.length, 1, g + ' の濃い色のボタンが ' + s.on.length + '個');
      }
      await page.locator('#tx-save').tap();
      await page.waitForFunction(() => Store.txs().some(t => t.payee === 'タッチ商店'));
      const t = await page.evaluate(() => Store.txs().find(t => t.payee === 'タッチ商店'));
      assert.deepStrictEqual([t.cur, t.amount, t.rate, t.jpy, t.cat, t.burden, t.settle && t.settle.status, t.method, t.tripId, t.projId, t.tax, t.scope],
        ['USD', 28.5, 150, 4275, '交通費', 'adv_company', 'filed', '現金', 'tt-trip2', 'tt-proj1', 'target', '会社']);
      await page.evaluate(id => openTxForm('exp', Store.st.tx.get(id)), t.id); await page.waitForSelector('#f-cur');
      assert.strictEqual((await sel('f-cur')).value, 'USD', '開き直したら通貨が戻った');
      assert.deepStrictEqual((await sel('f-cur')).on, ['USD']);
      assert.strictEqual(num(await page.inputValue('#f-amount')), 28.5);
      // 再編集: 通貨と区分を変えて保存 → 反映
      await tap('f-cur', 'EUR'); await page.waitForFunction(() => document.querySelector('#f-rate').value === '160');
      await tap('f-cat', '食費'); await tap('f-burden', '自己負担');
      await page.locator('#tx-save').tap(); await page.waitForTimeout(300);
      const t2 = await page.evaluate(id => Store.st.tx.get(id), t.id);
      assert.deepStrictEqual([t2.cur, t2.rate, t2.jpy, t2.cat, t2.burden], ['EUR', 160, 4560, '食費', 'self']);
    });

    await step(E + 'T4. オフライン: 通貨を変更でき、レートが取れなくても保存でき、保存後も通貨が JPY に戻らない', async () => {
      await ctx.setOffline(true); fxDown = true;
      await page.evaluate(() => { const S = Store.st.settings; Store.saveSettings({ rates: Object.assign({}, S.rates, { GBP: 0 }) }); localStorage.removeItem('kh_fx_cache_v1'); openTxForm('exp'); });
      await page.waitForSelector('#f-cur');
      await page.locator('#f-amount').fill('9.99'); await page.fill('#f-payee', 'オフライン商店');
      await tap('f-cur', 'GBP');
      assert.strictEqual((await sel('f-cur')).value, 'GBP');
      await page.waitForFunction(() => /取得できませんでした|暫定/.test(document.querySelector('#tx-form .fx-box .note').textContent), null, { timeout: 15000 })
        .catch(async e => { throw new Error('レート取得失敗の案内が出ない: ' + await page.evaluate(() => [document.querySelector('#tx-form .fx-box .note').textContent, document.querySelector('#f-rate').value, navigator.onLine])); });
      await tap('f-cat', '食費');
      await page.locator('#tx-save').tap();
      await page.waitForFunction(() => Store.txs().some(t => t.payee === 'オフライン商店'));
      const t = await page.evaluate(() => Store.txs().find(t => t.payee === 'オフライン商店'));
      assert.strictEqual(t.cur, 'GBP'); assert.strictEqual(t.amount, 9.99);
      assert.ok(t.rateMissing || t.rate > 0, 'レート未確定の印も暫定レートも無い');
      await page.evaluate(id => openTxForm('exp', Store.st.tx.get(id)), t.id); await page.waitForSelector('#f-cur');
      assert.strictEqual((await sel('f-cur')).value, 'GBP');
      await page.evaluate(() => Sheet.closeAll());
      await ctx.setOffline(false); fxDown = false;
    });

    await step(E + 'T5. 収入: カテゴリー・入金状況・収入の種類・所得の区分・プロジェクトをタップ → 保存 → 開き直しても残る', async () => {
      await page.evaluate(() => openTxForm('inc')); await page.waitForSelector('#f-amount');
      await page.locator('#f-amount').fill('50000'); await page.fill('#f-payee', 'タッチ収入');
      await tap('f-cat', '講演'); await tap('f-paystatus', '入金済み'); await tap('f-proj', 'タッチPJ');
      await openMore(); await tap('f-inctype', '現物支援'); await tap('f-cls', '給与');
      await page.locator('#tx-save').tap();
      await page.waitForFunction(() => Store.txs().some(t => t.payee === 'タッチ収入'));
      const t = await page.evaluate(() => Store.txs().find(t => t.payee === 'タッチ収入'));
      assert.deepStrictEqual([t.cat, t.payStatus, t.incType, t.incCls, t.projId], ['講演', 'paid', 'inkind', 'salary', 'tt-proj1']);
      await page.evaluate(id => openTxForm('inc', Store.st.tx.get(id)), t.id); await page.waitForSelector('#f-cls', { state: 'attached' });
      for (const [g, v] of [['f-cat', '講演'], ['f-paystatus', 'paid'], ['f-inctype', 'inkind'], ['f-cls', 'salary'], ['f-proj', 'tt-proj1']]) assert.strictEqual((await sel(g)).value, v, g);
      await page.evaluate(() => Sheet.closeAll());
    });

    await step(E + 'T6. 遠征・プロジェクトの入力画面の選択ボタンもタップで選べて保存される', async () => {
      await page.evaluate(() => openTripForm(null)); await page.waitForTimeout(300);
      const grids = await page.evaluate(() => [...document.querySelectorAll('.sheet .pick-grid, .sheet .seg')].map(g => g.id).filter(Boolean));
      for (const id of grids) {
        const btns = page.locator('#' + id + ' button[data-v]'); const n = await btns.count(); if (n < 2) continue;
        const target = btns.nth(n - 1); const v = await target.getAttribute('data-v'); await target.tap();
        assert.strictEqual(String((await sel(id)).value), v, id + ' がタップで変わらない');
      }
      await page.evaluate(() => Sheet.closeAll(true));
      await page.evaluate(() => openProjForm(null)); await page.waitForTimeout(300);
      const pgrids = await page.evaluate(() => [...document.querySelectorAll('.sheet .pick-grid, .sheet .seg')].map(g => g.id).filter(Boolean));
      for (const id of pgrids) {
        const btns = page.locator('#' + id + ' button[data-v]'); const n = await btns.count(); if (n < 2) continue;
        const target = btns.nth(n - 1); const v = await target.getAttribute('data-v'); await target.tap();
        assert.strictEqual(String((await sel(id)).value), v, id + ' がタップで変わらない');
      }
      await page.evaluate(() => Sheet.closeAll(true));
      assert.deepStrictEqual(errors.filter(e => !/frankfurter|access control|Load failed|Failed to fetch|NetworkError/i.test(e)), []);
    });
    await step(E + 'T7. カード明細の照合（v2.12.0）: 件数のタップで一覧切替・行の選択・まとめて操作（保留）・候補の行をタップで選択・領収書の画像はタップで表示（行の選択に回されない）', async () => {
      await page.evaluate(async () => {
        const jpg = await new Promise(res => { const c = document.createElement('canvas'); c.width = 40; c.height = 40; c.getContext('2d').fillRect(0, 0, 40, 40); c.toBlob(res, 'image/jpeg'); });
        // Playwright の WebKit の一時的な環境では IndexedDB に画像を保存できない。そのときは画像なしの領収書（表示画面は開く）でタップの振り分けだけを確かめる
        let ref = {}; try { ref = await Store.saveImage('tt-rc1', jpg); } catch (e) { ref = {}; }
        Store.put('rc', Object.assign({ id: 'tt-rc1', status: 'done', name: 'r', size: jpg.size, txId: 'tt-c1' }, ref));
        const E = o => Store.put('tx', Object.assign({ kind: 'exp', cur: 'JPY', method: 'クレジットカード', burden: 'self', tax: 'target', taxRatio: 100, receiptIds: [] }, o));
        E({ id: 'tt-c1', date: '2026-03-02', payee: 'コンビニA 渋谷店', amount: 1000, jpy: 1000, receiptIds: ['tt-rc1'] });
        E({ id: 'tt-c2', date: '2026-03-03', payee: 'コンビニB 新宿店', amount: 1000, jpy: 1000 });
        await Promise.all(['tt-c1', 'tt-c2', 'tt-rc1'].map(id => Store.written(id).catch(() => null)));
        CardUI.imp = null; CardSession.clear();
      });
      await page.evaluate(() => { location.hash = 'card'; }); await page.waitForSelector('#ci-json');
      await page.locator('#ci-json').tap();
      await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
      await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }));
      await page.fill('#ci-ai-answer', JSON.stringify({ batch: 'S260301-TTTT', kind: 'card_statement', lines: [{ date: '2026-03-02', payee: 'コンビニ', amount_jpy: 1000 }, { date: '2026-03-05', payee: 'ドラッグストア', amount_jpy: 2200 }] }));
      await page.locator('#ci-ai-import').tap();
      await page.waitForSelector('#cm-session');
      await page.locator('#cm-tab [data-v="review"]').tap();
      await page.waitForSelector('#cm-body[data-tab="review"]');
      const ln = page.locator('.cm-line[data-cat="review"]').first();
      // 候補の行をタップで選び直す（2件の候補のうち最有力でない方）
      await ln.locator('details.cm-more > summary').tap();
      const other = await page.evaluate(() => { const r = CardUI.imp.results[0]; return r.cands.find(c => c.id !== r.best).id; });
      await ln.locator('.cm-row[data-cand="' + other + '"] .cm-cstore').tap();
      assert.strictEqual(await page.evaluate(() => CardUI.imp.sel.get(CardUI.imp.results[0].line.idx)), other, '候補の行をタップしても選べない');
      // 領収書の画像をタップ → 画像が開き、選択は変わらない
      const rcBtn = page.locator('.cm-line[data-cat="review"] .cm-rcbtn[data-rc="tt-rc1"]').first();
      await rcBtn.tap();
      await page.waitForSelector('.sheet .viewer');
      await page.evaluate(() => Sheet.closeAll());
      assert.strictEqual(await page.evaluate(() => CardUI.imp.sel.get(CardUI.imp.results[0].line.idx)), other, '領収書の画像のタップが行の選択に回された');
      // 行を選んで保留
      // v2.14.0: 候補を選ぶと確定対象にチェックが入る → 下部の「保留」で保留に
      assert.strictEqual(await page.evaluate(() => CardUI.picked.size), 1, '選んだ行が確定対象にならない');
      await page.locator('#cm-hold-sel').tap();
      assert.strictEqual(await page.evaluate(() => CardUI.imp.hold.size), 1, '保留にならない');
      assert.strictEqual(await page.textContent('#cm-tab [data-v="hold"] .cm-cat-n'), '1');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, '横にはみ出す');
      await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); });
    });
    await browser.close();
  }
  srv.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（タッチ操作） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });

function num(v) { return parseFloat(String(v).replace(',', '.')); }
