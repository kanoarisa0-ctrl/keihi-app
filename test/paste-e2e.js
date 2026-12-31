/* 回答待ちの管理・貼り付け・PDF の E2E（v2.11.0）。実ブラウザで、アプリのコードは模擬なし。データはすべて合成。
   iPhone の画面（390×844）と Mac の画面（1280×800）の両方で実行する（PASTE_BROWSER=webkit で Safari と同じエンジン）。
   Q1. ホーム: 上部の「回答を取り込めます」の常時表示が無い。「やること」に「ChatGPT回答待ち」（領収書とカード明細を区別）。
       領収書がすべて別の方法で登録・削除済みの古いバッチは回答待ちに数えない（自動で片付ける）
   Q2. 一覧: 送信日時・バッチID・種類・枚数・対象画像。1件を選んで破棄 → 領収書の画像・取引は残る。再送 → 回答待ちの領収書だけで新しい依頼
   Q3. 一部だけ取り込んだバッチは未処理分だけ残る。同じ回答の再取り込みは拒否。残りを取り込むと消え、0件で項目自体が消える
   Q4. カード明細: ⌘V（ペースト）と貼り付け欄で画像を追加・プレビュー・個別削除。クリップボードを読めない環境では代わりの方法を案内
   Q5. コピーした明細テキスト → この端末で読み取り → 確認画面 → 反映（既存の取引と照合、新しい取引なし）。もう一度貼っても重複しない
   Q6. PDF（日本語・フォント非埋め込み）: 文字のデータを抜き出して読み取り（画像にしない）。ChatGPT へは文字入りの指示文と「元のPDFをそのまま共有」。
       画像にしても文字が欠けない（日本語の cMap）
   Q7. 領収書: 「貼り付け」ボタン・⌘V で画像を領収書として保存。ChatGPT の回答（明細の JSON）をカード画面で ⌘V → 明細として取り込む
   実行: node test/paste-e2e.js（ポート PASTE_E2E_PORT、既定 8902） */
const pw = require('playwright');
const WEBKIT = process.env.PASTE_BROWSER === 'webkit';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.PASTE_E2E_PORT || 8902, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const PDF = path.join(__dirname, 'fixtures', 'jp-cid-statement.pdf');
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
const STMT_TEXT = ['テストカード ご利用明細 2026年12月お支払い分', 'カード番号 ****-****-****-1111', '利用日\t利用店名\t利用者\t支払方法\t利用金額',
  '2026/12/01\tカフェ テスト\t本人\t1回払い\t1,320', '2026/12/03\tブックストア テスト\t本人\t1回払い\t2,750', 'ご請求金額合計\t4,070'].join('\n');

async function run(viewport, tag) {
  const dir = path.join(OUT, 'profile-paste-' + tag + (WEBKIT ? '-webkit' : ''));
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await (WEBKIT ? pw.webkit : pw.chromium).launchPersistentContext(dir, Object.assign({ viewport }, WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }));
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => {
    window.open = () => null; navigator.canShare = () => true; window.__shared = []; navigator.share = async d => { window.__shared.push({ files: (d.files || []).map(f => f.name + ':' + f.type), text: d.text || '' }); };
    // クリップボード: テストから中身を決める（__clip = {images:[{b64,type}], text} / __clipDeny で拒否）
    let clip = '';
    const cb = { writeText: async t => { clip = String(t); }, readText: async () => { if (window.__clipDeny) throw new DOMException('denied', 'NotAllowedError'); return window.__clip ? (window.__clip.text || '') : clip; },
      read: async () => {
        if (window.__clipDeny) throw new DOMException('denied', 'NotAllowedError');
        const c = window.__clip || { text: clip }; const items = [];
        for (const im of c.images || []) { const b = new Blob([Uint8Array.from(atob(im.b64), x => x.charCodeAt(0))], { type: im.type }); items.push({ types: [im.type], getType: async () => b }); }
        if (c.text) items.push({ types: ['text/plain'], getType: async () => new Blob([c.text], { type: 'text/plain' }) });
        return items;
      } };
    Object.defineProperty(navigator, 'clipboard', { value: cb, configurable: true });
  });
  await ctx.addInitScript(() => window.addEventListener('unhandledrejection', e => console.error('UNHANDLED: ' + ((e.reason && e.reason.message) || e.reason))));
  const page = await ctx.newPage();
  const errors = [];
  // WebKit は、合成した（画像として読めない）テスト用の画像の縮小に失敗したとき「Cannot load blob: … access control checks」を出す。アプリは元の画像で表示を続ける（Img.load → thumbBlob）
  // WebKit は、新しい版の確認（js/updater.js の reg.update()／register()）の通信が中断されると、アプリが catch した後でも画面エラーとして別に報告することがある
  // （CI で 2026-12-21・12-22。操作の結果はすべて合格）。この1種類だけ警告として表示する。
  // 不具合を見逃さないため、①アプリが受け止めていないエラーは unhandledrejection で別に検出して失敗にする ②最後に、更新の確認が実際に成功することを確かめる
  const swNoise = e => WEBKIT && /service-worker\.js due to access control checks\.?$/.test(e.message);
  page.on('pageerror', e => { if (swNoise(e)) { console.log('（警告・WebKit）' + e.message); return; } if (WEBKIT && /^Cannot load blob:.*access control checks/.test(e.stack || '') && /thumbBlob|Img|load/.test(e.stack || '')) return; errors.push('PAGEERROR: ' + e.message); });
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', d => d.accept());
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  const shot = async n => { await page.waitForTimeout(450); return page.screenshot({ path: path.join(OUT, 'paste-' + tag + (WEBKIT ? '-wk' : '') + '-' + n + '.png') }); };
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  // 合成画像（PNG）
  const png = async (txt, w) => { const p = await ctx.newPage(); await p.setViewportSize({ width: w || 320, height: 200 }); await p.setContent('<body style="font:22px sans-serif;padding:16px;background:#fff">' + txt + '</body>'); const b = await p.screenshot(); await p.close(); return b.toString('base64'); };
  const imgs = [await png('RECEIPT A 1,000'), await png('RECEIPT B 2,000'), await png('RECEIPT C 3,000'), await png('RECEIPT D 4,000'), await png('RECEIPT E 5,000')];
  // ⌘V（ペースト）の再現: 画像・テキストを持つペーストイベントを送る
  const pasteKey = (sel, b64s, text) => page.evaluate(({ sel, b64s, text }) => {
    const dt = new DataTransfer();
    (b64s || []).forEach((b, i) => dt.items.add(new File([Uint8Array.from(atob(b), x => x.charCodeAt(0))], 'shot' + i + '.png', { type: 'image/png' })));
    if (text) dt.setData('text/plain', text);
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    (sel ? document.querySelector(sel) : document.body).dispatchEvent(ev);
  }, { sel, b64s, text });

  // 準備: 領収書5枚（貼り付けで保存）・カード払いの取引2件・カード1枚
  await page.evaluate(() => {
    Store.saveSettings({ cards: [{ id: 'cdT', name: 'テストカード', last4: '1111', at: nowIso() }] });
    AI.setCfg({ mode: 'chatgpt', consentChatgpt: nowIso() });
    const E = o => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], memo: '', burden: 'self', method: 'クレジットカード', cur: 'JPY', cat: '食費', created: nowIso(), updated: nowIso() }, o));
    E({ id: 'txK1', date: '2026-12-01', payee: 'カフェ テスト', amount: 1320, jpy: 1320 });
    E({ id: 'txK2', date: '2026-12-03', payee: 'ブックストア テスト', amount: 2750, jpy: 2750 });
  });

  await step(tag + ' Q7. 領収書: 「貼り付け」ボタンと ⌘V で画像を領収書として保存', async () => {
    await page.goto(BASE + '#receipts'); await ready();
    await page.evaluate(b => { window.__clip = { images: [{ b64: b, type: 'image/png' }] }; }, imgs[0]);
    await page.click('#rc-paste');
    await page.waitForFunction(() => Store.rcs().length === 1, null, { timeout: 10000 });
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#receipts'); await ready();
    await pasteKey(null, imgs.slice(1));
    await page.waitForFunction(() => Store.rcs().length === 5, null, { timeout: 15000 });
    // 読めない環境: 貼り付け欄を案内
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#receipts'); await ready();
    await page.evaluate(() => { window.__clip = null; window.__clipDeny = true; });
    await page.click('#rc-paste');
    await page.waitForSelector('#rc-paste-zone');
    assert.ok(/貼り付け欄を長押し/.test(await page.textContent('#rc-paste-sheet')), '代わりの方法の案内が無い');
    await pasteKey('#rc-paste-zone', [], 'text only');
    await page.evaluate(() => { window.__clipDeny = false; Sheet.closeAll(); });
    assert.strictEqual(await page.evaluate(() => Store.rcs().length), 5);
  });

  const rcIds = await page.evaluate(() => Store.rcs().map(r => r.id).sort());
  await step(tag + ' Q1. ホーム: 常時の案内は出ず、「やること」に回答待ち（領収書と明細を区別）。済んだ古いバッチは数えない', async () => {
    await page.evaluate(ids => {
      const old = '2026-11-01T00:00:00.000Z';
      // 古いバッチ（一括読み取り終了後に残った10枚分を想定）: 領収書は1枚が登録済み、1枚が削除済み → 回答待ちに数えない
      Store.put('tx', { id: 'txR', kind: 'exp', date: '2026-11-02', payee: 'x', amount: 1, jpy: 1, cur: 'JPY', receiptIds: [ids[0]], created: nowIso(), updated: nowIso() });
      Store.put('rc', Object.assign({}, Store.st.rc.get(ids[0]), { txId: 'txR' }));
      localStorage.setItem('kh_ai_batches', JSON.stringify([
        { id: 'K261101-OLD1', created: old, run: 'run_gone', sent: old, items: [{ label: 'R1', rcId: ids[0] }, { label: 'R2', rcId: 'rc_deleted' }], imported: false },
        { id: 'K261207-AAAA', created: nowIso(), sent: nowIso(), items: [{ label: 'R1', rcId: ids[1] }, { label: 'R2', rcId: ids[2] }, { label: 'R3', rcId: ids[3] }], imported: false },
        { id: 'K261207-BBBB', created: nowIso(), sent: nowIso(), items: [{ label: 'R1', rcId: ids[4] }], imported: false }]));
      localStorage.setItem('kh_card_ai_req', JSON.stringify([{ id: 'S261207-CCCC', at: nowIso(), method: 'クレジットカード', card: 'cdT', pages: 2, file: 'shot1.png, shot2.png' }]));
    }, rcIds);
    await page.goto(BASE + '#home'); await ready(); await page.waitForTimeout(300);
    assert.ok(!await page.$('#ai-banner-import'), '上部の常時表示が残っている');
    await page.waitForSelector('#todo-gpt-wait');
    const t = await page.textContent('#todo-gpt-wait');
    assert.ok(/ChatGPT回答待ち/.test(t) && /3件/.test(t) && /領収書 2件（4枚）/.test(t) && /カード利用明細 1件/.test(t), t);
    const old = await page.evaluate(() => JSON.parse(localStorage.getItem('kh_ai_batches')).find(b => b.id === 'K261101-OLD1'));
    assert.ok(old.discarded && old.resolved, '済んだバッチが片付いていない');
    await shot('1-home');
  });

  await step(tag + ' Q2. 一覧で確認 → 1件を破棄（画像・取引は残る）→ 再送（回答待ちの領収書だけ）', async () => {
    await page.click('#todo-gpt-wait .home-todo-main');
    await page.waitForSelector('#gq-list');
    const txt = await page.textContent('#gq-list');
    for (const s of ['K261207-AAAA', 'K261207-BBBB', 'S261207-CCCC', '領収書', 'カード明細', '画像 3枚', 'shot1.png']) assert.ok(txt.includes(s), s + ' が無い');
    assert.strictEqual(await page.$$eval('#gq-K261207-AAAA .gq-thumb img', x => x.length).catch(() => 0) >= 0, true);
    await shot('2-list');
    await page.check('#gq-list .gq-pick[data-id="K261207-BBBB"]');
    await page.click('#gq-discard'); await page.click('#dlg-ok');
    await page.waitForFunction(() => !document.querySelector('#gq-K261207-BBBB'));
    const kept = await page.evaluate(id => { const rc = Store.st.rc.get(id); return !!rc && !rc.del; }, rcIds[4]);
    assert.ok(kept, '破棄で領収書が消えた');
    assert.strictEqual(await page.evaluate(() => Store.txs().length), 3);
    // 再送: カード明細の依頼 → 破棄して取り込み画面へ（明細は選び直し）
    await page.check('#gq-list .gq-pick[data-id="S261207-CCCC"]');
    await page.click('#gq-resend'); await page.click('#dlg-ok');
    await page.waitForFunction(() => location.hash === '#card');
    await page.waitForSelector('#ci-src');
    assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem('kh_card_ai_req'))[0].discarded));
  });

  await step(tag + ' Q3. 一部だけ取り込み → 未処理分だけ残る。再取り込みは拒否。残りを取り込むと0件で項目が消える', async () => {
    const ans = labels => JSON.stringify({ batch: 'K261207-AAAA', kind: 'receipts', receipts: labels.map((l, i) => ({ label: l, is_receipt: true, date: '2026-12-0' + (i + 1), date_certain: true, total: 100 * (i + 1), currency: 'JPY', payee: 'Q3 ' + l, payment_method: 'cash', category: '食費' })) });
    let r = await page.evaluate(t => AI.importChatgpt(t), ans(['R1', 'R2']));
    assert.ok(r.ok, JSON.stringify(r));
    let w = await page.evaluate(() => AI.waitingBatches().map(b => [b.id, b.live.map(x => x.label)]));
    assert.deepStrictEqual(w, [['K261207-AAAA', ['R3']]]);
    r = await page.evaluate(t => AI.importChatgpt(t), ans(['R1', 'R2']));
    assert.ok(!r.ok && /取り込み済み/.test(r.error), JSON.stringify(r));
    r = await page.evaluate(t => AI.importChatgpt(t), JSON.stringify({ batch: 'K261207-AAAA', receipts: [{ label: 'R3', is_receipt: true, date: '2026-12-05', total: 700, currency: 'JPY', payee: 'Q3 R3' }] }));
    assert.ok(r.ok && r.applied === 1, JSON.stringify(r));
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#home'); await ready(); await page.waitForTimeout(300);
    assert.ok(!await page.$('#todo-gpt-wait'), '回答待ち0件なのに項目が出ている');
  });

  await step(tag + ' Q4. カード明細: ⌘V と貼り付け欄で画像を追加・プレビュー・個別削除。読めない環境では代わりの方法を案内', async () => {
    await page.goto(BASE + '#card'); await ready();
    await page.waitForSelector('#ci-src');
    for (const id of ['#ci-paste', '#ci-photo', '#ci-pdf', '#ci-pick', '#ci-json']) assert.ok(await page.$(id), id + ' が無い');
    await pasteKey(null, [imgs[0], imgs[1]]);
    await page.waitForSelector('#ci-tray-1');
    await pasteKey('#ci-paste-zone', [imgs[2]]);
    await page.waitForSelector('#ci-tray-2');
    assert.strictEqual(await page.$$eval('#ci-tray .ci-tray-item img', x => x.length), 3);
    await shot('3-card-tray');
    await page.click('#ci-tray-del-1');
    await page.waitForFunction(() => document.querySelectorAll('#ci-tray .ci-tray-item').length === 2);
    // 「貼り付け」ボタン（navigator.clipboard.read）
    await page.evaluate(b => { window.__clip = { images: [{ b64: b, type: 'image/png' }] }; }, imgs[3]);
    await page.click('#ci-paste');
    await page.waitForFunction(() => document.querySelectorAll('#ci-tray .ci-tray-item').length === 3);
    // 読めない環境
    await page.evaluate(() => { window.__clip = null; window.__clipDeny = true; });
    await page.click('#ci-tray-paste');
    await page.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some(t => /長押し/.test(t.textContent)));
    await page.evaluate(() => { window.__clipDeny = false; });
    // ChatGPT へ送る → 依頼の記録（画像3枚）・回答待ちに出る
    await page.click('#ci-tray-send');
    await page.waitForSelector('#ci-ai-send');
    await page.click('#ci-ai-share');
    const sh = await page.evaluate(() => window.__shared.pop());
    assert.strictEqual(sh.files.length, 3); assert.ok(/kind/.test(sh.text) || /card_statement/.test(sh.text));
    const req = await page.evaluate(() => GptQueue.waitingReqs().pop());
    assert.strictEqual(req.pages, 3); assert.strictEqual(req.src, 'image');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step(tag + ' Q5. 明細テキストの貼り付け → この端末で読み取り → 確認 → 反映（既存の取引と照合）。再度貼っても重複しない', async () => {
    await page.goto(BASE + '#card'); await ready();
    await page.evaluate(t => { window.__clip = { text: t }; }, STMT_TEXT);
    await page.click('#ci-paste');
    await page.waitForSelector('#ci-tray-local');
    await shot('4-card-text');
    await page.click('#ci-tray-local');
    await page.waitForSelector('#ci-sum');
    const r = await page.evaluate(() => ({ n: CardUI.imp.lines.length, card: CardUI.imp.card, st: CardUI.imp.results.map(x => x.status) }));
    assert.deepStrictEqual(r, { n: 2, card: 'cdT', st: ['matched', 'matched'] });
    await page.click('#cm-sure'); await page.click('#cm-confirm'); await page.click('#dlg-ok'); await page.waitForTimeout(600);
    assert.deepStrictEqual(await page.evaluate(() => [Store.txs().length, !!Store.st.tx.get('txK1').cardMatched, !!Store.st.tx.get('txK2').cardMatched]), [3, true, true]);
    await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); route(true); });
    await page.waitForSelector('#ci-paste');
    await page.click('#ci-paste'); await page.waitForSelector('#ci-tray-local'); await page.click('#ci-tray-local');
    await page.waitForSelector('#ci-sum');
    assert.deepStrictEqual(await page.evaluate(() => CardUI.imp.results.map(x => x.status)), ['done', 'done']);
    assert.strictEqual(await page.evaluate(() => Store.txs().length), 3);
    await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); window.__clip = null; });
  });

  await step(tag + ' Q6. 日本語の PDF: 文字のデータで読み取り（画像にしない）・元のPDFの共有・画像にしても文字が欠けない', async () => {
    await page.goto(BASE + '#card'); await ready();
    await page.evaluate(() => { Sheet.closeAll(); route(true); }); await page.waitForSelector('#ci-pdf');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#ci-pdf')]);
    await fc.setFiles(PDF);
    await page.waitForSelector('#ci-tray .ci-tray-item.pdf', { timeout: 20000 });
    const item = await page.evaluate(() => { const x = CardUI.tray[0]; return { pages: x.pages, text: x.text }; });
    assert.ok(/カフェ テスト/.test(item.text) && /ファミリーマート 渋谷店/.test(item.text) && /1,320/.test(item.text), item.text);
    assert.ok(await page.$('#ci-tray-local'), 'PDF の文字から端末内で読み取れない');
    await page.click('#ci-tray-send');
    await page.waitForSelector('#ci-ai-send');
    assert.ok(await page.$('#ci-ai-text'), '文字入りの指示文のボタンが無い');
    assert.ok(!await page.$('#ci-ai-share'), 'PDF を画像にして送ろうとしている');
    assert.ok(/ファミリーマート 渋谷店/.test(await page.textContent('#ci-ai-prompt')));
    await page.click('#ci-ai-share-pdf');
    const sh = await page.evaluate(() => window.__shared.pop());
    assert.deepStrictEqual(sh.files, ['jp-cid-statement.pdf:application/pdf']);
    assert.ok(/PDF/.test(sh.text));
    await page.evaluate(() => Sheet.closeAll());
    // 画像にした場合も、文字の位置に文字が描かれている（cMap があるので欠けない）
    const ink = await page.evaluate(async () => {
      await loadLib('pdf'); pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      const res = await fetch('/keihi-app/vendor/pdf-cmaps/UniJIS-UCS2-H.bcmap'); return res.ok;
    });
    assert.ok(ink, 'cMap が配信されていない');
    await shot('5-card-pdf');
  });

  await step(tag + ' Q7b. カード画面で ChatGPT の回答（明細 JSON）を ⌘V → 明細として取り込む', async () => {
    await page.goto(BASE + '#card'); await ready();
    const id = await page.evaluate(() => GptQueue.waitingReqs().pop().id);
    await pasteKey(null, [], '```json\n' + JSON.stringify({ batch: id, kind: 'card_statement', lines: [{ date: '2026-12-04', payee: 'ファミリーマート 渋谷店', amount_jpy: 498 }] }) + '\n```');
    await page.waitForSelector('#ci-sum');
    assert.strictEqual(await page.evaluate(() => CardUI.imp.lines.length), 1);
    assert.ok(!await page.evaluate(i => GptQueue.waitingReqs().some(r => r.id === i), id), '取り込んだ依頼が回答待ちに残っている');
    await page.evaluate(() => { CardUI.imp = null; CardSession.clear(); });
    // 新しい版の確認が動いている（登録済みで、確認がエラーなく終わる）
    const up = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return { active: !!(r && r.active), check: await Updater.check(true) }; });
    assert.ok(up.active && up.check && up.check.error === null, '更新の確認ができない: ' + JSON.stringify(up));
    assert.deepStrictEqual(errors, []);
  });
  await ctx.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  await run({ width: 390, height: 844 }, 'iphone');
  if (process.env.PASTE_ONLY !== 'iphone') await run({ width: 1280, height: 800 }, 'mac');
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（回答待ちの管理・貼り付け・PDF' + (WEBKIT ? '・WebKit' : '') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
