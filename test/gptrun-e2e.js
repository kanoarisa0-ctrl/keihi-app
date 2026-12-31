/* ChatGPT 一括読み取り（枚数の上限なし・小分けにして順番に送る）の E2E。実ブラウザ（Chromium）で実際の画面を操作する。
   共有メニュー（navigator.share）は実機の iPhone でしか本物を呼べないため、呼ばれた内容を記録する代役に置き換える。
   G1. 12枚を全選択 → 3枚ずつ4回に自動で分ける。進捗（全体・送信待ち・回答待ち・読み取り完了・登録済み・残り）が正しい
   G2. 回答に無かった番号は送信待ちに戻り、次のバッチで送り直される
   G3. アプリを閉じて開き直しても、同じバッチ（同じ番号）から続きを再開できる
   G4. 共有先に ChatGPT が出なかった → 枚数を減らして分け直す。分け直す前のバッチの回答は取り込まない。共有の記録で原因（枚数/容量）を判定
   G5. 1回の枚数を変えると、まだ共有していないバッチを分け直す
   G6. 最後まで送って一括登録 → 12件がそれぞれ1件ずつ登録され（重複・漏れなし）、一括読み取りが終わる。同じ回答の二重取り込みは拒否
   G7. 取り込み前のバッチは件数に関係なく保存され続ける（古い取り込み済みだけを整理）
   G10. 途中で共有が「キャンセル」になっても方式は切り替わらない（送れていた・もう一度共有する）。写真に保存した後でも「共有で送る」に戻して、
       同じ番号のまま続けられる。重複登録・漏れなし（v2.14.2、実機の不具合 K261215-FUI4・CHANGELOG 67）
   G11. 自動の再開（v2.14.2）：送った後に次の回の画像を先に用意し、取り込んだらすぐ「ChatGPTに送る」。ChatGPT から戻る・アプリが閉じられて起動し直すと
       一括読み取りの画面が自動で開く。先に用意した回があってもバッチ番号の無い回答を取り込める
   G12. 「共有で送る」が基本（2026-12-16）：初期設定は共有。写真の方式に切り替わっていた端末は一度だけ共有に戻し、枚数は引き継ぐ。送り方と枚数は記憶され
       開き直し・取り込み後も同じ。「共有できませんでしたか？」の写真の方式は、もう一度共有しても完了しないときだけ出る
   G13. 実機の状態からの更新（2026-12-16）：写真の方式（4枚ずつ）で全部を写真に保存し、一部を登録した途中で v2.14.2 に更新 → 共有に戻り、
       保存済みの回は同じ番号のまま「ChatGPTに送る」で続けられる。登録済みは二重に登録されず、画像は残る
   実行: node test/gptrun-e2e.js */
const { chromium, webkit } = require('playwright');
const WEBKIT = process.env.GPTRUN_BROWSER === 'webkit'; // GPTRUN_BROWSER=webkit で Safari と同じエンジンでも実行（npm test では両方）
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.GPTRUN_E2E_PORT || 8794, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc;
function startServer() {
  return new Promise(resolve => {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' });
    serverProc.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
let curStep = '（準備）'; // 画面エラーがどの項目で起きたかを記録する（CI の WebKit での調査用）
async function step(name, f) {
  curStep = name.split('.')[0];
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 12).join('\n     ')); }
}
async function makePng(ctx, text, file) {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 360, height: 240 });
  await p.setContent('<body style="font:24px sans-serif;padding:20px;background:#fff">' + text + '</body>');
  const f = path.join(OUT, file);
  await p.screenshot({ path: f }); await p.close();
  return f;
}
const answerFor = (b, skip) => JSON.stringify({ batch: b.id, receipts: b.items.filter(x => !(skip || []).includes(x.label)).map(x => ({
  label: x.label, is_receipt: true, date: '2026-12-01', date_certain: true, time: null, total: 100 + Number(x.rcId.replace(/\D/g, '').slice(-3)), currency: 'JPY', tax: null, tax_rate: null,
  payee: 'Shop ' + x.rcId.slice(-4), payment_method: 'cash', category: '交通費', description: null, receipt_number: null, invoice_reg_no: null, notes: null })) });
const prog = page => page.$$eval('#gpt-prog [data-k]', els => Object.fromEntries(els.map(e => [e.dataset.k, Number(e.querySelector('b').textContent)])));
const curBatch = page => page.evaluate(() => { const r = AI.getRun(); return r && AI.runState(r).cur; });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const dir = path.join(OUT, 'profile-gptrun' + (WEBKIT ? '-webkit' : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = WEBKIT ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    : await chromium.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, executablePath: '/opt/pw-browsers/chromium' });
  await require('./send-ok')(ctx);
  // 共有メニューの代役: 共有された枚数・指示文の有無を記録し、__shareMode='abort' のときは「キャンセル」と同じ AbortError を返す
  await ctx.addInitScript(() => {
    window.__shared = []; window.__opened = [];
    window.open = u => { window.__opened.push(u); return null; }; // ChatGPT を開く操作の代役
    navigator.canShare = () => true;
    navigator.share = async d => { if (window.__shareMode === 'abort') throw new DOMException('Share canceled', 'AbortError'); window.__shared.push({ n: d.files.length, text: !!d.text, bytes: d.files.reduce((s, f) => s + f.size, 0) }); };
  });
  if (!WEBKIT) await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PORT}` });
  else await ctx.addInitScript(() => { // WebKit の自動テストではクリップボードの許可を与えられないため、同じ動きの代役にする
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => clip }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('[' + curStep + '] ' + e.message + (e.stack ? ' @ ' + String(e.stack).split('\n').slice(0, 3).join(' | ') : '')));
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
  await page.evaluate(() => AI.setCfg({ mode: 'chatgpt' }));
  const files = [];
  for (let i = 1; i <= 12; i++) files.push(await makePng(ctx, 'RECEIPT No.' + i + ' TOTAL ' + (i * 100) + ' JPY', 'gptrun_' + i + '.png'));
  await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
  await chooser.setFiles(files);
  await page.waitForFunction(() => Store.rcs().length === 12, null, { timeout: 30000 });
  const allIds = await page.evaluate(() => AI.pending().map(r => r.id));
  const waitReady = () => page.waitForSelector('#gpt-run #gpt-prompt', { state: 'attached', timeout: 20000 });

  await step('G1. 12枚を全選択 → 10枚で止めず、3枚ずつ4回に分けて送る。進捗の6項目が正しい', async () => {
    assert.strictEqual(allIds.length, 12);
    await page.goto(BASE + '#home'); await page.goto(BASE + '#receipts');
    await page.waitForSelector('#ai-pick-open'); await page.click('#ai-pick-open');
    await page.waitForSelector('#ai-picker');
    await page.click('#ai-pick-none'); await page.click('#ai-pick-all');
    assert.strictEqual(await page.locator('#ai-picker .ai-pick-chk:checked').count(), 12, '全選択で12枚選ばれない');
    assert.ok(/12枚・3枚ずつ4回/.test(await page.textContent('#ai-pick-gpt')), 'ボタンの表示: ' + await page.textContent('#ai-pick-gpt'));
    await page.click('#ai-pick-gpt');
    await page.click('#dlg-ok'); // 送信の同意（初回のみ）
    await waitReady();
    const b = await curBatch(page);
    assert.deepStrictEqual(b.items.map(x => x.label), ['R1', 'R2', 'R3']);
    assert.deepStrictEqual(b.items.map(x => x.rcId), allIds.slice(0, 3), '撮影順に送っていない');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 12, waiting: 0, read: 0, registered: 0, remaining: 12 });
    assert.ok(/[KM]B/.test(await page.textContent('#gpt-batch-info')), '容量の表示がない');
    await page.click('#gpt-share');
    await page.waitForFunction(() => window.__shared.length === 1);
    const sh = await page.evaluate(() => window.__shared[0]);
    assert.ok(sh.n === 3 && sh.text, '共有内容が違う: ' + JSON.stringify(sh));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=waiting] b').textContent === '3');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 9, waiting: 3, read: 0, registered: 0, remaining: 12 });
    await page.screenshot({ path: path.join(OUT, 'gptrun-sheet.png') });
  });

  let firstBatch;
  await step('G2. 回答に無かった番号（R3）は送信待ちに戻り、次のバッチの先頭で送り直される', async () => {
    firstBatch = await curBatch(page);
    await page.click('#gpt-goto-import'); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', answerFor(firstBatch, ['R3'])); await page.click('#gpt-import');
    await waitReady();
    await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.id !== id; }, firstBatch.id);
    const b = await curBatch(page);
    assert.deepStrictEqual(b.items.map(x => x.rcId), [allIds[2], allIds[3], allIds[4]], '結果のなかった領収書が送り直されない');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 10, waiting: 0, read: 2, registered: 0, remaining: 12 });
    assert.ok(await page.locator('#gpt-review').count(), '確認して登録のボタンがない');
  });

  await step('G3. アプリを閉じて開き直しても、同じバッチ・同じ番号から続きを再開できる', async () => {
    const before = await curBatch(page);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await page.waitForSelector('#ai-banner-run', { timeout: 10000 });
    assert.ok(/残り 12枚/.test(await page.textContent('#ai-banner-run')), 'バナー: ' + await page.textContent('#ai-banner-run'));
    await page.click('#ai-run-continue');
    await waitReady();
    const after = await curBatch(page);
    assert.deepStrictEqual(after, before, '再開後にバッチが変わった');
    assert.ok((await page.textContent('#gpt-prompt')).includes(before.id), '指示文のバッチIDが違う');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 10, waiting: 0, read: 2, registered: 0, remaining: 12 });
  });

  await step('G4. 共有先に ChatGPT が出なかった → 枚数を減らして分け直す（3→2枚）。分け直す前のバッチの回答は取り込まない。記録から原因を判定', async () => {
    const old = await curBatch(page);
    await page.evaluate(() => { window.__shareMode = 'abort'; });
    await page.click('#gpt-share');
    await page.waitForSelector('#gpt-trouble');
    await page.click('#gpt-trouble-fewer');
    await page.evaluate(() => { window.__shareMode = ''; });
    await waitReady();
    await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.id !== id; }, old.id);
    const b = await curBatch(page);
    assert.deepStrictEqual(b.items.map(x => x.rcId), old.items.map(x => x.rcId).slice(0, 2), '2枚に分け直されていない');
    assert.strictEqual(await page.evaluate(() => AI.cfg().gptChunk), 2);
    assert.ok(/on/.test(await page.getAttribute('#gpt-chunk [data-v="2"]', 'class')), '枚数の選択表示が2枚になっていない');
    const rej = await page.evaluate(a => AI.importChatgpt(a), answerFor(old));
    assert.ok(!rej.ok && /分け直した/.test(rej.error), '分け直す前のバッチの回答が取り込まれた: ' + JSON.stringify(rej));
    const log = await page.evaluate(() => AI.shareLog());
    assert.ok(log.some(e => e.result === 'cancel' && e.reason === 'not-listed' && e.n === 3 && e.bytes > 0), '共有の記録がない: ' + JSON.stringify(log));
    // 2枚なら共有できた → 原因判定の材料になる
    const n0 = await page.evaluate(() => window.__shared.length); // 開き直し（G3）で記録は0から
    await page.click('#gpt-share');
    await page.waitForFunction(n => window.__shared.length === n + 1 && window.__shared[n].n === 2, n0);
    // 判定ロジック（枚数か容量か）
    const d = await page.evaluate(() => [
      AI.shareDiag([{ result: 'ok', n: 3, bytes: 3e6, text: true }, { result: 'cancel', reason: 'not-listed', n: 10, bytes: 2e6, text: true }]).cause,
      AI.shareDiag([{ result: 'ok', n: 5, bytes: 1e6, text: true }, { result: 'cancel', reason: 'not-listed', n: 5, bytes: 6e6, text: true }]).cause,
      AI.shareDiag([{ result: 'ok', n: 5, bytes: 3e6, text: false }, { result: 'cancel', reason: 'not-listed', n: 5, bytes: 3e6, text: true }]).cause,
      AI.shareDiag([]).cause]);
    assert.deepStrictEqual(d, ['count', 'size', 'text', null]);
    assert.ok(await page.locator('#gpt-share-log').count(), '共有の記録の表示がない');
  });

  await step('G5. 1回の枚数を5枚に変えると、まだ共有していない次のバッチは5枚で作られる', async () => {
    const b = await curBatch(page);
    await page.click('#gpt-goto-import'); await page.waitForSelector('#gpt-answer', { state: 'attached' });
    await page.evaluate(() => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; })); await page.fill('#gpt-answer', answerFor(b)); await page.click('#gpt-import');
    await waitReady();
    await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.id !== id; }, b.id);
    assert.strictEqual((await curBatch(page)).items.length, 2);
    await page.click('#gpt-chunk [data-v="5"]');
    await page.waitForFunction(() => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.items.length === 5; });
    await waitReady();
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 8, waiting: 0, read: 4, registered: 0, remaining: 12 });
  });

  await step('G6. 最後まで送って一括登録 → 12件が1件ずつ登録され（重複・漏れなし）、一括読み取りが終わる。二重取り込みは拒否', async () => {
    for (let guard = 0; guard < 10; guard++) {
      const b = await curBatch(page);
      if (!b) break;
      await page.click('#gpt-share');
      // ChatGPT の回答をコピーして戻った想定 → 進行画面の「コピーした回答を取り込む」1タップで取り込み、次のバッチへ
      await page.evaluate(t => navigator.clipboard.writeText(t), answerFor(b));
      await page.click('#gpt-paste-run');
      await page.waitForSelector('#gpt-run');
      await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return !c || c.id !== id; }, b.id);
      await page.waitForFunction(() => { const r = AI.getRun(); const st = AI.runState(r); return !st.queued.length || document.querySelector('#gpt-run #gpt-prompt'); });
    }
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 0, waiting: 0, read: 12, registered: 0, remaining: 12 });
    await page.click('#gpt-review');
    await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ({ txs: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length), run: AI.getRun(), pending: AI.pending().length }), allIds);
    assert.strictEqual(r.txs, 12);
    assert.deepStrictEqual(r.linked, Array(12).fill(1), '重複または漏れ: ' + JSON.stringify(r.linked));
    assert.strictEqual(r.run, null, '一括読み取りが終わっていない');
    assert.strictEqual(r.pending, 0);
    const again = await page.evaluate(a => AI.importChatgpt(a), answerFor(firstBatch));
    assert.ok(!again.ok && /取り込み済み/.test(again.error), '二重取り込みが拒否されない');
    assert.strictEqual(await page.evaluate(() => Store.txs().length), 12);
    await page.evaluate(() => Sheet.closeAll());
    assert.strictEqual(await page.locator('#ai-banner-run').count(), 0, '終了後もバナーが残っている');
  });

  await step('G7. 取り込み前のバッチは件数に関係なく残る（取り込み済みは直近50件まで）', async () => {
    const kept = await page.evaluate(() => {
      const list = [{ id: 'KOLD-OPEN', created: '2026-01-01T00:00:00Z', run: 'run_x', items: [], imported: false }];
      for (let i = 0; i < 70; i++) list.push({ id: 'KDONE-' + i, created: '2026-01-02T00:00:00Z', items: [], imported: '2026-01-02T00:00:00Z' });
      AI.saveBatches(list);
      return JSON.parse(localStorage.getItem('kh_ai_batches')).map(b => b.id);
    });
    assert.ok(kept.includes('KOLD-OPEN'), '取り込み前の古いバッチが消えた');
    assert.strictEqual(kept.length, 51);
  });

  await step('G8. 1回の枚数は1〜10枚のすべてから選べる。バッチ番号の無い回答は、回答待ちが複数あると取り込まない。件数がバッチより多い回答も取り込まない', async () => {
    const r = await page.evaluate(() => {
      const mk = (id, n) => ({ id, created: new Date().toISOString(), items: Array.from({ length: n }, (_, i) => ({ label: 'R' + (i + 1), rcId: 'none' + i })), imported: false });
      localStorage.setItem('kh_ai_batches', JSON.stringify([mk('KTEST-A', 2), mk('KTEST-B', 2)]));
      const rec = l => ({ label: l, is_receipt: true, date: '2026-12-01', date_certain: true, total: 100, currency: 'JPY', payee: 'X', payment_method: 'cash', category: '交通費' });
      const noId = AI.importChatgpt(JSON.stringify({ receipts: [rec('R1')] }));
      const tooMany = AI.importChatgpt(JSON.stringify({ batch: 'KTEST-A', receipts: [rec('R1'), rec('R2'), rec('R3')] }));
      return [noId.ok, /判定できません/.test(noId.error), tooMany.ok, /より多い/.test(tooMany.error), JSON.parse(localStorage.getItem('kh_ai_batches')).filter(b => b.imported).length];
    });
    assert.deepStrictEqual(r, [false, true, false, true, 0]);
    await page.evaluate(() => { localStorage.setItem('kh_ai_batches', '[]'); AI.startRun([Store.rcs()[0].id]); });
    await page.waitForSelector('#gpt-chunk');
    assert.deepStrictEqual(await page.$$eval('#gpt-chunk button', bs => bs.map(b => b.dataset.v)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    await page.click('#gpt-run-end');
    if (await page.locator('#dlg-ok').count()) await page.click('#dlg-ok');
    await page.evaluate(() => Sheet.closeAll());
    assert.strictEqual(await page.evaluate(() => AI.getRun()), null);
  });

  await step('G9. 共有の代わりに「写真に保存して添付」: 12枚を5枚ずつ3回分まとめて1回で保存 → 指示文をコピーして ChatGPT を開く → 回答を順不同で取り込み。別のバッチの画像の回答は取り込まず送り直す。最後に一括登録（重複・漏れなし）', async () => {
    const more = [];
    for (let i = 1; i <= 12; i++) more.push(await makePng(ctx, 'PHOTO MODE RECEIPT No.' + i + ' TOTAL ' + (i * 37) + ' JPY', 'gptrun_p' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(more);
    await page.waitForFunction(() => AI.pending().length === 12, null, { timeout: 30000 });
    const ids = await page.evaluate(() => AI.pending().map(r => r.id));
    const tx0 = await page.evaluate(() => Store.txs().length);
    await page.goto(BASE + '#home'); await page.goto(BASE + '#receipts');
    await page.click('#ai-pick-open'); await page.waitForSelector('#ai-picker'); await page.click('#ai-pick-all');
    await page.click('#ai-pick-gpt');
    await page.waitForSelector('#gpt-via');
    await page.click('#gpt-via [data-v="photos"]');
    await page.click('#gpt-chunk [data-v="5"]');
    await page.waitForSelector('#gpt-save', { timeout: 20000 });
    assert.ok(/12枚・3回分/.test(await page.textContent('#gpt-batch-info')), await page.textContent('#gpt-batch-info'));
    const n0 = await page.evaluate(() => window.__shared.length);
    await page.click('#gpt-save');
    await page.waitForFunction(n => window.__shared.length === n + 1, n0);
    assert.deepStrictEqual(await page.evaluate(() => { const x = window.__shared[window.__shared.length - 1]; return [x.n, x.text]; }), [12, false], '12枚を画像だけで1回に保存していない');
    await page.waitForSelector('#gpt-open');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 0, waiting: 12, read: 0, registered: 0, remaining: 12 });
    const open = await page.evaluate(() => AI.runState(AI.getRun()).open);
    assert.deepStrictEqual(open.map(b => b.items.length), [5, 5, 2]);
    assert.deepStrictEqual([].concat(...open.map(b => b.items.map(x => x.rcId))), ids, '撮影順・重複なしで分かれていない');
    await page.screenshot({ path: path.join(OUT, 'gptrun-photos.png') });
    await page.click('#gpt-open');
    assert.ok((await page.evaluate(() => window.__opened)).some(u => /chatgpt\.com/.test(u)), 'ChatGPT を開いていない');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(clip.includes(open[0].id) && /image_batch/.test(clip), '今回のバッチの指示文がコピーされていない');
    assert.ok((await page.textContent('#gpt-batch')).includes(open[0].id + '」と書かれた R1〜R5'), '添付する画像の案内がない');
    const imp = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#gpt-paste-run'); };
    // 2回目の回答を先に取り込む（順不同でもバッチIDで正しく対応づける）
    await imp(answerFor(open[1]));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '5');
    // 1回目に3回目の画像（R1）を誤って添付した回答 → R1 は取り込まず送信待ちに戻す
    const wrong = JSON.parse(answerFor(open[0])); wrong.receipts[0].image_batch = open[2].id;
    await imp(JSON.stringify(wrong));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '9');
    assert.strictEqual(await page.evaluate(id => !(Store.st.rc.get(id).ai && Store.st.rc.get(id).ai.at), open[0].items[0].rcId), true, '別のバッチの画像の結果が紐付いた');
    await imp(answerFor(open[2]));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '11');
    // 送り直しの1枚が新しいバッチになり、保存 → 取り込み
    await page.waitForSelector('#gpt-save', { timeout: 20000 });
    const redo = await curBatch(page);
    assert.deepStrictEqual(redo.items.map(x => x.rcId), [open[0].items[0].rcId]);
    await page.click('#gpt-save'); await page.waitForSelector('#gpt-open');
    await imp(answerFor(redo));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '12');
    assert.deepStrictEqual(await prog(page), { total: 12, queued: 0, waiting: 0, read: 12, registered: 0, remaining: 12 });
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ({ n: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length) }), ids);
    assert.strictEqual(r.n, tx0 + 12);
    assert.deepStrictEqual(r.linked, Array(12).fill(1), '重複または漏れ: ' + JSON.stringify(r.linked));
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('G10. 共有の「キャンセル」で手動の方式に切り替わらない。写真に保存した後でも共有に戻して同じ番号で続けられる。重複・漏れなし', async () => {
    await page.evaluate(() => Sheet.closeAll());
    const tx0 = await page.evaluate(() => Store.txs().length);
    const fs8 = [];
    for (let i = 1; i <= 6; i++) fs8.push(await makePng(ctx, 'G8 RECEIPT No.' + i + ' TOTAL ' + (i * 50) + ' JPY', 'gptrun8_' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(fs8);
    await page.waitForFunction(() => AI.pending().length === 6, null, { timeout: 30000 });
    const ids8 = await page.evaluate(() => AI.pending().map(r => r.id));
    await page.evaluate(() => AI.setCfg({ gptVia: 'share', gptChunk: 2, gptShareText: true }));
    await page.evaluate(ids => AI.startRun(ids), ids8);
    await waitReady();
    const imp = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#gpt-paste-run'); };
    const readIs = n => page.waitForFunction(n => document.querySelector('#gpt-prog [data-k=read] b').textContent === String(n), n);
    // 1回目は普通に共有できる
    const b1 = await curBatch(page);
    await page.click('#gpt-share');
    await page.waitForFunction(id => AI.runState(AI.getRun()).cur.sent && AI.runState(AI.getRun()).cur.id === id, b1.id);
    await imp(answerFor(b1)); await readIs(2);
    // 2回目: 共有が「キャンセル」で返る（iPhone で送れていても起こる）→ 一番上は「送れていた」。写真の方式は目立たせない
    await page.waitForSelector('#gpt-run #gpt-share');
    const b2 = await curBatch(page);
    assert.notStrictEqual(b2.id, b1.id);
    await page.evaluate(() => { window.__shareMode = 'abort'; });
    await page.click('#gpt-share');
    await page.waitForSelector('#gpt-trouble');
    assert.ok(/primary/.test(await page.getAttribute('#gpt-trouble-sent', 'class')), '「送れていた」が一番目立つボタンでない');
    assert.ok(!/primary/.test(await page.getAttribute('#gpt-trouble-photos', 'class')), '写真に保存する方式が「おすすめ」のまま');
    assert.ok(await page.locator('#gpt-trouble-okn').count(), '共有できた枚数の案内がない');
    // もう一度共有する → まだ失敗 → 画面は残る → 成功
    await page.click('#gpt-trouble-retry');
    await page.waitForSelector('#gpt-trouble-msg:not([hidden])');
    await page.evaluate(() => { window.__shareMode = ''; });
    const n0 = await page.evaluate(() => window.__shared.length);
    await page.click('#gpt-trouble-retry');
    await page.waitForFunction(n => window.__shared.length === n + 1, n0);
    await page.waitForSelector('#gpt-trouble', { state: 'detached' });
    assert.strictEqual(await page.evaluate(() => AI.cfg().gptVia), 'share', '方式が切り替わった');
    assert.ok(await page.evaluate(id => AI.runState(AI.getRun()).cur.id === id && !!AI.runState(AI.getRun()).cur.sent, b2.id), 'もう一度共有した回が共有済みにならない');
    await imp(answerFor(b2)); await readIs(4);
    // 3回目: キャンセルが返ったが実際は送れていた →「送れていた」で回答待ちに
    await page.waitForSelector('#gpt-run #gpt-share');
    const b3 = await curBatch(page);
    await page.evaluate(() => { window.__shareMode = 'abort'; });
    await page.click('#gpt-share'); await page.waitForSelector('#gpt-trouble');
    await page.evaluate(() => { window.__shareMode = ''; });
    await page.click('#gpt-trouble-sent');
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=waiting] b').textContent === '2');
    assert.strictEqual(await page.evaluate(() => AI.cfg().gptVia), 'share');
    assert.deepStrictEqual((await curBatch(page)).id, b3.id, '「送れていた」で番号が変わった');
    // 返ってきた回答をそのまま取り込める → これで全6枚が読み取り済み
    await imp(answerFor(b3)); await readIs(6);
    // 写真に保存する方式で残りを保存した状態（今回の実機の状態）から、共有に戻せることを、登録済みと別の領収書で確かめる
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    await page.evaluate(() => Sheet.closeAll());
    const r6 = await page.evaluate(ids => ({ n: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length) }), ids8);
    assert.strictEqual(r6.n, tx0 + 6); assert.deepStrictEqual(r6.linked, Array(6).fill(1), '重複または漏れ: ' + JSON.stringify(r6.linked));

    const fs9 = [];
    for (let i = 1; i <= 6; i++) fs9.push(await makePng(ctx, 'G8b RECEIPT No.' + i + ' TOTAL ' + (i * 70) + ' JPY', 'gptrun9_' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch2] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch2.setFiles(fs9);
    await page.waitForFunction(() => AI.pending().length === 6, null, { timeout: 30000 });
    const ids9 = await page.evaluate(() => AI.pending().map(r => r.id));
    await page.evaluate(() => AI.setCfg({ gptVia: 'photos', gptChunk: 2 }));
    await page.evaluate(ids => AI.startRun(ids), ids9);
    await page.waitForSelector('#gpt-save', { timeout: 20000 });
    await page.click('#gpt-save'); await page.waitForSelector('#gpt-open');
    const open = await page.evaluate(() => AI.runState(AI.getRun()).open);
    assert.deepStrictEqual(open.map(b => b.items.length), [2, 2, 2]);
    // 1回目は写真から添付して取り込む
    await imp(answerFor(open[0])); await readIs(2);
    assert.deepStrictEqual(await prog(page), { total: 6, queued: 0, waiting: 4, read: 2, registered: 0, remaining: 6 });
    // 共有で送る方式に戻す（実機ではこれまで共有できていたので目立つボタン）
    await page.waitForSelector('#gpt-back-share');
    assert.ok(/primary/.test(await page.getAttribute('#gpt-back-share', 'class')), '共有に戻すボタンが目立たない');
    await page.click('#gpt-back-share');
    await page.waitForSelector('#gpt-run #gpt-share', { timeout: 20000 });
    assert.strictEqual(await page.evaluate(() => AI.cfg().gptVia), 'share');
    assert.strictEqual((await curBatch(page)).id, open[1].id, '保存済みの番号が変わった');
    assert.ok(/^ChatGPTに送る（2枚）/.test((await page.textContent('#gpt-share')).trim()), 'ボタン: ' + await page.textContent('#gpt-share'));
    assert.deepStrictEqual(await prog(page), { total: 6, queued: 4, waiting: 0, read: 2, registered: 0, remaining: 6 });
    const n1 = await page.evaluate(() => window.__shared.length);
    await page.click('#gpt-share');
    await page.waitForFunction(n => window.__shared.length === n + 1, n1);
    assert.deepStrictEqual(await page.evaluate(() => { const x = window.__shared[window.__shared.length - 1]; return [x.n, x.text]; }), [2, true], '画像と指示文を一緒に共有していない');
    await page.waitForFunction(id => { const b = JSON.parse(localStorage.getItem('kh_ai_batches')).find(x => x.id === id); return b && b.via === 'share'; }, open[1].id);
    await imp(answerFor(open[1])); await readIs(4);
    // 写真に保存済みの回の回答（写真から添付して送った分）もそのまま取り込める。二重の取り込みは拒否
    await imp(answerFor(open[2])); await readIs(6);
    const again = await page.evaluate(a => AI.importChatgpt(a), answerFor(open[2]));
    assert.ok(!again.ok && /取り込み済み/.test(again.error), '二重取り込みを拒否しない');
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ({ n: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length), imgs: ids.map(id => !!Store.st.rc.get(id) && !Store.st.rc.get(id).del) }), ids9);
    assert.strictEqual(r.n, tx0 + 12);
    assert.deepStrictEqual(r.linked, Array(6).fill(1), '重複または漏れ: ' + JSON.stringify(r.linked));
    assert.deepStrictEqual(r.imgs, Array(6).fill(true), '領収書の画像が消えた');
    // 写真に保存した記録は「共有できた枚数」に数えない
    assert.strictEqual(await page.evaluate(() => AI.shareDiag([{ result: 'ok', n: 18, bytes: 9e6, mode: 'save' }, { result: 'ok', n: 4, bytes: 2e6, text: true }]).maxN), 4);
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('G11. 次の回の先読み・ChatGPT から戻ったときと起動し直したときの自動再開・番号の無い回答', async () => {
    await page.evaluate(() => Sheet.closeAll());
    const tx0 = await page.evaluate(() => Store.txs().length);
    const fs = [];
    for (let i = 1; i <= 6; i++) fs.push(await makePng(ctx, 'G11 RECEIPT No.' + i + ' TOTAL ' + (i * 30) + ' JPY', 'gptrun11_' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(fs);
    await page.waitForFunction(() => AI.pending().length === 6, null, { timeout: 30000 });
    const ids = await page.evaluate(() => AI.pending().map(r => r.id));
    await page.evaluate(() => AI.setCfg({ gptVia: 'share', gptChunk: 2, gptShareText: true }));
    await page.evaluate(ids => AI.startRun(ids), ids);
    await waitReady();
    const imp = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#gpt-paste-run'); };
    const readIs = n => page.waitForFunction(n => document.querySelector('#gpt-prog [data-k=read] b').textContent === String(n), n);
    const b1 = await curBatch(page);
    // 画像の写しの作成が止まるまで待てるようにする（先読みの完了を固定の時間で待つと、GitHub の遅い環境では足りないことがあった）
    await page.evaluate(() => { const w = window.__blob = { run: 0, done: 0, at: performance.now() }; const f = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (cb, ...a) { w.run++; return f.call(this, b => { w.run--; w.done++; w.at = performance.now(); cb(b); }, ...a); }; });
    await page.click('#gpt-share');
    // 送った直後に次の回（2枚）を作って画像を用意する。次の回は回答待ちに数えない
    await page.waitForFunction(() => AI.runState(AI.getRun()).open.length === 2, null, { timeout: 20000 });
    await page.waitForFunction(() => { const w = window.__blob; return !w.run && w.done >= 2 && performance.now() - w.at > 1500; }, null, { timeout: 60000 }); // 回答を取り込む前に、次の回の2枚ができている
    assert.deepStrictEqual(await prog(page), { total: 6, queued: 4, waiting: 2, read: 0, registered: 0, remaining: 6 });
    assert.strictEqual(await page.evaluate(() => AI.waitingBatches().length), 1, '先に用意した回が回答待ちに数えられた');
    // ChatGPT から戻る（アプリは開いたまま）: 画面が開いていれば何もしない
    await imp(answerFor(b1)); await readIs(2);
    assert.strictEqual(await page.locator('#gpt-run #gpt-preparing').count(), 0, '取り込んだ後に画像の準備を待たされた');
    assert.ok(/^ChatGPTに送る（2枚）/.test((await page.textContent('#gpt-share')).trim()), '次の回をすぐ送れない');
    const b2 = await curBatch(page);
    assert.deepStrictEqual(b2.items.map(x => x.rcId), ids.slice(2, 4));
    await page.click('#gpt-share');
    await page.waitForFunction(() => AI.runState(AI.getRun()).open.length === 2, null, { timeout: 20000 });
    // 画面を閉じてホームへ → ChatGPT から戻ると（画面の表示が戻ると）一括読み取りの画面が自動で開く
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#home'); await page.waitForTimeout(300);
    assert.strictEqual(await page.locator('#gpt-run').count(), 0);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForSelector('#gpt-run', { timeout: 5000 });
    // 先に用意した回があっても、バッチ番号の無い回答は今の回（送った回）に取り込む
    const noId = JSON.parse(answerFor(b2)); delete noId.batch;
    await imp(JSON.stringify(noId)); await readIs(4);
    // 3回目を送った後に iPhone がアプリを閉じていた（起動し直し）→ 起動すると画面が自動で開く
    const b3 = await curBatch(page);
    assert.deepStrictEqual(b3.items.map(x => x.rcId), ids.slice(4, 6));
    await page.click('#gpt-share');
    await page.waitForFunction(id => { const b = JSON.parse(localStorage.getItem('kh_ai_batches')).find(x => x.id === id); return b && b.sent; }, b3.id);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await page.waitForSelector('#gpt-run', { timeout: 10000 });
    await waitReady();
    // 一度開いたら印は消える（閉じた後に勝手に開き直さない）
    await page.evaluate(() => Sheet.closeAll());
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(800);
    assert.strictEqual(await page.locator('#gpt-run').count(), 0, '閉じた後に勝手に開いた');
    await page.click('#ai-run-continue'); await waitReady();
    await imp(answerFor(b3)); await readIs(6);
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ({ n: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length), ret: localStorage.getItem('kh_ai_gpt_return') }), ids);
    assert.strictEqual(r.n, tx0 + 6);
    assert.deepStrictEqual(r.linked, Array(6).fill(1), '重複または漏れ: ' + JSON.stringify(r.linked));
    assert.strictEqual(r.ret, null, '終了後も再開の印が残っている');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('G12. 共有で送るのが基本：初期設定・一度だけの移行・送り方と枚数の記憶・写真の方式は直接共有できないときだけ', async () => {
    await page.evaluate(() => Sheet.closeAll());
    // 写真の方式（4枚）に切り替わっていた端末を再現 → 起動すると共有に戻り、4枚を引き継ぐ
    await page.evaluate(() => { const c = AI.cfg(); delete c.gptViaV; delete c.gptChunk; c.gptVia = 'photos'; c.gptChunkPhotos = 4; localStorage.setItem('kh_ai_cfg', JSON.stringify(c)); });
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    let c = await page.evaluate(() => AI.cfg());
    assert.deepStrictEqual([c.gptVia, c.gptChunk, c.gptViaV], ['share', 4, 2], '移行: ' + JSON.stringify([c.gptVia, c.gptChunk, c.gptViaV]));
    // 本人が写真の方式を選んだら、それは記憶する（移行は一度だけ）
    await page.evaluate(() => AI.setCfg({ gptVia: 'photos' }));
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    assert.strictEqual(await page.evaluate(() => AI.cfg().gptVia), 'photos', '本人の選択が上書きされた');
    await page.evaluate(() => AI.setCfg({ gptVia: 'share' }));
    // 何も設定していない端末の初期値は共有・3枚
    assert.deepStrictEqual(await page.evaluate(() => { const keep = localStorage.getItem('kh_ai_cfg'); localStorage.setItem('kh_ai_cfg', JSON.stringify({ mode: 'chatgpt', consentChatgpt: '2026-12-16' })); const r = AI.cfg(); localStorage.setItem('kh_ai_cfg', keep); return [r.gptVia === 'photos' ? 'photos' : 'share', r.gptChunk || 3]; }), ['share', 3]);
    // 枚数を画面で選ぶ → 開き直しても・取り込み後も同じ送り方・枚数で進む
    const fs = [];
    for (let i = 1; i <= 6; i++) fs.push(await makePng(ctx, 'G12 RECEIPT No.' + i + ' TOTAL ' + (i * 40) + ' JPY', 'gptrun12_' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(fs);
    await page.waitForFunction(() => AI.pending().length === 6, null, { timeout: 30000 });
    const ids = await page.evaluate(() => AI.pending().map(r => r.id));
    await page.evaluate(ids => AI.startRun(ids), ids);
    await waitReady();
    await page.click('#gpt-chunk [data-v="3"]');
    await page.waitForFunction(() => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.items.length === 3; }, null, { timeout: 20000 });
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    c = await page.evaluate(() => AI.cfg());
    assert.deepStrictEqual([c.gptVia, c.gptChunk], ['share', 3], '開き直すと送り方・枚数が変わった');
    await page.click('#ai-run-continue'); await waitReady();
    const imp = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#gpt-paste-run'); };
    const b1 = await curBatch(page);
    // 共有が「キャンセル」→ 写真の方式は最初は出さない。もう一度共有しても完了しないときだけ出る
    await page.evaluate(() => { window.__shareMode = 'abort'; });
    await page.click('#gpt-share'); await page.waitForSelector('#gpt-trouble');
    assert.ok(await page.locator('#gpt-trouble-photos-box').isHidden(), '写真の方式が最初から出ている');
    await page.click('#gpt-trouble-retry');
    await page.waitForSelector('#gpt-trouble-photos-box', { state: 'visible' });
    await page.evaluate(() => { window.__shareMode = ''; });
    await page.click('#gpt-trouble-retry'); await page.waitForSelector('#gpt-trouble', { state: 'detached' });
    await imp(answerFor(b1));
    await page.waitForFunction(id => { const r = AI.getRun(); const c = r && AI.runState(r).cur; return c && c.id !== id; }, b1.id);
    await page.waitForSelector('#gpt-run #gpt-share');
    c = await page.evaluate(() => AI.cfg());
    assert.deepStrictEqual([c.gptVia, c.gptChunk], ['share', 3], '取り込み後に送り方・枚数が変わった');
    assert.strictEqual((await curBatch(page)).items.length, 3);
    assert.strictEqual(await page.locator('#gpt-save').count(), 0, '写真に保存する画面になった');
    const b2 = await curBatch(page);
    await page.click('#gpt-share');
    await page.waitForFunction(id => { const b = JSON.parse(localStorage.getItem('kh_ai_batches')).find(x => x.id === id); return b && b.sent && b.via === 'share'; }, b2.id);
    await imp(answerFor(b2));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '6');
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review');
    await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length), ids);
    assert.deepStrictEqual(r, Array(6).fill(1), '重複または漏れ: ' + JSON.stringify(r));
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('G13. 写真の方式の途中で更新 → 共有に戻って同じ番号で続けられる（登録済みは二重にならない・画像は残る）', async () => {
    await page.evaluate(() => Sheet.closeAll());
    const tx0 = await page.evaluate(() => Store.txs().length);
    const fs = [];
    for (let i = 1; i <= 8; i++) fs.push(await makePng(ctx, 'G13 RECEIPT No.' + i + ' TOTAL ' + (i * 60) + ' JPY', 'gptrun13_' + i + '.png'));
    await page.goto(BASE + '#receipts'); await page.waitForSelector('#rc-file');
    const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#rc-file')]);
    await ch.setFiles(fs);
    await page.waitForFunction(() => AI.pending().length === 8, null, { timeout: 30000 });
    const ids = await page.evaluate(() => AI.pending().map(r => r.id));
    await page.evaluate(() => AI.setCfg({ gptVia: 'photos', gptChunk: 4 }));
    await page.evaluate(ids => AI.startRun(ids), ids);
    await page.waitForSelector('#gpt-save', { timeout: 20000 });
    await page.click('#gpt-save'); await page.waitForSelector('#gpt-open');
    const open = await page.evaluate(() => AI.runState(AI.getRun()).open);
    assert.deepStrictEqual(open.map(b => b.items.length), [4, 4]);
    const imp = async text => { await page.evaluate(t => navigator.clipboard.writeText(t), text); await page.click('#gpt-paste-run'); };
    await imp(answerFor(open[0]));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '4');
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review'); await page.click('#ai-register');
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=registered] b') && document.querySelector('#gpt-prog [data-k=registered] b').textContent === '4', null, { timeout: 15000 });
    // v2.14.1 の端末の設定（写真の方式・送り方ごとの枚数）に戻してから「更新」（読み込み直し）
    await page.evaluate(() => { const c = AI.cfg(); delete c.gptViaV; delete c.gptChunk; c.gptVia = 'photos'; c.gptChunkPhotos = 4; localStorage.setItem('kh_ai_cfg', JSON.stringify(c)); Sheet.closeAll(); });
    await page.evaluate(() => Store.flush()); // 登録の書き込みが端末に保存されてから読み込み直す（待たないと、保存の途中で読み込み直して結果が毎回変わる）
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    assert.deepStrictEqual(await page.evaluate(() => [AI.cfg().gptVia, AI.cfg().gptChunk]), ['share', 4]);
    await page.click('#ai-run-continue'); await waitReady();
    assert.strictEqual((await curBatch(page)).id, open[1].id, '保存済みの番号が変わった');
    assert.ok(/^ChatGPTに送る（4枚）/.test((await page.textContent('#gpt-share')).trim()), 'ボタン: ' + await page.textContent('#gpt-share'));
    assert.deepStrictEqual(await prog(page), { total: 8, queued: 4, waiting: 0, read: 0, registered: 4, remaining: 4 });
    await page.click('#gpt-share');
    await page.waitForFunction(id => { const b = JSON.parse(localStorage.getItem('kh_ai_batches')).find(x => x.id === id); return b && b.via === 'share'; }, open[1].id);
    // 登録済みの回の回答をもう一度取り込もうとしても拒否
    const again = await page.evaluate(a => AI.importChatgpt(a), answerFor(open[0]));
    assert.ok(!again.ok, '登録済みの回の回答が取り込まれた');
    await imp(answerFor(open[1]));
    await page.waitForFunction(() => document.querySelector('#gpt-prog [data-k=read] b').textContent === '4');
    await page.click('#gpt-review'); await page.waitForSelector('#ai-review'); await page.click('#ai-register');
    await page.waitForSelector('#gpt-run-done', { timeout: 15000 });
    const r = await page.evaluate(ids => ({ n: Store.txs().length, linked: ids.map(id => Store.txs().filter(t => t.receiptIds.includes(id)).length), imgs: ids.every(id => Store.st.rc.get(id) && !Store.st.rc.get(id).del) }), ids);
    assert.strictEqual(r.n, tx0 + 8);
    assert.deepStrictEqual(r.linked, Array(8).fill(1), '重複または漏れ: ' + JSON.stringify(r.linked));
    assert.ok(r.imgs, '画像が消えた');
    await page.evaluate(() => Sheet.closeAll());
  });

  // WebKit は、画像の読み込み（Img.load の createImageBitmap）が失敗すると、アプリ側で受け止めて次の方法に切り替えた後でも
  // 「Cannot load blob:… due to access control checks」を画面エラーとして別に報告することがある（CI の WebKit で G12 の先読みの途中に発生。
  // 13項目の結果はすべて合格）。この1種類だけは警告として表示し、それ以外の画面エラーは今までどおり失敗にする（2026-12-17）
  const engineNoise = e => WEBKIT && /Cannot load blob:.* due to access control checks/.test(e) && /store\.js:\d+/.test(e);
  for (const e of errors.filter(engineNoise)) console.log('（警告・WebKit）' + e);
  assert.deepStrictEqual(errors.filter(e => !engineNoise(e)), [], '画面エラー: ' + errors.join(' / '));
  await ctx.close(); serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（ChatGPT 一括読み取り・' + (WEBKIT ? 'WebKit' : 'Chromium') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
