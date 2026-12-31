/* E2E（v2.8.0）: 外貨の領収書とカード明細の自動照合
   カードの登録（下4桁だけ）/ 外貨のカード払いは為替レートなしで保存でき「カード請求額未確定」/ ChatGPT の明細 JSON の取り込み /
   照合状況（照合済み・照合候補あり・領収書なし・カード明細未確定・要確認）/ 確実な一致の一括確定 / 返金 / 明細だけの利用の新規登録 /
   同じ明細を CSV でもう一度取り込んでも二重にならない / 申請済みは書き換えず要確認 / 領収書とカード明細の二重計上防止 /
   取り込み途中の保存（再読み込み後も続きから）/ 照合の解除 / 精算書の暫定表示。
   データはすべて合成（実在のカード明細・領収書は使わない）。
   実行: node test/card2-e2e.js（test/real-server.js を子プロセスで起動する）。ポート: CARD2_E2E_PORT（既定 8791） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-card2');
const PORT = +process.env.CARD2_E2E_PORT || 8791, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 12).join('\n     ')); }
}
const okDlg = async page => { await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await page.click('#dlg-ok'); await page.waitForTimeout(250); };
const tx = (page, id) => page.evaluate(id => Store.st.tx.get(id), id);
const tab = async (page, v) => { await page.click('#cm-tab [data-v="' + v + '"]'); await page.waitForSelector('#cm-body[data-tab="' + v + '"]'); };
const counts = page => page.$$eval('#cm-tab button', els => Object.fromEntries(els.map(e => [e.querySelector('.cm-cat-l').textContent, +e.querySelector('.cm-cat-n').textContent])));
const lineOf = (page, payee) => page.evaluate(p => CardUI.imp.lines.find(l => l.payee === p).idx, payee);
const pick = async (page, idx) => { await page.check('#ci-pick-' + idx); };
const bulk = async (page, act) => { await page.click('#bulk-actions'); await page.waitForSelector('#' + act); await page.click('#' + act); };

const STATEMENT = {
  batch: 'S261201-TEST', kind: 'card_statement', card_last4: '4321', lines: [
    // u1: パリのホテル（外貨の金額が一致・利用日が同じ）→ 確実な一致。手数料は別の列
    { date: '2026-11-05', post_date: '2026-11-09', payee: 'HTL PARIS OPERA 0042', amount_jpy: 24512, fee_jpy: 400, foreign_amount: 150, currency: 'EUR', refund: false },
    // u2: レート未確定のカフェ。明細に外貨の金額が無く、店名の表記も違う → 逆算レートで u2 が最有力の候補（u2b・u2c はレートが不自然で隠す）
    { date: '2026-11-06', payee: 'CB*SQ PARIS 75011', amount_jpy: 2010, refund: false },
    // L1: 申請済みのタクシー（外貨の金額が一致）→ 書き換えず要確認
    { date: '2026-11-07', payee: 'TAXI G7', amount_jpy: 4950, foreign_amount: 30, currency: 'EUR', refund: false },
    // 明細だけにある利用 → 新規登録の候補
    { date: '2026-11-08', payee: 'MONOPRIX PARIS', amount_jpy: 3300, foreign_amount: 20, currency: 'EUR', refund: false },
    // u1 の一部返金
    { date: '2026-11-12', payee: 'HTL PARIS OPERA 0042', amount_jpy: 3000, refund: true },
  ],
};

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const ctx = await chromium.launchPersistentContext(path.join(OUT, 'profile'), { viewport: { width: 1280, height: 800 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  // 為替レートの取得は失敗させる（「レートが分からなくても登録できる」の確認）
  await ctx.route(url => url.hostname.includes('frankfurter'), r => r.abort('failed'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });

  await page.evaluate(async () => {
    const jpg = await new Promise(res => { const c = document.createElement('canvas'); c.width = 40; c.height = 40; const x = c.getContext('2d'); x.fillStyle = '#777'; x.fillRect(0, 0, 40, 40); c.toBlob(res, 'image/jpeg'); });
    for (const id of ['rcU1', 'rcN1']) { const ref = await Store.saveImage(id, jpg); Store.put('rc', Object.assign({ id, status: id === 'rcU1' ? 'done' : 'pending', name: id, size: jpg.size, txId: id === 'rcU1' ? 'u1' : null }, ref)); }
    Store.saveSettings({ methods: ['クレジットカード', '現金', '電子決済', 'その他'] });
    Store.put('misc', { id: 'T1', _t: 'trip', name: 'パリ大会', kind: '大会', country: 'フランス', city: 'パリ', start: '2026-11-04', end: '2026-11-10', cur: 'EUR' });
    const E = o => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], selfJpy: null, memo: '', burden: 'self', method: 'クレジットカード', tripId: 'T1' }, o));
    E({ id: 'u1', date: '2026-11-05', payee: 'Hotel Paris Opéra', cat: '宿泊費', cur: 'EUR', amount: 150, rate: 160, jpy: 24000, fxSource: { src: 'frankfurter.app (ECB)' }, receiptIds: ['rcU1'], burden: 'adv_company', settle: { status: 'unfiled' } });
    E({ id: 'u2', date: '2026-11-06', payee: 'Le Petit Café', cat: '食費', cur: 'EUR', amount: 12, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'u2b', date: '2026-11-06', payee: 'Le Petit Café', cat: '食費', cur: 'EUR', amount: 30, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'u2c', date: '2026-11-06', payee: 'Le Petit Café', cat: '食費', cur: 'EUR', amount: 4, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'L1', date: '2026-11-07', payee: 'Taxi G7', cat: '交通費', cur: 'EUR', amount: 30, rate: 160, jpy: 4800, burden: 'adv_company', settle: { status: 'filed', batchId: 'B0' } });
    Store.put('misc', { id: 'B0', _t: 'batch', title: '大会の立替', target: 'adv_company', txIds: ['L1'], status: 'filed', filedDate: '2026-11-20' });
    App.period = '2026-11'; App.mode = 'month';
    await Promise.all(['u1', 'u2', 'u2b', 'u2c', 'L1', 'B0', 'T1', 'rcU1', 'rcN1'].map(id => Store.written(id)));
  });

  await step('K1. カードの登録は名前と下4桁だけ（番号全体は拒否）。支払い方法にも加わる', async () => {
    await page.goto(BASE + '#card');
    // 直前の保存による画面の描き直し（scheduleRefresh）が終わってから入力する。ボタンを押した後（入力欄からカーソルが外れた後）に描き直されると、入力途中の名前が消えるため（TODO.md「描き直し中のタップ」）
    await page.evaluate(() => new Promise(res => { let el = null, n = 0; const t = setInterval(() => { const now = document.querySelector('#cc-add'); if (now !== el) { el = now; n = 0; } else if (el && ++n >= 12) { clearInterval(t); res(); } }, 50); }));
    await page.fill('#cc-name', '楽天テストカード');
    await page.$eval('#cc-last4', e => { e.removeAttribute('maxlength'); });
    await page.fill('#cc-last4', '4111111111114321');
    await page.click('#cc-add');
    await page.waitForTimeout(200);
    assert.strictEqual(await page.evaluate(() => (Store.st.settings.cards || []).length), 0, 'カード番号全体を受け付けた');
    await page.fill('#cc-last4', '4321');
    await page.click('#cc-add');
    await page.waitForSelector('#cc-list [data-card]');
    const S = await page.evaluate(() => Store.st.settings);
    assert.strictEqual(S.cards.length, 1); assert.deepStrictEqual([S.cards[0].name, S.cards[0].last4], ['楽天テストカード', '4321']);
    assert.ok(!JSON.stringify(S).includes('4111111111114321'), 'カード番号全体が保存されている');
    assert.ok(S.methods.includes('楽天テストカード'), '支払い方法に追加されていない');
    // 既存の外貨カード払いをこのカードの利用にしておく
    await page.evaluate(() => { const id = Store.st.settings.cards[0].id; for (const x of ['u1', 'u2', 'u2b', 'u2c', 'L1']) Store.put('tx', Object.assign({}, Store.st.tx.get(x), { card: id })); });
  });

  await step('K2. 外貨のカード払いは為替レートなしで保存でき、「カード請求額未確定」と表示される', async () => {
    await page.evaluate(() => openTxForm('exp', null, { values: { cur: 'EUR', date: '2026-11-09', payee: 'Boulangerie Test', tripId: 'T1' } }));
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '8.5');
    await page.click('#f-method [data-v="楽天テストカード"]');
    await page.waitForSelector('#f-card-field:not([hidden])');
    assert.ok(await page.isVisible('#f-card-pending'), '「カード請求額未確定」の案内が出ない');
    assert.strictEqual(await page.$eval('#f-card .pick-btn.on', e => e.textContent), await page.evaluate(() => Fin.cardLabel(Store.st.settings.cards[0])), '支払い方法と同じ名前のカードが選ばれない');
    await page.click('#tx-save');
    await page.waitForTimeout(500);
    const t = await page.evaluate(() => Store.txs().find(x => x.payee === 'Boulangerie Test'));
    assert.ok(t, '保存されていない');
    assert.deepStrictEqual([t.amount, t.cur, t.rateMissing, t.jpy], [8.5, 'EUR', true, 0]);
    assert.ok(t.card, 'カードが記録されていない');
    await page.goto(BASE + '#list');
    await page.waitForSelector('.tx-row[data-id="' + t.id + '"]');
    assert.match(await page.textContent('.tx-row[data-id="' + t.id + '"]'), /カード請求額未確定/);
    await page.evaluate(id => Store.put('tx', Object.assign({}, Store.st.tx.get(id), { del: nowIso() })), t.id); // 以降の照合に影響させない
  });

  await step('K3. ChatGPT のカード明細 JSON を取り込むと、照合状況（確定候補・要確認・領収書なし・カード明細未確定・照合済み・対象外・保留）に分かれる。件数をタップすると一覧へ', async () => {
    await page.goto(BASE + '#card');
    await page.waitForSelector('#ci-json');
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', 'こちらが読み取り結果です。\n```json\n' + JSON.stringify(STATEMENT) + '\n```');
    await page.click('#ci-ai-import');
    await page.waitForSelector('#ci-sum');
    assert.match(await page.textContent('#ci-sum'), /明細 5行/);
    const c = await counts(page);
    assert.deepStrictEqual([c['確定候補'], c['要確認'], c['領収書なし'], c['カード明細未確定'], c['照合済み'], c['私的利用・対象外'], c['保留']], [1, 3, 1, 5, 0, 0, 0], JSON.stringify(c));
    // 件数をタップすると、その一覧に切り替わる
    await tab(page, 'norc');
    assert.ok(await page.isVisible('.cm-line[data-cat="norc"]'), '領収書なしの明細が一覧に出ない');
    await tab(page, 'sure');
    assert.strictEqual(await page.locator('.cm-line[data-cat="sure"]').count(), 1);
    // 絞り込み（遠征なし → パリ大会の期間外の返金の行だけ）・解除
    await page.click('#cm-filters > summary');
    await page.click('#cm-f-trip [data-v="-"]');
    const cf = await counts(page);
    assert.deepStrictEqual([cf['確定候補'], cf['要確認'], cf['領収書なし']], [0, 1, 0], '遠征の絞り込み: ' + JSON.stringify(cf));
    await page.click('#cm-f-clear');
    assert.strictEqual((await counts(page))['要確認'], 3);
    await page.screenshot({ path: path.join(OUT, 'card2-over.png'), fullPage: true });
  });

  await step('K4. 確実な一致をまとめて確定: 手数料込みの確定請求額・実質レート、外貨の金額はそのまま、暫定額と変更履歴を記録', async () => {
    await tab(page, 'sure');
    assert.ok(await page.isDisabled('#cm-confirm'), 'チェック前から確定できる');
    await page.click('#cm-sure'); // 確実な一致にチェック（まだ反映しない）
    assert.strictEqual(await page.evaluate(() => Store.st.tx.get('u1').billed), undefined, 'チェックだけで反映した');
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 1件/);
    await page.click('#cm-confirm');
    await okDlg(page);
    const u1 = await tx(page, 'u1');
    assert.deepStrictEqual([u1.billed, u1.amount, u1.cur, u1.fee], [24912, 150, 'EUR', 400]);
    assert.strictEqual(u1.rate, Math.round(24912 / 150 * 10000) / 10000);
    assert.strictEqual(u1.fxSource.prev.jpy, 24000, '暫定額が残っていない');
    assert.ok((u1.hist || []).some(h => h.c && h.c.billed), '変更履歴に確定請求額が無い');
    const L1 = await tx(page, 'L1');
    assert.ok(!(L1.billed > 0), '確実な一致の一括確定で申請済みを書き換えた');
    // 決めなかった行は取り込み途中として残る
    assert.ok(await page.isVisible('.cm-line'), '残りの行が消えた');
    const c = await counts(page);
    assert.strictEqual(c['照合済み'], 1, '申請済みまで一括確定した');
  });

  await step('K5. 取り込み途中は端末に保存され、再読み込みしても続きから照合できる', async () => {
    // 店名は近いが逆算レートが現実的でない支出（2010円 ÷ 100 EUR = 20円）→ 通常は表示しない候補
    await page.evaluate(async () => { Store.put('tx', { id: 'u2x', kind: 'exp', date: '2026-11-06', payee: 'SQ Paris', cur: 'EUR', amount: 100, rate: 0, jpy: 0, rateMissing: true, method: 'クレジットカード', card: Store.st.settings.cards[0].id, receiptIds: [], burden: 'self', tax: 'target', taxRatio: 100 }); await Store.written('u2x'); });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#cm-session');
    assert.strictEqual(await page.getAttribute('#cm-body', 'data-tab'), 'review', '要確認が最初に開かない');
    // 逆算レート（2010円 ÷ 12 EUR = 167.50円）を表示し、有力な候補として見せるが選択はしない（v2.14.0）。レートが不自然な u2b（67円）・u2c（502円）は通常表示しない
    const row = page.locator('.cm-match.sugg[data-cand="u2"]');
    assert.ok(await row.isVisible(), '有力な候補が表示されていない');
    assert.match(await row.textContent(), /167\.50円/);
    assert.match(await row.textContent(), /候補（未選択）/);
    assert.ok(!(await page.isChecked('[id^="ci-c-"][id$="-u2"]')), '候補が表示されているだけで選択済みになっている');
    assert.ok(!(await page.isVisible('[data-cand="u2b"]')), 'レートが不自然な候補が通常表示に出ている');
    // 除外した候補も必要なら確認できる
    const ln = page.locator('.cm-line:has(.cm-match[data-cand="u2"])');
    assert.ok(!(await page.isVisible('[data-cand="u2x"]')), 'レートが合わない候補が通常表示に出ている');
    await ln.locator('details.cm-more > summary').click();
    assert.ok(await page.isVisible('.cm-row.best[data-cand="u2"]') && await page.isVisible('[id^="ci-norc-"]'), '候補・ほかの選択肢が開かない');
    await ln.locator('details.cm-hidden > summary').click();
    assert.ok(await page.isVisible('.cm-row[data-cand="u2x"]'), 'レートが合わない候補を開いて確認できない');
    await ln.locator('details.cm-more > summary').click();
    await page.evaluate(async () => { Store.put('tx', Object.assign({}, Store.st.tx.get('u2x'), { del: nowIso() })); await Store.written('u2x'); });
    // 領収書画像をその場で確認（返金の行の元の支出 u1 には領収書がある）
    await page.click('.cm-line .cm-rcbtn[data-rc="rcU1"]');
    await page.waitForSelector('.viewer-img');
    await page.evaluate(() => Sheet.closeAll());
    // iPhone の幅: 店名・金額が見切れない（折り返す）・横にはみ出さない
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, 'iPhone幅で横スクロール');
    const clip = await page.$$eval('.cm-line .cm-store, .cm-line .cm-jpy, .cm-line .cm-cstore, .cm-line .cm-camt, .cm-cat-l', els => els.filter(e => e.offsetParent && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1)).map(e => e.className + ':' + e.textContent));
    assert.deepStrictEqual(clip, [], '見切れている');
    await page.locator('.cm-line:has(.cm-match[data-cand="u2"])').screenshot({ path: path.join(OUT, 'card2-cands-iphone.png') });
    await page.screenshot({ path: path.join(OUT, 'card2-review-iphone.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(OUT, 'card2-review-mac.png'), fullPage: true });
  });

  await step('K6. 要確認の行をまとめて選んで最有力・返金の元の支出で確定、領収書がない明細をまとめて登録（返金は実際の支払額から差し引く）', async () => {
    // 候補にチェックしただけでは確定しない → 「この領収書にする」で選ぶと確定の対象になる
    const iS = await lineOf(page, 'CB*SQ PARIS 75011');
    await pick(page, iS);
    assert.ok(await page.isDisabled('#cm-confirm'), '未選択の候補が確定の対象になった');
    for (const p of ['CB*SQ PARIS 75011', 'TAXI G7']) await page.click('#ci-use-' + await lineOf(page, p));
    const rf = await page.evaluate(() => CardUI.imp.lines.find(l => l.amount < 0).idx);
    await page.click('#ci-use-' + rf);
    assert.match(await page.textContent('#bulk-sum'), /3件選択/);
    assert.match(await page.textContent('#cm-dock-n'), /確定対象 3件/);
    await page.click('#cm-confirm');
    await okDlg(page);
    await tab(page, 'norc');
    await page.click('#cm-new-all');
    await okDlg(page);
    const u2 = await tx(page, 'u2'), u1 = await tx(page, 'u1');
    assert.deepStrictEqual([u2.billed, u2.amount, u2.rateMissing], [2010, 12, undefined], 'レート未確定の支出に確定額が入らない');
    assert.strictEqual(u1.refundJpy, 3000); assert.strictEqual(await page.evaluate(() => Calc.eff(Store.st.tx.get('u1'))), 21912);
    assert.strictEqual(u1.amount, 150, '返金で外貨の金額を変えた');
    const created = await page.evaluate(() => Store.txs().filter(t => t.src === 'card-import'));
    assert.strictEqual(created.length, 1); assert.deepStrictEqual([created[0].payee, created[0].billed, created[0].amount, created[0].cur], ['MONOPRIX PARIS', 3300, 20, 'EUR']);
    assert.ok(created[0].card, '新規登録にカードが記録されていない');
    // 本人が選んだ照合から店名の表記ゆれを覚える
    assert.ok(await page.evaluate(() => Object.keys(Store.st.settings.cardAlias || {}).length >= 1), '表記ゆれを覚えていない');
  });

  await step('K7. 申請済みの支出は書き換えず「要確認」に。本人が押したときだけ確定額を反映', async () => {
    // K6 のまとめて確定で、申請済みの L1 は金額を変えずに照合の印だけ
    let L1 = await tx(page, 'L1');
    assert.ok(L1.cardMatched && !(L1.billed > 0) && L1.cardMatched.pendingBilled === 4950, '申請済みに確定額を書いた／照合の印が無い');
    await tab(page, 'review');
    await page.click('#cm-force-L1');
    await okDlg(page);
    L1 = await tx(page, 'L1');
    assert.strictEqual(L1.billed, 4950); assert.strictEqual(L1.cardMatched.pendingBilled, undefined);
    assert.strictEqual(await page.evaluate(() => CardUI.imp), null, '全行を処理しても取り込み途中が残っている');
  });

  await step('K8. 同じ明細を CSV でもう一度取り込んでも、二重に登録・照合しない', async () => {
    const csv = '利用日,利用店名,利用金額,現地通貨額,通貨\n2026/11/05,HOTEL PARIS OPERA,24912,150.00,EUR\n2026/11/06,CB*SQ PARIS 75011,2010,12.00,EUR\n2026/11/08,MONOPRIX,3300,20.00,EUR\n2026/11/20,NEW SHOP,1000,,\n';
    const p = path.join(OUT, 'stmt.csv'); fs.writeFileSync(p, csv);
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#ci-pick')]);
    await fc.setFiles(p);
    await page.waitForSelector('#ci-sum');
    assert.match(await page.textContent('#ci-sum'), /取り込み済み 3行/, '別の形式で取り込み済みの行が重複扱いにならない');
    assert.ok(await page.isVisible('#ci-dups'));
    // 保留 → 再読み込みしても保留のまま（途中保存）→ 解除 → 対象外 → 「対象外」から戻す → 新規登録
    const idx = await lineOf(page, 'NEW SHOP');
    await tab(page, 'norc'); await pick(page, idx); await bulk(page, 'cm-do-hold');
    assert.strictEqual((await counts(page))['保留'], 1);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#cm-session');
    assert.strictEqual((await counts(page))['保留'], 1, '保留が途中保存されていない');
    await tab(page, 'hold'); await pick(page, idx); await bulk(page, 'cm-do-unhold');
    await tab(page, 'norc'); await pick(page, idx); await bulk(page, 'cm-do-skip'); await okDlg(page);
    assert.strictEqual(await page.evaluate(() => CardUI.imp), null, '対象外にした後に取り込み途中が残る');
    await tab(page, 'skip');
    assert.ok(await page.isVisible('[data-unskip]'), '対象外の一覧に出ない');
    await page.click('[data-unskip]');
    await page.waitForSelector('#cm-session');
    await tab(page, 'norc');
    await page.click('#cm-new-all');
    await okDlg(page);
    const n = await page.evaluate(() => Store.txs().filter(t => t.src === 'card-import').length);
    assert.strictEqual(n, 2, '新規登録の件数: ' + n);
  });

  await step('K9. 明細から登録した支出と同じ利用の領収書を後から登録すると、新しく作らずに紐付ける（二重計上しない）', async () => {
    const before = await page.evaluate(() => Store.txs().filter(t => t.kind === 'exp').length);
    await page.evaluate(() => openTxForm('exp', null, { values: { cur: 'EUR', date: '2026-11-08', payee: 'Monoprix', receiptIds: ['rcN1'], cat: '消耗品費' } }));
    await page.waitForSelector('#f-amount');
    await page.fill('#f-amount', '20');
    await page.click('#f-method [data-v="楽天テストカード"]');
    await page.click('#tx-save');
    await page.waitForSelector('#dlg-ok');
    assert.match(await page.textContent('.dlg'), /カード明細から登録済み/);
    await page.click('#dlg-ok');
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => Store.txs().filter(t => t.kind === 'exp').length);
    assert.strictEqual(after, before, '二重に登録された');
    const t = await page.evaluate(() => Store.txs().find(t => t.payee === 'MONOPRIX PARIS'));
    assert.deepStrictEqual([t.receiptIds, t.billed, t.cat], [['rcN1'], 3300, '消耗品費']);
    assert.strictEqual(await page.evaluate(() => Store.st.rc.get('rcN1').txId), t.id);
  });

  await step('K10. 照合を解除すると元の暫定額に戻り、明細を取り込み直せる', async () => {
    await page.goto(BASE + '#card');
    await tab(page, 'matched');
    await page.click('[data-unmatch="u2"]');
    await page.waitForTimeout(300);
    const u2 = await tx(page, 'u2');
    assert.deepStrictEqual([u2.billed, u2.rateMissing, u2.cardMatched], [undefined, true, undefined]);
    const fps = await page.evaluate(() => Object.keys(Store.st.settings.cardFps || {}).length);
    assert.ok(fps >= 4, 'ほかの取り込み済みの記録まで消えた: ' + fps);
  });

  await step('K11. 精算書と遠征の集計: 確定請求額を使い、暫定・未確定の支出があることが分かる', async () => {
    await page.evaluate(() => openSettleExport({ scope: 'trip', id: 'T1' }));
    await page.waitForSelector('#se-preview .stats');
    const total = await page.evaluate(() => Store.txs().filter(t => t.tripId === 'T1' && Calc.isAdv(t) && !(t.settle && t.settle.status === 'filed')).reduce((n, t) => n + Calc.eff(t), 0));
    assert.ok(total === 21912, '精算書の合計が確定請求額（返金差し引き）になっていない: ' + total);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.querySelectorAll('.sheet-close, [aria-label="閉じる"]').forEach(b => b.click()); });
    const r = await page.evaluate(() => Calc.tripSummary(Store.all('trip')[0], Store.txs()));
    assert.strictEqual(r.nMissing, 3, 'レート未確定の件数（u2 を解除した分と u2b・u2c）');
  });

  await step('K12. PDF・スクリーンショットの明細は、ページを画像にして ChatGPT 用の指示文（依頼ID付き）を用意する', async () => {
    // 1ページの合成PDF（文字だけ。実在の明細ではない）
    const body = 'BT /F1 18 Tf 40 100 Td (CARD STATEMENT TEST) Tj ET';
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let pdf = '%PDF-1.4\n'; const offs = [];
    objs.forEach((o, i) => { offs.push(pdf.length); pdf += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
    const x = pdf.length; pdf += 'xref\n0 6\n0000000000 65535 f \n' + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + x + '\n%%EOF';
    const p = path.join(OUT, 'statement.pdf'); fs.writeFileSync(p, pdf);
    await page.goto(BASE + '#card');
    await page.waitForSelector('#ci-pdf');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#ci-pdf')]);
    await fc.setFiles(p);
    await page.waitForSelector('#ci-tray-send', { timeout: 20000 });
    await page.click('#ci-tray-send');
    await page.waitForSelector('#ci-ai-send', { timeout: 20000 });
    const prompt = await page.textContent('#ci-ai-prompt');
    const req = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_ai_req') || '[]').pop());
    assert.ok(req && req.pages === 1, '依頼の記録が無い: ' + JSON.stringify(req));
    assert.ok(prompt.includes(req.id) && /card_statement/.test(prompt), '指示文に依頼IDと形式が無い');
    assert.ok(!/4111|セキュリティコード:/.test(prompt));
    await page.click('#ci-ai-goto');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', '読み取れませんでした');
    await page.click('#ci-ai-import');
    assert.ok(await page.isVisible('#ci-ai-err'), '読めない回答でエラー表示が出ない');
    await page.keyboard.press('Escape');
  });

  await step('K13. 画面エラーが発生していない', async () => { assert.deepStrictEqual(errors, []); });

  await ctx.close(); serverProc.kill();
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n=== 結果 ===\n' + (results.length - fail.length) + '/' + results.length + ' PASS');
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
