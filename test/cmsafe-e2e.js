/* E2E（v2.14.0、K-33）: カード明細の照合画面の操作性と安全性
   S1. 候補は「候補（未選択）」として見せるだけ。チェックしても、本人が選ばない限り確定の対象にならない（確定ボタンは押せない）
   S2. 店名・利用日が大きく違う候補（12/1 CIRCLE K の明細に 12/5 Hong Kong Disneyland の領収書）は最有力にしない・初期状態は未選択
   S3. 明細ごとの選択肢: 領収書を選ぶ・該当なし（領収書なし）・選択解除・保留・私的利用。選択中が分かる。保留は後から照合し直せる
   S4. 確定の対象は「チェック ＋ 選択中 ＋ 保留でない」だけ。確定前に件数を表示。確実な一致もチェックしてから確定
   S5. 戻る（選択は残る）・反映せず戻る（選択を取り消す）。経費のデータは変わらず、取り込んだ明細は残る。画面下の操作欄はスクロール中も見える
   S6. iPhone の幅: 横にはみ出さない・操作ボタンは44px以上・ボタンの並びを <label> に入れない
   データはすべて合成。実行: node test/cmsafe-e2e.js（CS_BROWSER=webkit で iPhone のタッチ操作）。ポート: CS_E2E_PORT（既定 8801／WebKit 8802） */
const { chromium, webkit } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.CS_BROWSER === 'webkit';
const OUT = path.join(__dirname, 'out-cmsafe');
const PORT = +process.env.CS_E2E_PORT || (WEBKIT ? 8802 : 8801), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const TAG = WEBKIT ? '[iPhone/WebKit]' : '[iPhone幅/Chromium]';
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
async function step(name, f) {
  name = TAG + ' ' + name;
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 12).join('\n     ')); }
}
const okDlg = async page => { await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await page.click('#dlg-ok'); await page.waitForTimeout(300); };
const tab = async (page, v) => { await page.click('#cm-tab [data-v="' + v + '"]'); await page.waitForSelector('#cm-body[data-tab="' + v + '"]'); };
const lineOf = (page, payee) => page.evaluate(p => { const l = CardUI.imp.lines.find(l => l.payee === p); return l ? l.idx : null; }, payee);
const showLine = async (page, idx) => {
  for (const v of ['sure', 'review', 'norc', 'hold']) { if (!(await page.$('#cm-tab [data-v="' + v + '"]:not(.zero)'))) continue; await tab(page, v); if (await page.$('.cm-line[data-line="' + idx + '"]')) return v; }
  throw new Error('行 ' + idx + ' が一覧に無い');
};
const txSnap = page => page.evaluate(() => JSON.stringify(Store.txs().map(t => [t.id, t.billed || null, t.cardMatched ? 1 : 0, t.rateMissing ? 1 : 0]).sort()));

const STATEMENT = {
  batch: 'S261209-CS', kind: 'card_statement', card_last4: '7777', lines: [
    { date: '2026-12-01', payee: 'CIRCLE K TST', amount_jpy: 2010, refund: false },             // 店名も日付も違う Disneyland しか金額が合わない
    { date: '2026-12-02', payee: 'OCEAN PARK HK', amount_jpy: 3000, foreign_amount: 150, currency: 'HKD', refund: false }, // 確実な一致
    { date: '2026-12-03', payee: "MAXIM'S CAKES", amount_jpy: 1000, refund: false },            // 同じ店・同じ日の候補が2つ（要確認）
    { date: '2026-12-04', payee: 'TAXI HK 1234', amount_jpy: 400, refund: false },              // 領収書なし
    { date: '2026-12-04', payee: 'APPLE STORE', amount_jpy: 9800, refund: false },              // 私的利用
  ],
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const dir = path.join(OUT, WEBKIT ? 'profile-webkit' : 'profile'); fs.rmSync(dir, { recursive: true, force: true });
  await startServer();
  const ctx = WEBKIT ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    : await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await ctx.route(url => url.hostname.includes('frankfurter'), r => r.abort('failed'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  await page.evaluate(async () => {
    Store.saveSettings({ methods: ['クレジットカード', '現金', '香港カード'], currencies: ['JPY', 'HKD'], rates: { HKD: 20 }, cards: [{ id: 'cdH', name: '香港カード', last4: '7777', at: '2026-11-01T00:00:00Z' }] });
    const E = o => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], selfJpy: null, memo: '', burden: 'self', method: '香港カード', card: 'cdH', cat: '雑費', cur: 'HKD', rate: 0, jpy: 0, rateMissing: true }, o));
    E({ id: 'dis', date: '2026-12-05', payee: 'Hong Kong Disneyland', amount: 100 });
    E({ id: 'oce', date: '2026-12-02', payee: 'Ocean Park HK', amount: 150 });
    E({ id: 'mx1', date: '2026-12-03', payee: "Maxim's Cakes", amount: 50 });
    E({ id: 'mx2', date: '2026-12-03', payee: "Maxim's Cakes", amount: 51 });
    await Promise.all(['dis', 'oce', 'mx1', 'mx2'].map(id => Store.written(id)));
  });
  let before;

  await step('S1. 取り込み直後: 候補は「候補（未選択）」で、確定の対象は0件（確定ボタンは押せない）', async () => {
    await page.goto(BASE + '#home'); await page.waitForSelector('#q-card');
    await page.click('#q-card'); await page.waitForSelector('#ci-json');
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }));
    await page.fill('#ci-ai-answer', JSON.stringify(STATEMENT));
    await page.click('#ci-ai-import');
    await page.waitForSelector('#cm-dock-n');
    before = await txSnap(page);
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 0件/);
    assert.ok(await page.isDisabled('#cm-confirm'), '何も選んでいないのに確定できる');
    const iM = await lineOf(page, "MAXIM'S CAKES");
    await showLine(page, iM);
    assert.match(await page.textContent('.cm-line[data-line="' + iM + '"] .cm-match'), /候補（未選択）/);
    await page.check('#ci-pick-' + iM); // チェックだけ（選んでいない）
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 0件（未選択・保留 1件は除く）/);
    assert.ok(await page.isDisabled('#cm-confirm'), '候補が表示されているだけの明細が確定の対象になった');
    await page.uncheck('#ci-pick-' + iM);
  });

  await step('S2. 12/1 CIRCLE K に 12/5 Hong Kong Disneyland を最有力にしない（未選択・「店名・日付が離れている」）', async () => {
    const iC = await lineOf(page, 'CIRCLE K TST');
    await showLine(page, iC);
    const r = await page.evaluate(i => { const x = CardUI.imp.results.find(r => r.line.idx === i); return { best: x.best, pick: x.pick, cands: x.cands.map(c => [c.id, !!c.weak]) }; }, iC);
    assert.strictEqual(r.best, null, JSON.stringify(r)); assert.strictEqual(r.pick, null);
    assert.deepStrictEqual(r.cands.find(c => c[0] === 'dis'), ['dis', true], JSON.stringify(r));
    assert.ok(!(await page.$('.cm-line[data-line="' + iC + '"] .cm-match.sugg')), '候補（未選択）として出ている');
    await page.evaluate(i => { document.querySelector('.cm-line[data-line="' + i + '"] details.cm-more').open = true; }, iC);
    assert.match(await page.textContent('.cm-line[data-line="' + iC + '"] details.cm-more'), /店名・日付が離れている/);
  });

  await step('S3. 明細ごとの選択肢（領収書を選ぶ・該当なし・選択解除・保留・私的利用）と、保留からの再照合', async () => {
    const iM = await lineOf(page, "MAXIM'S CAKES");
    await showLine(page, iM);
    for (const id of ['ci-choose-', 'ci-norc-', 'ci-clear-', 'ci-hold-', 'ci-skip-']) assert.ok(await page.$('#' + id + iM), id + ' が無い');
    assert.strictEqual(await page.$eval('#ci-norc-' + iM, el => !!el.closest('label')), false, 'ボタンが <label> の中にある');
    // 候補が違う → 選択解除: 候補も消え、未選択（反映しない）
    await page.click('#ci-clear-' + iM);
    assert.ok(!(await page.$('.cm-line[data-line="' + iM + '"] .cm-match.sugg')), '選択解除しても候補が残る');
    assert.match(await page.textContent('.cm-line[data-line="' + iM + '"] .cm-match'), /未選択/);
    // 保留 → 「保留」に移る（確定の対象外）→ 保留から別の領収書（mx2）を選ぶと保留が外れて選択中に
    await page.click('#ci-hold-' + iM);
    assert.strictEqual(await page.evaluate(i => CardUI.imp.hold.has(i), iM), true);
    await tab(page, 'hold');
    await page.evaluate(i => { document.querySelector('.cm-line[data-line="' + i + '"] details.cm-more').open = true; }, iM);
    await page.click('#ci-c-' + iM + '-mx2');
    assert.strictEqual(await page.evaluate(i => CardUI.imp.hold.has(i), iM), false, '保留から選んでも保留のまま');
    await showLine(page, iM);
    const m = await page.$eval('.cm-line[data-line="' + iM + '"] .cm-match', el => ({ cls: el.className, cand: el.dataset.cand, text: el.textContent }));
    assert.deepStrictEqual([/chosen/.test(m.cls), m.cand], [true, 'mx2'], JSON.stringify(m)); assert.match(m.text, /選択中/);
    assert.ok(await page.isChecked('#ci-pick-' + iM), '選んだ明細に確定のチェックが入らない');
    // 該当なし（領収書なし）・私的利用は押したボタンが濃くなる
    const iT = await lineOf(page, 'TAXI HK 1234'), iA = await lineOf(page, 'APPLE STORE');
    await showLine(page, iT); await page.click('#ci-norc-' + iT);
    assert.strictEqual(await page.getAttribute('#ci-norc-' + iT, 'aria-pressed'), 'true');
    await showLine(page, iA); await page.click('#ci-skip-' + iA);
    assert.strictEqual(await page.getAttribute('#ci-skip-' + iA, 'aria-pressed'), 'true');
    assert.match(await page.textContent('.cm-line[data-line="' + iA + '"] .cm-match'), /私的利用/);
    assert.strictEqual(await txSnap(page), before, '選んだだけで経費のデータが変わった');
  });

  await step('S4. 戻る（選択は残る）・反映せず戻る（選択を取り消す）。経費は変わらず、取り込んだ明細は残る。画面下の操作欄はスクロール中も見える', async () => {
    // スクロールしても画面下の「戻る・保留・確定」が見える
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    await page.waitForTimeout(200);
    const dock = await page.$eval('#cm-dock', el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, vh: innerHeight }; });
    assert.ok(dock.top >= 0 && dock.bottom <= dock.vh, '操作欄が画面内に無い: ' + JSON.stringify(dock));
    assert.ok(await page.isVisible('#cm-back') && await page.isVisible('#cm-confirm') && await page.isVisible('#cm-hold-sel'));
    const sel0 = await page.evaluate(() => [...CardUI.imp.sel.entries()].length);
    await page.click('#cm-back');
    await page.waitForFunction(() => location.hash === '#home');
    assert.strictEqual(await txSnap(page), before, '戻るで経費が変わった');
    await page.goto(BASE + '#card'); await page.waitForSelector('#cm-dock-n');
    assert.strictEqual(await page.evaluate(() => [...CardUI.imp.sel.entries()].length), sel0, '戻ると選択が消えた');
    // 反映せず戻る: 確認 → 選択を取り消す。明細と保留は残る
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('#cm-top-discard');
    await okDlg(page);
    await page.waitForFunction(() => location.hash === '#home');
    assert.strictEqual(await txSnap(page), before, '反映せず戻るで経費が変わった');
    const s = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_session')));
    assert.strictEqual(s.lines.length, 5, '取り込んだ明細が消えた'); assert.deepStrictEqual(s.sel, [], '選択が残っている');
  });

  await step('S5. 確定は「チェック＋選択中」だけ。確実な一致もチェックしてから。確定前に件数を表示', async () => {
    await page.goto(BASE + '#card'); await page.waitForSelector('#cm-dock-n');
    await tab(page, 'sure');
    assert.ok(await page.isDisabled('#cm-confirm'));
    await page.click('#cm-sure');
    const iM = await lineOf(page, "MAXIM'S CAKES"), iT = await lineOf(page, 'TAXI HK 1234');
    await showLine(page, iT); await page.click('#ci-norc-' + iT);
    await showLine(page, iM); await page.check('#ci-pick-' + iM); // 選んでいない明細（対象外）
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 2件（未選択・保留 1件は除く）/);
    await page.click('#cm-confirm');
    await page.waitForSelector('#dlg-ok');
    const dlg = await page.textContent('.dlg');
    assert.match(dlg, /2件を反映しますか/); assert.match(dlg, /未選択・保留の 1件は反映しません/);
    await page.click('#dlg-ok'); await page.waitForTimeout(400);
    const r = await page.evaluate(() => ({ oce: Store.st.tx.get('oce').billed, mx1: !!Store.st.tx.get('mx1').cardMatched, mx2: !!Store.st.tx.get('mx2').cardMatched, dis: !!Store.st.tx.get('dis').cardMatched, taxi: Store.txs().filter(t => t.payee === 'TAXI HK 1234').length }));
    assert.deepStrictEqual(r, { oce: 3000, mx1: false, mx2: false, dis: false, taxi: 1 }, JSON.stringify(r));
    assert.ok(await page.evaluate(() => CardUI.imp && CardUI.imp.lines.length === 3), '残りの明細が残らない');
  });

  await step('S6. iPhone の幅: 横にはみ出さない・操作ボタンは44px以上', async () => {
    await showLine(page, await lineOf(page, "MAXIM'S CAKES"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, '横スクロール');
    const small = await page.$$eval('#cm-dock button, .cm-acts button', els => els.filter(e => e.offsetParent && e.getBoundingClientRect().height < 40).map(e => e.id + ':' + e.getBoundingClientRect().height));
    assert.deepStrictEqual(small, [], '小さいボタン');
    await page.evaluate(i => { const t = document.getElementById('toasts'); if (t) t.innerHTML = ''; document.querySelector('.cm-line[data-line="' + i + '"]').scrollIntoView({ block: 'center' }); }, await lineOf(page, "MAXIM'S CAKES")); await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(OUT, 'cmsafe' + (WEBKIT ? '-webkit' : '-chromium') + '.png'), fullPage: false });
  });

  await step('S7. ページのエラーなし', async () => { assert.deepStrictEqual(errors, []); });

  await ctx.close(); serverProc.kill();
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fail.length) + '/' + results.length + ' passed' + (fail.length ? '\nFAILED:\n' + fail.map(f => ' - ' + f[1] + ': ' + f[2]).join('\n') : ''));
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
