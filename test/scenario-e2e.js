/* 実際の使い方に近い大きな流れの E2E（v2.10.0）。実ブラウザ（Chromium）で、アプリのコードは模擬なし。
   海外遠征3つ（EUR・HUF・HKD）＋国内、カード2枚、領収書55枚、カード明細124行。データはすべて合成。
   SC1. 通信なしで領収書55枚を保存 → 再起動しても55枚とも残る
   SC2. ChatGPT でまとめて読み取り（3枚ずつ自動分割）。途中でアプリを閉じて再開しても、同じ回から続けられる
   SC3. 一括登録: 54件（領収書ではない1枚は登録しない）。同じ日・同じ店の2回の利用は別々の取引。重複・漏れなし。
        レートが取れない外貨のカード払いは「円換算未確定」で、0円として集計しない
   SC4. 領収書ではない画像を「保管のみ」にすると、未処理の件数から外れる（画像は残る）
   SC5. 遠征の詳細から「選んでまとめて操作」→ 負担区分を一括で「会社への立替」にする
   SC6. カード明細124行（下4桁は別のカード）を取り込む → カードが自動で切り替わり、カード払いの外貨23件の確定請求額が入る。
        個人の利用を「対象外」にすると、同じ明細をもう一度取り込んでも出てこない。新しい取引は作らない
   SC7. 集計: 円換算未確定が無くなり、遠征別・精算対象・Excel の金額が一致する
   SC8. 再起動してもすべて残り、主な画面に "null"・"undefined"・"NaN" が出ない。画面エラーなし
   実行: node test/scenario-e2e.js（ポート SCENARIO_E2E_PORT、既定 8896） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.SCENARIO_E2E_PORT || 8896, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc;
function startServer() {
  return new Promise(resolve => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
/* 照合状況のまとめて確定（v2.14.0）: 確定候補をすべてチェック → 要確認は候補を本人が「この領収書にする」で選ぶ → 下の「確定」。必要なら領収書なしを新規登録 */
const applyAll = async (page, withNew) => {
  for (const tab of ['sure', 'review'].concat(withNew ? ['norc'] : [])) {
    if (!(await page.$('#cm-tab [data-v="' + tab + '"]:not(.zero)'))) continue;
    await page.click('#cm-tab [data-v="' + tab + '"]');
    if (tab === 'norc') { if (!(await page.$('#cm-new-all'))) continue; await page.click('#cm-new-all'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.waitForTimeout(500); continue; }
    if (tab === 'sure') { if (!(await page.$('#cm-sure'))) continue; await page.click('#cm-sure'); }
    else { const n = await page.evaluate(() => { let k = 0, b; while ((b = document.querySelector('#ci-results [id^="ci-use-"]')) && k < 500) { b.click(); k++; } return k; }); if (!n) continue; }
    if (await page.$('#cm-confirm:disabled')) continue;
    await page.click('#cm-confirm'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.waitForTimeout(500);
  }
};
const lineTab = async (page, idx) => { for (const tab of ['sure', 'review', 'norc', 'hold']) { if (!(await page.$('#cm-tab [data-v="' + tab + '"]:not(.zero)'))) continue; await page.click('#cm-tab [data-v="' + tab + '"]'); if (await page.$('#ci-pick-' + idx)) return true; } return false; };

async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 12).join('\n     ')); }
}
const N = 55;
const pad = n => String(n).padStart(2, '0');
/* 領収書 i 番目の内容（ChatGPT の回答として使う） */
function spec(i) {
  if (i === 0) return { is_receipt: false };
  if (i <= 18) return { trip: 'P', date: '2026-11-' + pad(1 + i % 8), cur: 'EUR', total: 10 + i, payee: 'Paris Shop ' + i, method: i % 2 ? 'card' : 'cash', cat: '食費' };
  if (i <= 32) return { trip: 'B', date: '2026-11-' + pad(14 + i % 7), cur: 'HUF', total: 1000 + i * 10, payee: 'Budapest Shop ' + i, method: 'card', cat: '食費' };
  if (i <= 44) return { trip: 'H', date: '2026-11-' + pad(22 + i % 4), cur: 'HKD', total: 50 + i, payee: 'HK Shop ' + i, method: 'cash', cat: '交通費' };
  // 国内。45 と 46 は同じ日・同じ店で2回利用（金額は別）
  return { date: i <= 46 ? '2026-11-10' : '2026-11-' + pad(10 + i % 3), cur: 'JPY', total: 300 + i * 7, payee: i <= 46 ? 'セブン-イレブン 新宿店' : '国内ショップ ' + i, method: 'cash', cat: '消耗品費' };
}
const answerFor = (b, idxOf) => JSON.stringify({ batch: b.id, receipts: b.items.map(x => {
  const s = spec(idxOf[x.rcId]);
  if (s.is_receipt === false) return { label: x.label, is_receipt: false, date: null, date_certain: false, time: null, total: null, currency: null, tax: null, tax_rate: null, payee: null, payment_method: null, category: null, description: null, receipt_number: null, invoice_reg_no: null, notes: '風景の写真' };
  return { label: x.label, is_receipt: true, date: s.date, date_certain: true, time: null, total: s.total, currency: s.cur, tax: null, tax_rate: null, payee: s.payee, payment_method: s.method, category: s.cat, description: null, receipt_number: null, invoice_reg_no: null, notes: null };
}) });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile-scenario');
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  // 為替レート: EUR・HKD は取れる。HUF は取れない（→ カード払いは円換算未確定のまま）
  await ctx.addInitScript(() => {
    const orig = window.fetch.bind(window);
    const rate = { EUR: 160, HKD: 19.6 };
    window.fetch = (u, o) => { const s = String(u && u.url || u); if (!/frankfurter/.test(s)) return orig(u, o);
      const m = /from=([A-Z]{3})/.exec(s), c = m && m[1];
      return rate[c] ? Promise.resolve(new Response(JSON.stringify({ amount: 1, base: c, date: '2026-11-20', rates: { JPY: rate[c] } }), { status: 200, headers: { 'content-type': 'application/json' } })) : Promise.reject(new TypeError('offline')); };
    window.open = () => null; navigator.canShare = () => true; navigator.share = async () => {};
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => clip }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR|offline/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', d => d.accept());
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  // Service Worker がアプリを保存し終えるまで待つ（オフラインで開き直すため）
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});
  await page.reload({ waitUntil: 'networkidle' }); await ready();
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const S = Store.st.settings;
    Store.saveSettings({ cards: [{ id: 'cdR', name: '楽天テストカード', last4: '1111', at: nowIso() }, { id: 'cdA', name: 'テストAmex', last4: '2222', at: nowIso() }] });
    if (!S.currencies.includes('HUF')) Store.saveSettings({ currencies: S.currencies.concat(['HUF']) });
    [['T_P', 'パリ遠征', '2026-11-01', '2026-11-08', 'EUR'], ['T_B', 'ブダペスト遠征', '2026-11-14', '2026-11-20', 'HUF'], ['T_H', '香港遠征', '2026-11-22', '2026-11-25', 'HKD']]
      .forEach(([id, name, start, end, cur]) => Store.put('misc', { id, _t: 'trip', name, start, end, cur }));
    AI.setCfg({ mode: 'chatgpt' });
  });

  // 合成の領収書画像（1枚ずつ内容を変えて、重複画像と判定されないようにする）
  const files = [];
  {
    const p = await ctx.newPage(); await p.setViewportSize({ width: 300, height: 160 });
    for (let i = 0; i < N; i++) {
      await p.setContent('<body style="font:20px sans-serif;padding:16px;background:#fff">TEST RECEIPT #' + i + '<br>TOTAL ' + (100 + i) + '</body>');
      const f = path.join(OUT, 'scenario_' + i + '.png'); await p.screenshot({ path: f }); files.push(f);
    }
    await p.close();
  }
  let idxOf = {};

  await step('SC1. 通信なしで領収書55枚を保存 → 再起動しても55枚とも残る', async () => {
    await ctx.setOffline(true);
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await chooser.setFiles(files);
    await page.waitForFunction(n => Store.rcs().length === n, N, { timeout: 60000 });
    assert.match(await page.textContent('#sync'), /オフライン/, 'オフラインの表示が無い');
    await page.evaluate(() => Store.flush());
    await page.reload(); await ready();
    await page.waitForFunction(n => Store.rcs().length === n, N, { timeout: 20000 });
    const imgs = await page.evaluate(async () => { let n = 0; for (const rc of Store.rcs()) if (await Store.imageBlob(rc)) n++; return n; });
    assert.strictEqual(imgs, N, '画像が欠けた');
    await ctx.setOffline(false);
    // 撮影した順に番号を付ける（ファイル名に i を入れてあるので、名前で対応づける）
    idxOf = await page.evaluate(() => Object.fromEntries(Store.rcs().map(rc => [rc.id, +((rc.name || '').match(/scenario_(\d+)/) || [])[1]])));
    assert.strictEqual(Object.values(idxOf).filter(x => Number.isInteger(x)).length, N, 'ファイル名から番号が取れない');
  });

  const curBatch = () => page.evaluate(() => { const r = AI.getRun(); return r && AI.runState(r).cur; });
  const waitPrompt = () => page.waitForSelector('#gpt-run #gpt-prompt', { state: 'attached', timeout: 20000 });
  async function answerOne() {
    const b = await curBatch(); if (!b) return false;
    await page.click('#gpt-share');
    await page.evaluate(t => navigator.clipboard.writeText(t), answerFor(b, idxOf));
    await page.click('#gpt-paste-run');
    await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return !c || c.id !== id; }, b.id, { timeout: 20000 });
    await page.waitForFunction(() => { const r = AI.getRun(); const st = AI.runState(r); return !st.queued.length || document.querySelector('#gpt-run #gpt-prompt'); }, null, { timeout: 20000 });
    return true;
  }

  await step('SC2. ChatGPT でまとめて読み取り（3枚ずつ）。途中でアプリを閉じて再開しても同じ回から続けられる', async () => {
    await page.evaluate(() => { AI.startRun(AI.pending().map(r => r.id)); }); // 送信の確認が出るので待たない
    await page.waitForTimeout(800); if (await page.$('#dlg-ok')) await page.click('#dlg-ok');
    await waitPrompt();
    for (let k = 0; k < 5; k++) assert.ok(await answerOne(), 'バッチが無い');
    const before = await curBatch();
    await page.reload({ waitUntil: 'networkidle' }); await ready();
    await page.waitForSelector('#ai-banner-run', { timeout: 15000 });
    await page.click('#ai-run-continue'); await waitPrompt();
    assert.deepStrictEqual(await curBatch(), before, '再開後にバッチが変わった');
    for (let guard = 0; guard < 30 && await answerOne(); guard++);
    const st = await page.evaluate(() => { const s = AI.runState(AI.getRun()); return { read: s.read.length, skipped: s.skipped.length, queued: s.queued.length, waiting: s.waiting.length }; });
    assert.deepStrictEqual(st, { read: N - 1, skipped: 1, queued: 0, waiting: 0 });
  });

  await step('SC3. 一括登録: 54件。同じ日・同じ店の2回は別々。重複・漏れなし。HUF のカード払いは円換算未確定（0円で集計しない）', async () => {
    for (let k = 0; k < 6; k++) {
      const left = await page.evaluate(() => AI.readyForReview().length);
      if (!left) break;
      await page.evaluate(() => { Sheet.closeAll(); AI.openReview(); });
      await page.waitForSelector('#ai-review');
      // 要確認の行（同じ店・同じ日など）も内容を確かめた上で登録する想定: すべての行を登録対象にする
      await page.$$eval('#ai-review .ai-row-head input[type=checkbox]', els => els.forEach(e => { if (!e.checked && !e.disabled) e.click(); }));
      await page.click('#ai-register');
      await page.waitForTimeout(800);
      if (await page.$('#dlg-ok')) { await page.click('#dlg-ok'); await page.waitForTimeout(800); }
      await page.waitForFunction(n => AI.readyForReview().length < n, left, { timeout: 20000 }).catch(() => {});
    }
    const r = await page.evaluate(() => {
      const txs = Store.txs(), byRc = new Map();
      for (const t of txs) for (const id of t.receiptIds || []) byRc.set(id, (byRc.get(id) || 0) + 1);
      const s = Calc.summary(txs, Store.st.misc, Store.st.settings.expCats, '2026-11');
      return { n: txs.length, multi: [...byRc.values()].filter(v => v > 1).length, linked: byRc.size,
        seven: txs.filter(t => t.payee === 'セブン-イレブン 新宿店' && t.date === '2026-11-10').map(t => t.amount).sort(),
        miss: txs.filter(t => Calc.isMissing(t)).length, missPayees: txs.filter(t => Calc.isMissing(t)).every(t => /^Budapest/.test(t.payee)),
        zeroInTotal: txs.filter(t => Calc.isMissing(t)).reduce((n, t) => n + Calc.eff(t), 0), nMissing: s.nMissing,
        hk: txs.filter(t => t.cur === 'HKD').every(t => Fin.jpyStatus(t) === 'rate' && t.jpy === Math.round(t.amount * 19.6)),
        trips: txs.filter(t => /^Paris/.test(t.payee)).every(t => t.tripId === 'T_P') && txs.filter(t => /^HK/.test(t.payee)).every(t => t.tripId === 'T_H') };
    });
    assert.strictEqual(r.n, N - 1, '登録件数');
    assert.strictEqual(r.multi, 0, '1枚の領収書が2件に登録された');
    assert.strictEqual(r.linked, N - 1, '紐付いていない領収書がある');
    assert.deepStrictEqual(r.seven, [300 + 45 * 7, 300 + 46 * 7], '同じ日・同じ店の2回');
    assert.strictEqual(r.miss, 14, 'HUF のカード払い14件が円換算未確定になっていない');
    assert.ok(r.missPayees, '円換算未確定がHUF以外にある');
    assert.strictEqual(r.zeroInTotal, 0);
    assert.strictEqual(r.nMissing, 14, '集計で未確定の件数が分からない');
    assert.ok(r.hk, '香港（現金）は利用日のレートで確定になっていない');
    assert.ok(r.trips, '利用日から遠征が設定されていない');
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#tx'); await ready();
    await page.evaluate(() => { App.period = '2026-11'; route(true); });
    await page.waitForSelector('#tx-sum-miss');
    assert.match(await page.textContent('#tx-sum-miss'), /円換算未確定 14件/);
  });

  await step('SC4. 領収書ではない画像を「保管のみ」にすると未処理から外れる（画像は残り、戻せる）', async () => {
    const id = Object.keys(idxOf).find(k => idxOf[k] === 0);
    await page.goto(BASE + '#receipts'); await ready();
    await page.click('#rc-select');
    await page.click('.rc-card[data-id="' + id + '"] .rc-card-main');
    await page.click('#bulk-actions');
    await page.click('#rcb-keep');
    await page.waitForFunction(id => Store.st.rc.get(id).keep, id);
    const r = await page.evaluate(id => ({ s: Receipts.status(Store.st.rc.get(id)), todo: HomeTodo.items().find(x => x.id === 'receipts') }), id);
    assert.strictEqual(r.s, 'keep');
    assert.ok(!r.todo, '未処理の領収書の項目が残っている: ' + JSON.stringify(r.todo));
    assert.ok(await page.evaluate(id => Store.imageBlob(Store.st.rc.get(id)).then(Boolean), id), '画像が消えた');
  });

  await step('SC5. 遠征の詳細から「選んでまとめて操作」→ パリ遠征の18件を一括で「会社への立替」にする', async () => {
    await page.evaluate(() => { Sheet.closeAll(); openTripDetail('T_P'); });
    await page.click('#trip-bulk');
    await page.waitForSelector('#bulk-actions');
    assert.match(await page.textContent('#tx-sum-all'), /全期間/);
    await page.click('#bulk-actions');
    await page.click('#bulk-burden');
    await page.click('#bulk-burden-v [data-v="adv_company"]');
    await page.click('#bulk-ok');
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => Store.txs().filter(t => t.tripId === 'T_P').map(t => [t.burden, t.settle && t.settle.status]));
    assert.strictEqual(r.length, 18);
    assert.ok(r.every(([b, s]) => b === 'adv_company' && s === 'unfiled'), JSON.stringify(r));
  });

  // カード明細: パリのカード払い9件（160円/EUR＋2%）・ブダペストのカード払い14件（0.42円/HUF）・個人の利用100件・返金1件
  const stmt = await page.evaluate(() => {
    const lines = [];
    for (const t of Store.txs().filter(t => t.method === 'クレジットカード' && t.cur !== 'JPY')) {
      const r = t.cur === 'EUR' ? 160 * 1.02 : 0.42;
      lines.push({ date: t.date, post_date: null, payee: t.payee.toUpperCase(), amount_jpy: Math.round(t.amount * r), fee_jpy: null, foreign_amount: t.amount, currency: t.cur, refund: false });
    }
    for (let i = 0; i < 100; i++) lines.push({ date: '2026-11-' + String(1 + i % 28).padStart(2, '0'), post_date: null, payee: 'PERSONAL SHOP ' + i, amount_jpy: 1000 + i, fee_jpy: null, foreign_amount: null, currency: 'JPY', refund: false });
    const p = Store.txs().find(t => t.payee === 'Paris Shop 1');
    lines.push({ date: '2026-11-08', post_date: null, payee: 'PARIS SHOP 1 REFUND', amount_jpy: -Math.round(p.amount * 160 * 1.02), fee_jpy: null, foreign_amount: p.amount, currency: 'EUR', refund: true });
    return { batch: 'S-SCENARIO', kind: 'card_statement', card_last4: '2222', lines };
  });

  await step('SC6. 明細124行（下4桁はAmex）→ カードが自動で切り替わり、外貨のカード払い23件が確定。対象外は次回の取り込みで出ない。新規の取引は作らない', async () => {
    assert.strictEqual(stmt.lines.length, 124);
    const nBefore = await page.evaluate(() => Store.txs().length);
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#card'); await ready();
    await page.click('#ci-card [data-v="cdR"]');
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', '```json\n' + JSON.stringify(stmt) + '\n```');
    await page.click('#ci-ai-import');
    await page.waitForSelector('#ci-sum');
    assert.strictEqual(await page.evaluate(() => CardUI.imp.card), 'cdA', '明細の下4桁で Amex に切り替わらない');
    // 個人の利用の3行を対象外に（行を選んで「まとめて操作」→「対象外にする」）
    for (let i = 0; i < 3; i++) {
      const idx = await page.evaluate(i => CardUI.imp.results.find(r => r.line.payee === 'PERSONAL SHOP ' + i).line.idx, i);
      assert.ok(await lineTab(page, idx), 'PERSONAL SHOP ' + i + ' が照合状況の一覧に無い');
      await page.check('#ci-pick-' + idx);
      await page.click('#bulk-actions'); await page.waitForSelector('#cm-do-skip'); await page.click('#cm-do-skip');
      await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); await page.waitForTimeout(500);
    }
    const rf = await page.evaluate(() => { const r = CardUI.imp.results.find(x => x.status === 'refund'); return r ? { cands: r.cands.slice(0, 3).map(c => [Store.st.tx.get(c.id).payee, c.score, c.full]) } : null; });
    await applyAll(page, false);
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => {
      const card = Store.txs().filter(t => t.method === 'クレジットカード' && t.cur !== 'JPY');
      const p1 = Store.txs().find(t => t.payee === 'Paris Shop 1');
      return { n: Store.txs().length, card: card.length, billed: card.filter(t => t.billed > 0).length, miss: Store.txs().filter(t => Calc.isMissing(t)).length,
        hufRate: card.filter(t => t.cur === 'HUF').every(t => Math.abs(t.rate - 0.42) < 0.01), refund: p1.refundJpy || 0, p1billed: p1.billed };
    });
    assert.strictEqual(r.n, nBefore, '新しい取引が作られた');
    assert.strictEqual(r.card, 23);
    assert.strictEqual(r.billed, 23, '確定請求額が入っていない件数がある');
    assert.strictEqual(r.miss, 0, '円換算未確定が残っている');
    assert.ok(r.hufRate, 'HUF の逆算レートが違う');
    assert.strictEqual(r.refund, r.p1billed, '返金（元の支出がはっきりしている）が初期選択で反映されない: ' + JSON.stringify(rf));
    // 同じ明細をもう一度取り込む → 反映済み・対象外の行は出ず、取引は増えない
    await page.evaluate(() => { CardUI.imp = null; CardSession.save(null); });
    await page.goto(BASE + '#card'); await ready();
    await page.click('#ci-json'); await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#ci-ai-answer', JSON.stringify(stmt));
    await page.click('#ci-ai-import'); await page.waitForSelector('#ci-sum');
    const again = await page.evaluate(() => { const rs = CardUI.imp.results; return { open: rs.filter(r => r.status !== 'done').map(r => r.line.payee), n: Store.txs().length }; });
    assert.ok(!again.open.some(p => /^PERSONAL SHOP [012]$/.test(p)), '対象外にした行がまた出た');
    assert.ok(!again.open.some(p => /^(PARIS|BUDAPEST) SHOP/.test(p)), '反映済みの行がまた出た: ' + again.open.filter(p => /SHOP \d+$/.test(p) && !/PERSONAL/.test(p)).join(','));
    assert.strictEqual(again.n, nBefore);
    assert.strictEqual(again.open.length, 97, '残りは個人の利用97行のはず: ' + again.open.length);
  });

  await step('SC7. 集計: 遠征別・精算対象・Excel の金額が一致し、0円の取引が無い', async () => {
    const r = await page.evaluate(() => {
      const txs = Store.txs();
      const trip = id => Calc.tripSummary(Store.st.misc.get(id), txs);
      const P = trip('T_P'), B = trip('T_B'), H = trip('T_H');
      const sumEff = id => txs.filter(t => t.tripId === id && t.kind === 'exp').reduce((n, t) => n + Calc.eff(t), 0);
      const rows = IO.txRows(txs);
      return { P: [P.total, sumEff('T_P'), P.advance, P.nMissing], B: [B.total, sumEff('T_B'), B.nMissing], H: [H.total, sumEff('T_H')],
        zero: txs.filter(t => t.kind === 'exp' && !(Calc.eff(t) > 0)).map(t => t.payee),
        xlsx: rows.reduce((n, r) => n + (r['実際の支払額'] || 0), 0), eff: txs.reduce((n, t) => n + (t.kind === 'exp' ? Calc.eff(t) : 0), 0),
        unsettled: Calc.outstanding(txs).unsettled };
    });
    assert.strictEqual(r.P[0], r.P[1], 'パリの総費用'); assert.strictEqual(r.P[3], 0);
    assert.strictEqual(r.P[2], r.P[0], 'パリは全額会社への立替のはず');
    assert.strictEqual(r.B[0], r.B[1], 'ブダペストの総費用'); assert.strictEqual(r.B[2], 0);
    assert.strictEqual(r.H[0], r.H[1], '香港の総費用');
    assert.deepStrictEqual(r.zero.filter(p => p !== 'Paris Shop 1'), [], '0円の支出がある'); // Paris Shop 1 は全額返金
    assert.strictEqual(r.xlsx, r.eff, 'Excel の実際の支払額の合計が違う');
    assert.strictEqual(r.unsettled, r.P[0], '未精算の立替額');
  });

  await step('SC8. 再起動してもすべて残り、主な画面に null・undefined・NaN が出ない。画面エラーなし', async () => {
    const before = await page.evaluate(() => [Store.txs().length, Store.rcs().length, JSON.stringify(Store.txs().map(t => [t.id, t.billed, t.burden]).sort())]);
    await page.evaluate(() => Store.flush());
    await page.reload({ waitUntil: 'networkidle' }); await ready();
    const after = await page.evaluate(() => [Store.txs().length, Store.rcs().length, JSON.stringify(Store.txs().map(t => [t.id, t.billed, t.burden]).sort())]);
    assert.deepStrictEqual(after, before);
    for (const v of ['#home', '#tx', '#receipts', '#card', '#trips', '#settle', '#tax', '#analysis', '#projects']) {
      await page.goto(BASE + v); await ready(); await page.waitForTimeout(400);
      const bad = await page.evaluate(() => { const m = document.querySelector('#main').innerText.match(/\b(null|undefined|NaN)\b/); return m && m[0]; });
      assert.ok(!bad, v + ' に ' + bad + ' が表示されている');
    }
    await page.evaluate(() => openTripDetail('T_B')); await page.waitForTimeout(300);
    assert.ok(!/\b(null|undefined|NaN)\b/.test(await page.textContent('#sheets')), '遠征の詳細');
    assert.deepStrictEqual(errors, []);
  });

  await ctx.close();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（実際の使い方に近い大きな流れ） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
