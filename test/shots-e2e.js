/* スクリーンショット・領収書のまとめ取り込み（2026-12-17）の E2E。実ブラウザ、アプリのコードは模擬なし。画像・回答はすべて合成。
   本物の Claude API・ChatGPT には送らない（ChatGPT は回答の貼り付け、Claude API は中継サーバーの応答を ctx.route で再現）。
   SH1. ＋ →「まとめて取り込む」→ 紙の領収書・決済履歴（2枚が重なったスクショ）・カード明細・関係ない画像の6枚を選ぶ → 端末に保存（未処理の一覧・AI の未処理には入らない）
   SH2. ChatGPT に送る → 回答（バッチ M…）を取り込む。同じ回答をもう一度 → 取り込み済みとして拒否
   SH3. 確認画面: 同じ決済を1件に（決済履歴＋紙の領収書・重なったスクショ）、決め手の無いものは要確認で未選択、登録済みの支出は紐付け。
        負担区分・遠征をまとめて設定し、1件を私的利用にして登録 → 新しい支出・画像の紐付け・別表記の店名・カード。二重登録なし
   SH4. カード明細の行を照合画面へ → カードは下4桁から選ばれ、ALIPAY*STARBUCKS が登録した支出と照合 → 円の請求額と実質の為替レート
   SH5. 同じ決済が写った別のスクショを後から取り込む → 登録済みの支出に画像だけ紐付け（新しい支出を作らない）。私的利用にした決済は次回も私的利用
   SH5b. 返金は元の支出に返金額を記録（新しい支出を作らない）・割引はメモに・要確認の行を修正して登録・元の読み取り結果を画像に残す
   SH5c. WeChat Pay の返金（複数回の一部返金・残りを超える返金は記録しない）・受け取ったお金（精算金）は経費にしない
   SH6. Claude API の方式: 1回1枚で送り、上限（課金の停止）の応答で止める（残りは画像のまま）
   SH7. 終える → 登録しなかった画像は消さずに未処理の領収書に戻る
   実行: node test/shots-e2e.js（SHOTS_BROWSER=webkit で WebKit。ポート SHOTS_E2E_PORT、既定 8902） */
const pw = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const BROWSER = process.env.SHOTS_BROWSER === 'webkit' ? 'webkit' : 'chromium';
const PORT = +process.env.SHOTS_E2E_PORT || (BROWSER === 'webkit' ? 8904 : 8902), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc;
function startServer() {
  return new Promise(resolve => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 12).join('\n     ')); }
}
const E = o => Object.assign({ date: '2026-11-05', date_certain: true, time: null, payee: null, payee_alt: [], amount: null, currency: 'CNY', amount_jpy: null, fee_jpy: null, card_last4: null, payment_method: 'unknown', service: null, order_no: null, refund: false, category: null, description: null }, o);
// 画像の番号 → 読み取り結果（ファイル名の順に R1〜R6）
const IMAGES = {
  'r1-receipt.png': { doc_type: 'paper_receipt', service: null, card_last4: null, entries: [E({ time: '12:31', payee: 'STARBUCKS COFFEE 上海', amount: 38, category: '食費' })] },
  'r2-alipay.png': { doc_type: 'payment_history', service: 'alipay', card_last4: '1234', entries: [E({ time: '12:35', payee: '星巴克', payee_alt: ['Starbucks'], amount: 38, payment_method: 'card', service: 'alipay', card_last4: '1234' }), E({ time: '18:02', payee: '海底捞', payee_alt: ['Haidilao'], amount: 256.5, payment_method: 'emoney', service: 'alipay' }), E({ date: '2026-11-06', time: '09:10', payee: '上海酒店', payee_alt: ['Shanghai Hotel'], amount: 600, payment_method: 'emoney', service: 'alipay' }), E({ date: '2026-11-06', time: '21:00', payee: '私人商店', amount: 99, payment_method: 'emoney', service: 'alipay' })] },
  'r3-alipay2.png': { doc_type: 'payment_history', service: 'alipay', card_last4: null, entries: [E({ time: '18:02', payee: '海底捞火锅', amount: 256.5, payment_method: 'emoney', service: 'alipay' }), E({ date: '2026-11-07', payee: '出租车', amount: 50, payment_method: 'emoney', service: 'alipay' })] },
  'r4-taxi.png': { doc_type: 'paper_receipt', service: null, card_last4: null, entries: [E({ date: '2026-11-07', payee: 'SHANGHAI TAXI', amount: 50 })] },
  'r5-card.png': { doc_type: 'card_statement', service: null, card_last4: '1234', entries: [E({ payee: 'ALIPAY*STARBUCKS', amount: 38, amount_jpy: 812, payment_method: 'card' }), E({ date: '2026-11-08', payee: 'MUSEUM SHANGHAI', amount: 60, amount_jpy: 1290, payment_method: 'card' })] },
  'r6-cat.png': { doc_type: 'other', service: null, card_last4: null, entries: [] },
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile-shots-' + BROWSER);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await pw[BROWSER].launchPersistentContext(dir, Object.assign({ viewport: { width: 390, height: 844 } }, BROWSER === 'chromium' ? { executablePath: '/opt/pw-browsers/chromium' } : { serviceWorkers: 'block' /* WebKit では Service Worker 経由の通信を ctx.route で差し替えられない（TEST_GUIDE） */ }));
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => {
    window.open = () => null;
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => clip }, configurable: true });
    try { Object.defineProperty(navigator, 'share', { value: undefined, configurable: true }); Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true }); } catch (e) { /* 環境による */ }
  });
  // 為替レート（外部）は通信しない
  await ctx.route(/frankfurter/, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ amount: 1, base: 'CNY', date: '2026-11-05', rates: { JPY: 21 } }) }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  // 合成の画像（内容の違う PNG）
  const files = {};
  { const p2 = await ctx.newPage(); for (const name of Object.keys(IMAGES).concat(['r7-again.png', 'b1.png', 'b2.png', 'a1.png', 'a2.png', 'a3.png'])) { await p2.setContent('<body style="margin:0;background:#fff;font:28px sans-serif"><div style="padding:20px">' + name + ' ' + Math.random() + '</div></body>'); files[name] = { name, mimeType: 'image/png', buffer: await p2.screenshot({ clip: { x: 0, y: 0, width: 300, height: 200 } }) }; } await p2.close(); }
  await page.evaluate(() => {
    Store.saveSettings({ cards: [{ id: 'cdA', name: 'テストカード', last4: '1234', at: nowIso() }], methods: ['現金', 'テストカード', 'Alipay'], currencies: ['JPY', 'CNY'] });
    Store.put('misc', { id: 'T1', _t: 'trip', name: '上海大会', kind: '大会', country: '中国', city: '上海', start: '2026-11-03', end: '2026-11-10', cur: 'CNY' });
    // 登録済み（手入力）のホテル: まとめ取り込みで二重登録しない
    Store.put('tx', Object.assign(txDefaults('exp'), { id: 'tHotel', date: '2026-11-06', payee: 'Shanghai Hotel', amount: 600, cur: 'CNY', rate: 21, jpy: 12600, method: 'Alipay', cat: '宿泊費', receiptIds: [] }));
    AI.setCfg({ mode: 'chatgpt', consentChatgpt: nowIso(), gptChunk: 10 });
  });
  const pick = async (btnSel, names) => { const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click(btnSel)]); await fc.setFiles(names.map(n => files[n])); };
  const S = () => page.evaluate(() => JSON.parse(localStorage.getItem('kh_shots') || 'null'));
  const answerFor = (batch, map) => JSON.stringify({ batch: batch.id, kind: 'shots', images: batch.labels.map((l, i) => Object.assign({ label: l, image_batch: batch.id }, map[i])) });
  const paste = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#shots-paste'); };

  await step('SH1 6枚を混ぜたまま選んで端末に保存（未処理の一覧・AI の未処理に入らない）', async () => {
    await page.click('#tab-add');
    await page.waitForSelector('#add-shots'); await page.click('#add-shots');
    await page.waitForSelector('#shots-pick');
    await pick('#shots-pick', Object.keys(IMAGES));
    await page.waitForSelector('#shots-status', { timeout: 15000 });
    const s = await S();
    assert.strictEqual(s.rcIds.length, 6);
    const st = await page.evaluate(ids => ({ shot: ids.every(id => Store.st.rc.get(id).shot), pending: AI.pending().length, ocr: ids.some(id => Store.st.rc.get(id).ocr) }), s.rcIds);
    assert.ok(st.shot); assert.strictEqual(st.pending, 0, '領収書の AI 読み取りの対象にした'); assert.ok(!st.ocr, '端末内OCRを動かした');
    assert.ok(/未読み取り 6枚/.test(await page.textContent('#shots-status')));
  });

  let batch;
  await step('SH2 ChatGPT に送って回答を取り込む（バッチ M…）。同じ回答は二重に取り込まない', async () => {
    await page.click('#shots-gpt');
    await page.waitForSelector('#shots-send');
    assert.ok(/M\d{6}-[0-9A-Z]{4}/.test(await page.textContent('#shots-prompt')));
    const s = await S(); batch = s.batches[0];
    assert.strictEqual(batch.rcIds.length, 6);
    await page.click('#shots-goto-answer'); await page.waitForSelector('#shots-paste');
    const names = await page.evaluate(ids => ids.map(id => Store.st.rc.get(id).name), batch.rcIds);
    const text = '読み取りました\n```json\n' + answerFor(batch, names.map(n => IMAGES[n])) + '\n```';
    await paste(text);
    await page.waitForSelector('#shots-status', { timeout: 5000 }).catch(async e => { throw new Error('取り込めない: ' + await page.evaluate(() => (document.querySelector('#shots-answer-err') || {}).textContent)); });
    assert.strictEqual(Object.keys((await S()).res).length, 6);
    assert.ok(/読み取り済み 6枚/.test(await page.textContent('#shots-status')));
    // 同じ回答をもう一度（どの取り込み画面からでも）
    const again = await page.evaluate(t => Shots.importAnswer(t), text);
    assert.ok(/取り込み済み/.test(again), again);
    // 領収書の回答の取り込み画面に貼っても、まとめ取り込みとして扱う（領収書のバッチには入らない）
    const r = await page.evaluate(t => AI.importChatgpt(t), text);
    assert.strictEqual(r.kind, 'shots');
  });

  await step('SH3 確認画面：同じ決済を1件に・要確認は未選択・登録済みは紐付け → まとめて設定して登録', async () => {
    await page.click('#shots-review'); await page.waitForSelector('#shots-rv');
    const rows = await page.$$eval('.shot-row', els => els.map(e => ({ key: e.dataset.key, text: e.textContent, on: e.querySelector('.shot-check').checked, low: e.classList.contains('low') })));
    const find = re => rows.filter(r => re.test(r.text));
    assert.strictEqual(find(/STARBUCKS/).length, 1, '決済履歴と紙の領収書が1件になっていない'); assert.ok(/2枚を1件に/.test(find(/STARBUCKS/)[0].text));
    assert.strictEqual(find(/海底捞/).length, 1, '重なったスクショの決済が2件');
    assert.ok(/登録済みの支出に紐付け/.test(find(/上海酒店/)[0].text));
    const taxi = find(/TAXI|出租车/); assert.strictEqual(taxi.length, 2, '決め手の無い組み合わせをまとめた'); assert.ok(taxi.every(r => r.low && !r.on), '要確認なのに選択されている');
    assert.ok(!rows.some(r => /MUSEUM/.test(r.text)), 'カード明細の行は候補にしない（照合へ）');
    assert.ok(/カード明細 2行/.test(await page.textContent('#shots-rv')));
    if (process.env.SHOTS_SHOT) await page.screenshot({ path: path.join(OUT, 'shots-review.png'), fullPage: false });
    // 要確認だけ表示
    await page.click('#shots-only-low'); assert.strictEqual(await page.$$eval('.shot-row', e => e.length), 2); await page.click('#shots-only-low');
    // 私的利用（行のボタン）
    const priv = find(/私人商店/)[0];
    await page.click('.shot-row[data-key="' + priv.key + '"] button.btn');
    // 選択中にまとめて設定: 負担区分＝会社への立替・遠征
    await page.click('#shots-bulk-burden'); await page.click('.sheet:last-of-type [data-v="adv_company"]');
    await page.click('#shots-bulk-trip'); await page.click('.sheet:last-of-type [data-v="T1"]');
    await page.click('#shots-register');
    await page.waitForFunction(() => Store.txs().filter(t => t.src === 'shots').length >= 2, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => {
      const tx = Store.txs(), shots = tx.filter(t => t.src === 'shots');
      const sb = shots.find(t => /STARBUCKS/.test(t.payee));
      return { n: shots.length, total: tx.length, sb: sb && { alt: sb.payeeAlt, card: sb.card, method: sb.method, rc: sb.receiptIds.length, burden: sb.burden, trip: sb.tripId, settle: sb.settle, time: sb.time, cat: sb.cat, jpy: sb.jpy },
        hd: shots.find(t => t.payee === '海底捞'), hotel: Store.st.tx.get('tHotel'), priv: tx.some(t => t.payee === '私人商店'), fps: Object.keys(Store.st.settings.shotPrivate || {}).length,
        rcs: Store.rcs().filter(x => x.shot).map(x => ({ n: x.name, tx: x.txId, txIds: x.txIds, keep: !!x.keep })) };
    });
    assert.strictEqual(r.n, 2, '新しい支出は STARBUCKS と 海底捞 の2件だけ: ' + r.n);
    assert.deepStrictEqual([r.sb.card, r.sb.method, r.sb.rc, r.sb.burden, r.sb.trip, r.sb.time, r.sb.cat, r.sb.jpy], ['cdA', 'テストカード', 2, 'adv_company', 'T1', '12:35', '食費', 798]);
    assert.ok(r.sb.alt.includes('星巴克') && r.sb.settle && r.sb.settle.status === 'unfiled');
    assert.strictEqual(r.hd.method, 'Alipay', '決済サービスから支払い方法'); assert.strictEqual(r.hd.receiptIds.length, 2);
    assert.strictEqual(r.hotel.receiptIds.length, 1, '登録済みのホテルに画像を紐付けていない'); assert.strictEqual(r.hotel.amount, 600); assert.strictEqual(r.hotel.cat, '宿泊費', '登録済みの値を書き換えた');
    assert.ok(!r.priv && r.fps === 1, '私的利用を登録した');
    const alipay = r.rcs.find(x => x.n === 'r2-alipay.png'); assert.ok(alipay.txIds.length === 3, '複数の決済が写った画像を各支出に紐付けていない: ' + JSON.stringify(alipay));
    assert.ok(r.rcs.find(x => x.n === 'r6-cat.png').keep && r.rcs.find(x => x.n === 'r5-card.png').keep, '関係ない画像・カード明細を保管にしていない');
    // 残り: 要確認のタクシー2件
    assert.strictEqual(await page.$$eval('.shot-row', e => e.length), 2);
  });

  await step('SH4 カード明細の行を既存の照合画面へ → 下4桁でカードを選び、別表記の店名で照合・実質レート', async () => {
    await page.click('#shots-stmt-1234');
    await page.waitForFunction(() => location.hash === '#card' && CardUI.imp && CardUI.imp.lines && CardUI.imp.lines.length === 2, null, { timeout: 15000 });
    const st = await page.evaluate(() => ({ card: CardUI.imp.card, res: CardUI.imp.results.map(r => ({ p: r.line.payee, s: r.status, pick: r.pick, best: r.best })) }));
    assert.strictEqual(st.card, 'cdA');
    const sb = st.res.find(r => /STARBUCKS/.test(r.p));
    const sbId = await page.evaluate(() => Store.txs().find(t => t.src === 'shots' && /STARBUCKS/.test(t.payee)).id);
    assert.ok(sb.s === 'matched' && sb.pick === sbId, JSON.stringify(st.res));
    await page.click('#cm-tab [data-v="sure"]'); await page.click('#cm-sure'); await page.click('#cm-confirm'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForFunction(id => Store.st.tx.get(id).billed === 812, sbId, { timeout: 10000 });
    const t = await page.evaluate(id => Store.st.tx.get(id), sbId);
    assert.strictEqual(t.rate, 21.3684); assert.strictEqual(t.fxSource.src, 'カード確定請求額'); assert.strictEqual(t.receiptIds.length, 2, '照合で領収書が外れた');
    // 照合したら同じ行は二度と出ない
    const again = await page.evaluate(() => CardUI.imp ? CardUI.imp.results.filter(r => /STARBUCKS/.test(r.line.payee) && r.status !== 'done').length : 0);
    assert.strictEqual(again, 0);
    await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); location.hash = 'home'; });
  });

  await step('SH5 同じ決済の別のスクショを後から → 登録済みに画像だけ紐付け。私的利用は次回も私的利用', async () => {
    await page.evaluate(() => Shots.open()); await page.waitForSelector('#shots-add');
    await pick('#shots-add', ['r7-again.png']);
    await page.waitForSelector('#shots-gpt'); await page.click('#shots-gpt'); await page.waitForSelector('#shots-goto-answer');
    const s = await S(); const b = s.batches.find(x => !x.imported);
    assert.strictEqual(b.rcIds.length, 1, '読み取り済みの画像を送り直した');
    await page.click('#shots-goto-answer'); await page.waitForSelector('#shots-paste');
    await paste(answerFor(b, [{ doc_type: 'payment_history', service: 'alipay', card_last4: null, entries: [E({ time: '12:35', payee: '星巴克', payee_alt: ['Starbucks'], amount: 38, service: 'alipay' }), E({ date: '2026-11-06', time: '21:00', payee: '私人商店', amount: 99, service: 'alipay' })] }]));
    await page.waitForSelector('#shots-review'); await page.click('#shots-review'); await page.waitForSelector('#shots-rv');
    const rows = await page.$$eval('.shot-row', els => els.map(e => ({ text: e.textContent, on: e.querySelector('.shot-check').checked })));
    const sb = rows.find(r => /STARBUCKS|星巴克/.test(r.text)); assert.ok(sb && /登録済みの支出に紐付け/.test(sb.text), JSON.stringify(rows.map(r => r.text)));
    const pv = rows.find(r => /私人商店/.test(r.text)); assert.ok(pv && /私的利用/.test(pv.text), '前回の私的利用を覚えていない');
    const n0 = await page.evaluate(() => Store.txs().length);
    // タクシーの要確認2件は選ばずに、選択中（STARBUCKS と私人商店）を登録
    await page.click('#shots-register'); await page.waitForTimeout(800);
    const r = await page.evaluate(() => ({ n: Store.txs().length, sb: Store.txs().find(t => t.src === 'shots' && /STARBUCKS/.test(t.payee)) }));
    assert.strictEqual(r.n, n0, '二重登録した'); assert.strictEqual(r.sb.receiptIds.length, 3); assert.strictEqual(r.sb.billed, 812, '照合済みの請求額を変えた');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('SH5b 返金は元の支出へ・割引・要確認の行を修正して登録・元の読み取り結果を残す', async () => {
    await page.evaluate(() => Shots.open()); await page.waitForSelector('#shots-add');
    await pick('#shots-add', ['b1.png']);
    await page.waitForSelector('#shots-gpt'); await page.click('#shots-gpt'); await page.waitForSelector('#shots-goto-answer');
    const b = (await S()).batches.find(x => !x.imported);
    await page.click('#shots-goto-answer'); await page.waitForSelector('#shots-paste');
    await paste(answerFor(b, [{ doc_type: 'payment_history', service: 'alipay', card_last4: null, entries: [
      E({ date: '2026-11-06', time: '10:00', payee: '海底捞', amount: 56.5, service: 'alipay', refund: true }),
      E({ date_certain: false, time: '15:20', payee: '奶茶店', amount: 20, discount: 3, service: 'alipay' })] }]));
    await page.waitForSelector('#shots-review'); await page.click('#shots-review'); await page.waitForSelector('#shots-rv');
    const rows = await page.$$eval('.shot-row', els => els.map(e => ({ key: e.dataset.key, text: e.textContent, on: e.querySelector('.shot-check').checked, low: e.classList.contains('low') })));
    const rf = rows.find(r => /海底捞/.test(r.text)), tea = rows.find(r => /奶茶店/.test(r.text));
    assert.ok(rf && rf.low && !rf.on && /返金（元の支出に反映）/.test(rf.text) && /返金先/.test(rf.text), JSON.stringify(rf));
    assert.ok(tea && tea.low && !tea.on && /利用日/.test(tea.text) && /割引/.test(tea.text), JSON.stringify(tea));
    // 要確認の行を修正（利用日を確認）→ 選択される
    await page.click('.shot-row[data-key="' + tea.key + '"] .shot-edit'); await page.waitForSelector('#shots-fix-date');
    await page.fill('#shots-fix-date', '2026-11-07'); await page.click('#shots-fix-save');
    await page.waitForFunction(k => { const r = document.querySelector('.shot-row[data-key="' + k + '"]'); return r && /修正済み/.test(r.textContent) && r.querySelector('.shot-check').checked; }, tea.key, { timeout: 5000 });
    await page.click('.shot-row[data-key="' + rf.key + '"] .shot-check');
    const hd0 = await page.evaluate(() => Store.txs().find(t => t.src === 'shots' && t.payee === '海底捞'));
    const n0 = await page.evaluate(() => Store.txs().length);
    // 修正した行だけを登録対象に（ほかの要確認は選ばない）
    await page.click('#shots-register'); await page.waitForTimeout(800);
    const r = await page.evaluate(id => ({ n: Store.txs().length, hd: Store.st.tx.get(id), tea: Store.txs().find(t => t.payee === '奶茶店'), rc: Store.rcs().find(x => x.name === 'b1.png') }), hd0.id);
    assert.strictEqual(r.n, n0 + 1, '返金から支出を作った・二重登録した');
    assert.strictEqual(r.hd.amount, 256.5, '元の金額を変えた'); assert.strictEqual(r.hd.refunds.length, 1);
    assert.strictEqual(r.hd.refundJpy, Math.round(hd0.jpy * 56.5 / 256.5), '返金額（円）');
    assert.deepStrictEqual([r.tea.date, r.tea.amount, r.tea.cur], ['2026-11-07', 20, 'CNY']); assert.ok(/割引 3 CNY/.test(r.tea.memo), r.tea.memo);
    const e1 = r.rc.shotRes.entries[1];
    assert.ok(e1.edited && e1.orig.date === '2026-11-05' && e1.date === '2026-11-07', '元の読み取り結果と修正を画像に残していない: ' + JSON.stringify(e1));
    assert.ok(r.rc.txIds.includes(hd0.id) && r.rc.txIds.includes(r.tea.id), '画像を返金先・新しい支出に紐付けていない');
    await page.evaluate(() => Sheet.closeAll());
    await page.evaluate(id => Receipts.view(Store.st.rc.get(id)), r.rc.id); await page.waitForSelector('#rc-shot-res');
    assert.ok(/修正前: 2026-11-05/.test(await page.textContent('#rc-shot-res')));
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('SH5c 複数回の一部返金（残りを超える分は記録しない）・受け取ったお金は経費にしない', async () => {
    await page.evaluate(() => Shots.open()); await page.waitForSelector('#shots-add');
    await pick('#shots-add', ['b2.png']);
    await page.waitForSelector('#shots-gpt'); await page.click('#shots-gpt'); await page.waitForSelector('#shots-goto-answer');
    const b = (await S()).batches.find(x => !x.imported);
    await page.click('#shots-goto-answer'); await page.waitForSelector('#shots-paste');
    await paste(answerFor(b, [{ doc_type: 'payment_history', service: 'wechat', card_last4: null, entries: [
      E({ date: '2026-11-08', time: '09:00', payee: '海底捞', amount: 100, service: 'wechat', refund: true }),
      E({ date: '2026-11-09', time: '09:00', payee: '海底捞', amount: 100, service: 'wechat', refund: true }),
      E({ date: '2026-11-10', time: '09:00', payee: '海底捞', amount: 10, service: 'wechat', refund: true }),
      E({ date: '2026-11-09', time: '20:00', payee: '张三', amount: 128, service: 'wechat', incoming: true })] }]));
    await page.waitForSelector('#shots-review'); await page.click('#shots-review'); await page.waitForSelector('#shots-rv');
    assert.ok(/张三/.test(await page.textContent('#shots-incoming')), '受け取ったお金が表示されない');
    const rows = await page.$$eval('.shot-row', els => els.map(e => ({ key: e.dataset.key, text: e.textContent, on: e.querySelector('.shot-check').checked })));
    assert.ok(!rows.some(r => /张三/.test(r.text)), '受け取ったお金を経費の候補にした');
    const rfs = rows.filter(r => /返金/.test(r.text) && /海底捞/.test(r.text));
    assert.strictEqual(rfs.length, 3); assert.ok(rfs.every(r => !r.on), '返金を自動で選んだ');
    for (const r of rfs) await page.click('.shot-row[data-key="' + r.key + '"] .shot-check');
    const before = await page.evaluate(() => { const t = Store.txs().find(x => x.src === 'shots' && x.payee === '海底捞'); return { id: t.id, jpy: t.jpy, n: Store.txs().length }; });
    await page.click('#shots-register'); await page.waitForTimeout(800);
    const r = await page.evaluate(id => { const t = Store.st.tx.get(id); return { n: Store.txs().length, refunds: t.refunds.length, rj: t.refundJpy, eff: Calc.eff(t), amount: t.amount, inc: Store.txs().some(x => x.payee === '张三'), keep: Store.rcs().find(x => x.name === 'b2.png') }; }, before.id);
    assert.strictEqual(r.n, before.n, '返金・受け取ったお金から支出を作った');
    assert.strictEqual(r.refunds, 3, '1回目＋今回の2回（残りを超える3回目は記録しない）: ' + r.refunds);
    assert.ok(r.eff >= 0 && r.eff <= 1 && r.rj <= before.jpy + 1, '支払額を超えて返金した: ' + JSON.stringify(r));
    assert.strictEqual(r.amount, 256.5); assert.ok(!r.inc);
    assert.ok(r.keep.txId || r.keep.keep, '画像が未処理に残った');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('SH6 Claude API の方式：1回1枚で送り、上限（課金の停止）の応答で止める', async () => {
    const calls = [];
    await ctx.route('https://proxy.test/**', async r => {
      const req = r.request(); const body = req.postDataJSON ? req.postDataJSON() : JSON.parse(req.postData() || '{}');
      calls.push({ url: req.url(), n: (body.items || []).length });
      if (calls.length >= 2) return r.fulfill({ status: 402, contentType: 'application/json', body: JSON.stringify({ error: 'upstream_billing', message: '上限に達しました' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shots: { kind: 'shots', images: [{ label: 'R1', doc_type: 'paper_receipt', service: null, card_last4: null, entries: [E({ date: '2026-11-09', payee: 'MUSEUM SHOP', amount: 80 })] }] }, costUsd: 0.0007, spentUsd: 0.01, budgetUsd: 1 }) });
    });
    await page.evaluate(() => AI.setCfg({ mode: 'api', proxyUrl: 'https://proxy.test', consentApi: nowIso(), session: { token: 'tok', expires: Date.now() + 86400000 } }));
    await page.evaluate(() => Shots.open()); await page.waitForSelector('#shots-add');
    await pick('#shots-add', ['a1.png', 'a2.png', 'a3.png']);
    await page.waitForSelector('#shots-api'); await page.click('#shots-api');
    await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForSelector('#shots-status', { timeout: 15000 });
    assert.strictEqual(calls.length, 2, '上限の応答の後も送った: ' + calls.length);
    assert.ok(calls.every(c => /\/v1\/extract-shots$/.test(c.url) && c.n === 1));
    const s = await S();
    assert.strictEqual(s.rcIds.filter(id => !s.res[id]).length, 2, '読み取れなかった画像が残っていない');
  });

  await step('SH7 終える → 登録しなかった画像は消さずに未処理の領収書へ', async () => {
    await page.click('#shots-end'); await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok');
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => ({ s: localStorage.getItem('kh_shots'), left: Store.rcs().filter(x => !x.txId && !x.keep && !x.del).map(x => ({ n: x.name, shot: !!x.shot })), del: Store.rcs().filter(x => x.del).length, pending: AI.pending().length }));
    assert.strictEqual(r.s, null);
    assert.ok(r.left.length === 4 && r.left.every(x => !x.shot), JSON.stringify(r.left)); // タクシーの領収書・API の3枚（タクシーの決済履歴は海底捞と同じ画像で登録済み）
    assert.strictEqual(r.del, 0, '画像を削除した');
    assert.ok(r.pending >= 4, '未処理の領収書に戻っていない');
  });

  await step('ページのエラーなし', async () => { assert.deepStrictEqual(errors, []); });
  await ctx.close(); serverProc.kill();
  const fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fail.length) + '/' + results.length + ' passed (shots-e2e, ' + BROWSER + ')');
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
