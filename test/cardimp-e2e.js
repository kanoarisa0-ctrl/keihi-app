/* E2E（v2.13.0、K-32）: カード明細の取り込みの入口と、取り込んだ明細の確認・修正・照合
   CI1. ホームの「カード明細取り込み」・＋の「カード明細を取り込む」から取り込み画面（5つの方法）が開く。メニューの名前は「カード明細」
   CI2. カードごとの管理: 照合済み・未確定・最終取り込み、「明細を取り込む」でそのカードが選ばれる、「照合状況」でそのカードに絞り込む
   CI3. ChatGPT の回答の取り込み → 一覧に利用日・店名・円の請求額・外貨・逆算レート・海外事務手数料。反映する前に行を修正（行の識別は変えない）
   CI4. 複数の領収書（支出）が1件のカード決済: 自動の組み合わせ候補を確定 → 請求額を金額の割合で分ける
   CI5. 組み合わせの候補が出ない場合: 「まとめて1件の決済にする」で本人が選ぶ（合計の一致を表示）→ 確定
   CI6. 私的利用・対象外（経費にしない）・領収書のない利用の新規登録
   CI7. 照合の解除はまとめた支出をすべて戻す。同じ明細をもう一度取り込んでも二重にならない
   データはすべて合成。実行: node test/cardimp-e2e.js（CI_BROWSER=webkit で iPhone のタッチ操作）。ポート: CI_E2E_PORT（既定 8797） */
const { chromium, webkit } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const WEBKIT = process.env.CI_BROWSER === 'webkit';
const OUT = path.join(__dirname, 'out-cardimp');
const PORT = +process.env.CI_E2E_PORT || (WEBKIT ? 8798 : 8797), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const TAG = WEBKIT ? '[iPhone/WebKit]' : '[Mac/Chromium]';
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
const tx = (page, id) => page.evaluate(id => Store.st.tx.get(id), id);
const tab = async (page, v) => { await page.click('#cm-tab [data-v="' + v + '"]'); await page.waitForSelector('#cm-body[data-tab="' + v + '"]'); };
const lineOf = (page, payee) => page.evaluate(p => { const l = CardUI.imp.lines.find(l => l.payee === p); return l ? l.idx : null; }, payee);
/* 行の分類のタブを開き、その行を表示する */
const showLine = async (page, idx) => {
  const cat = await page.evaluate(i => { const all = document.querySelectorAll('#cm-tab [data-v]'); return [...all].map(b => b.dataset.v); }, idx);
  for (const v of cat) { if (['matched', 'skip', 'unbilled'].includes(v)) continue; await tab(page, v); if (await page.$('.cm-line[data-line="' + idx + '"]')) return v; }
  throw new Error('行 ' + idx + ' が一覧に無い');
};
const bulk = async (page, act) => { await page.click('#bulk-actions'); await page.waitForSelector('#' + act); await page.click('#' + act); };

const STATEMENT = {
  batch: 'S261210-CI', kind: 'card_statement', card_last4: '2222', lines: [
    // 2枚の領収書（30 EUR・20 EUR）が1件の決済。手数料は別
    { date: '2026-11-03', payee: 'RESTAURANT LUMIERE PARIS', amount_jpy: 8400, fee_jpy: 250, foreign_amount: 50, currency: 'EUR', refund: false },
    // 円の利用。2枚の領収書（パン屋・薬局）を同じ端末でまとめて払った（店名は明細と違う）→ 本人がまとめる
    { date: '2026-11-04', payee: 'SUMUP *KIOSQUE', amount_jpy: 3000, refund: false },
    // 私的利用
    { date: '2026-11-09', payee: 'AMAZON PERSONAL', amount_jpy: 5000, refund: false },
    // 読み取りの誤り（外貨が 21 → 正しくは 20）→ 修正すると領収書と一致
    { date: '2026-11-08', payee: 'MONOPRIX PARIS', amount_jpy: 3300, foreign_amount: 21, currency: 'EUR', refund: false },
    // 領収書のない利用 → 新規登録
    { date: '2026-11-10', payee: 'UBER TRIP', amount_jpy: 2400, foreign_amount: 14, currency: 'EUR', refund: false },
  ],
};

(async () => {
  fs.rmSync(path.join(OUT, WEBKIT ? 'profile-webkit' : 'profile'), { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, WEBKIT ? 'profile-webkit' : 'profile');
  const ctx = WEBKIT ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    : await chromium.launchPersistentContext(dir, { viewport: { width: 1280, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  await ctx.route(url => url.hostname.includes('frankfurter'), r => r.abort('failed'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });

  await page.evaluate(async () => {
    Store.saveSettings({ methods: ['クレジットカード', '現金', '電子決済', 'その他', '遠征カード', '日常カード'], currencies: ['JPY', 'EUR', 'USD'], rates: { EUR: 165 },
      cards: [{ id: 'cdA', name: '日常カード', last4: '1111', at: '2026-10-01T00:00:00Z' }, { id: 'cdB', name: '遠征カード', last4: '2222', at: '2026-10-01T00:00:00Z' }] });
    Store.put('misc', { id: 'T1', _t: 'trip', name: 'パリ遠征', kind: '大会', country: 'フランス', city: 'パリ', start: '2026-11-02', end: '2026-11-12', cur: 'EUR' });
    const E = o => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], selfJpy: null, memo: '', burden: 'self', method: '遠征カード', card: 'cdB', tripId: 'T1', cat: '食費' }, o));
    E({ id: 'm1', date: '2026-11-03', payee: 'Restaurant Lumière', cur: 'EUR', amount: 30, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'm2', date: '2026-11-03', payee: 'Restaurant Lumière', cur: 'EUR', amount: 20, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'j1', date: '2026-11-04', payee: 'Boulangerie Paul', cur: 'JPY', amount: 1000, rate: 1, jpy: 1000 });
    E({ id: 'j2', date: '2026-11-04', payee: 'Pharmacie Centrale', cur: 'JPY', amount: 2000, rate: 1, jpy: 2000 });
    E({ id: 'e1', date: '2026-11-08', payee: 'Monoprix', cur: 'EUR', amount: 20, rate: 0, jpy: 0, rateMissing: true });
    E({ id: 'a1', date: '2026-10-20', payee: '書店', cur: 'JPY', amount: 1500, rate: 1, jpy: 1500, method: '日常カード', card: 'cdA', tripId: null });
    App.period = '2026-11'; App.mode = 'month';
    await Promise.all(['m1', 'm2', 'j1', 'j2', 'e1', 'a1', 'T1'].map(id => Store.written(id)));
  });

  await step('CI1. ホームの「カード明細取り込み」・＋の「カード明細を取り込む」から取り込み画面が開く（5つの方法）。メニューの名前は「カード明細」', async () => {
    await page.goto(BASE + '#home'); await page.waitForSelector('#q-card');
    const box = await page.$eval('#q-card', el => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, text: el.textContent }; });
    assert.match(box.text, /カード明細取り込み/); assert.ok(box.h >= 44, 'ボタンが小さい: ' + box.h);
    await page.click('#q-card');
    await page.waitForSelector('#ci-src');
    assert.strictEqual(await page.evaluate(() => location.hash), '#card');
    for (const id of ['ci-paste', 'ci-photo', 'ci-pdf', 'ci-pick', 'ci-json']) assert.ok(await page.isVisible('#' + id), id + ' が無い');
    await page.waitForTimeout(500);
    const top = await page.$eval('#ci-src', el => el.getBoundingClientRect().top);
    assert.ok(top < 844, '取り込みの方法が画面に見えていない: ' + top);
    assert.strictEqual(await page.textContent('#page-title'), 'カード明細');
    // ＋（追加）から
    await page.goto(BASE + '#home'); await page.waitForSelector('#q-card');
    await page.evaluate(() => openAddMenu());
    await page.waitForSelector('#add-card'); await page.click('#add-card');
    await page.waitForSelector('#ci-src');
    assert.strictEqual(await page.evaluate(() => location.hash), '#card');
  });

  await step('CI2. カードごとの管理: 件数と最終取り込み・「明細を取り込む」でそのカードを選ぶ・「照合状況」でそのカードに絞り込む', async () => {
    await page.waitForSelector('#cc-stat-cdB');
    assert.match(await page.textContent('#cc-stat-cdB'), /利用 5件 · 照合済み 0件 · 請求額未確定 3件 · 明細の取り込みなし/);
    assert.match(await page.textContent('#cc-stat-cdA'), /利用 1件/);
    await page.click('#cc-imp-cdB');
    await page.waitForSelector('#ci-card .pick-btn.on[data-v="cdB"]');
    assert.strictEqual(await page.evaluate(() => CardUI.card), 'cdB');
    assert.ok(await page.isVisible('#ci-method .pick-btn.on[data-v="遠征カード"]'), '支払い方法がカードに合わせて選ばれない');
    await page.click('#cc-over-cdA');
    await page.waitForSelector('#cm-f-now');
    assert.match(await page.textContent('#cm-f-now'), /日常カード/);
    await page.evaluate(() => { CardUI.f = {}; });
  });

  await step('CI3. ChatGPT の回答を取り込む → 一覧に円の請求額・外貨・逆算レート・手数料。反映前に行を修正（識別は変えない）', async () => {
    await page.goto(BASE + '#card'); await page.waitForSelector('#ci-json');
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }));
    await page.fill('#ci-ai-answer', '```json\n' + JSON.stringify(STATEMENT) + '\n```');
    await page.click('#ci-ai-import');
    await page.waitForSelector('#ci-sum');
    assert.match(await page.textContent('#ci-sum'), /明細 5行/);
    assert.strictEqual(await page.evaluate(() => CardUI.imp.card), 'cdB', '下4桁からカードを判別しない');
    const iR = await lineOf(page, 'RESTAURANT LUMIERE PARIS');
    await showLine(page, iR);
    const cells = await page.$eval('.cm-line[data-line="' + iR + '"]', el => ({ fx: el.querySelector('.cm-fx').textContent, jpy: el.querySelector('.cm-jpy').textContent }));
    assert.match(cells.fx, /50/); assert.match(cells.fx, /@168\.00円/, '逆算レート（手数料を除く）: ' + cells.fx);
    assert.match(cells.jpy, /8,650/); assert.match(cells.jpy, /うち手数料 ¥250/, cells.jpy);
    // 読み取りの誤りを直す（外貨 21 → 20、手数料 100）
    const iM = await lineOf(page, 'MONOPRIX PARIS');
    const fp0 = await page.evaluate(i => CardUI.imp.lines.find(l => l.idx === i).fp, iM);
    await showLine(page, iM);
    await page.click('#ci-edit-' + iM);
    await page.waitForSelector('#ce-foreign');
    const fs16 = await page.$eval('#ce-foreign', el => parseFloat(getComputedStyle(el).fontSize)); assert.ok(fs16 >= 16, '入力欄の文字が小さい（iPhone で拡大される）');
    await page.fill('#ce-foreign', '20'); await page.fill('#ce-fee', '100');
    await page.click('#ce-save');
    await page.waitForSelector('#ce-save', { state: 'detached' });
    const l = await page.evaluate(i => CardUI.imp.lines.find(l => l.idx === i), iM);
    assert.deepStrictEqual([l.foreign, l.cur, l.fee, l.amount, l.fp], [20, 'EUR', 100, 3300, fp0]);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_session')).lines.find(x => x.payee === 'MONOPRIX PARIS'));
    assert.strictEqual(saved.foreign, 20, '修正が途中保存されない');
    const r = await page.evaluate(i => CardUI.imp.results.find(r => r.line.idx === i), iM);
    assert.ok(r.pick === 'e1' || r.best === 'e1', '修正後に照合し直されない: ' + JSON.stringify([r.status, r.best]));
  });

  await step('CI4. 複数の領収書が1件の決済: 組み合わせが最有力に出る → 確定すると請求額・手数料を金額の割合で分ける', async () => {
    const iR = await lineOf(page, 'RESTAURANT LUMIERE PARIS');
    await showLine(page, iR);
    const m = await page.$eval('.cm-line[data-line="' + iR + '"] .cm-match', el => ({ cls: el.className, cand: el.dataset.cand, text: el.textContent }));
    assert.strictEqual(m.cand, 'multi:m1,m2', JSON.stringify(m)); assert.match(m.cls, /sugg/); assert.match(m.text, /候補（未選択）/); assert.match(m.text, /2件の合計/); assert.match(m.text, /Restaurant Lumière ＋ Restaurant Lumière/);
    await page.click('#ci-use-' + iR); // 本人が選ぶ → 確定の対象にチェックが入る
    assert.ok(await page.isChecked('#ci-pick-' + iR));
    await page.click('#cm-confirm');
    await okDlg(page);
    const [a, b] = [await tx(page, 'm1'), await tx(page, 'm2')];
    assert.strictEqual(a.billed + b.billed, 8650); assert.deepStrictEqual([a.billed, b.billed, a.fee, b.fee], [5190, 3460, 150, 100]);
    assert.deepStrictEqual(a.cardMatched.group, ['m1', 'm2']); assert.strictEqual(a.cardMatched.fp, b.cardMatched.fp);
    assert.ok(!a.rateMissing && !b.rateMissing, '円換算が確定しない');
  });

  await step('CI5. 組み合わせが出ない決済は「まとめて1件の決済にする」で選ぶ（合計の一致を表示）→ 確定', async () => {
    const iS = await lineOf(page, 'SUMUP *KIOSQUE');
    await showLine(page, iS);
    await page.evaluate(i => { const d = document.querySelector('.cm-line[data-line="' + i + '"] details.cm-more'); d.open = true; }, iS);
    await page.click('#ci-combine-' + iS);
    await page.waitForSelector('#cmb-j1');
    assert.ok(!(await page.$('#cmb-m1')), '照合済みの支出が選べる');
    await page.click('.cmb-row[data-id="j1"] .cm-cstore'); // 行のどこを押しても選べる
    assert.match(await page.textContent('#cmb-sum'), /一致していません/);
    await page.check('#cmb-j2');
    assert.match(await page.textContent('#cmb-sum'), /選んだ 2件の合計: ¥3,000.*一致しています/);
    await page.click('#cmb-ok');
    await page.waitForSelector('#cmb-ok', { state: 'detached' });
    assert.strictEqual(await page.evaluate(i => CardUI.imp.sel.get(i), iS), 'multi:j1,j2');
    await showLine(page, iS);
    assert.strictEqual(await page.$eval('.cm-line[data-line="' + iS + '"] .cm-match', el => el.dataset.cand), 'multi:j1,j2');
    // 再読み込みしても選択が残る（途中保存）
    await page.reload(); await page.waitForSelector('#cm-tab');
    assert.strictEqual(await page.evaluate(i => CardUI.imp.sel.get(i), iS), 'multi:j1,j2', '途中保存に残らない');
    await showLine(page, iS);
    await page.check('#ci-pick-' + iS);
    await bulk(page, 'cm-do-apply');
    await okDlg(page);
    const [a, b] = [await tx(page, 'j1'), await tx(page, 'j2')];
    assert.deepStrictEqual([a.cardMatched.share, b.cardMatched.share, a.cardMatched.diff, b.cardMatched.diff, a.jpy, b.jpy], [1000, 2000, 0, 0, 1000, 2000]);
  });

  await step('CI6. 私的利用・対象外（経費にしない）と、領収書のない利用の新規登録・修正した行の照合', async () => {
    const iA = await lineOf(page, 'AMAZON PERSONAL'), iU = await lineOf(page, 'UBER TRIP'), iM = await lineOf(page, 'MONOPRIX PARIS');
    const n0 = await page.evaluate(() => Store.txs().length);
    await showLine(page, iA);
    await page.check('#ci-pick-' + iA);
    await bulk(page, 'cm-do-skip');
    await okDlg(page);
    assert.strictEqual(await page.evaluate(() => Store.txs().length), n0, '私的利用を経費に登録した');
    await tab(page, 'skip');
    assert.match(await page.textContent('#cm-tab [data-v="skip"]'), /私的利用・対象外/);
    assert.match(await page.textContent('#cm-body'), /AMAZON PERSONAL/);
    await showLine(page, iU);
    await page.check('#ci-pick-' + iU);
    await bulk(page, 'cm-do-new');
    await okDlg(page);
    const nu = await page.evaluate(() => Store.txs().find(t => t.payee === 'UBER TRIP'));
    assert.ok(nu && nu.src === 'card-import' && nu.billed === 2400 && nu.card === 'cdB' && nu.tripId === 'T1', JSON.stringify(nu));
    await showLine(page, iM);
    if (await page.$('#ci-use-' + iM)) await page.click('#ci-use-' + iM); else await page.check('#ci-pick-' + iM);
    await page.click('#cm-confirm');
    await okDlg(page);
    const e1 = await tx(page, 'e1');
    assert.deepStrictEqual([e1.billed, e1.fee], [3300, 100]);
    assert.strictEqual(await page.evaluate(() => CardUI.imp), null, 'すべて処理したのに取り込み途中が残る');
    assert.match(await page.textContent('#cc-stat-cdB'), /照合済み 6件/);
    assert.match(await page.textContent('#cc-stat-cdB'), /最終取り込み/);
  });

  await step('CI7. 照合の解除はまとめた支出をすべて戻す。同じ明細をもう一度取り込んでも二重にならない', async () => {
    await tab(page, 'matched');
    await page.click('[data-unmatch="m2"]');
    await page.waitForTimeout(300);
    const [a, b] = [await tx(page, 'm1'), await tx(page, 'm2')];
    assert.ok(!a.cardMatched && !b.cardMatched && !a.billed && !b.billed && a.rateMissing && b.rateMissing, 'まとめた支出が戻らない');
    // 同じ明細をもう一度: 処理済みの行は取り込み済み、解除した行だけが照合し直せる
    await page.click('#ci-json');
    await page.waitForSelector('#ci-ai-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }));
    await page.fill('#ci-ai-answer', JSON.stringify(STATEMENT));
    await page.click('#ci-ai-import');
    await page.waitForSelector('#ci-sum');
    assert.match(await page.textContent('#ci-sum'), /取り込み済み 4行/);
    const open = await page.evaluate(() => CardUI.imp.results.filter(r => r.status !== 'done').map(r => [r.line.payee, r.best]));
    assert.deepStrictEqual(open, [['RESTAURANT LUMIERE PARIS', 'multi:m1,m2']]);
    const n = await page.evaluate(() => Store.txs().filter(t => t.payee === 'UBER TRIP').length);
    assert.strictEqual(n, 1, '新規登録が二重になった');
    await page.screenshot({ path: path.join(OUT, 'cardimp' + (WEBKIT ? '-iphone' : '-mac') + '.png'), fullPage: true });
  });

  await step('CI8. ページのエラーなし', async () => { assert.deepStrictEqual(errors, []); });

  await ctx.close(); serverProc.kill();
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fail.length) + '/' + results.length + ' passed' + (fail.length ? '\nFAILED:\n' + fail.map(f => ' - ' + f[1] + ': ' + f[2]).join('\n') : ''));
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
