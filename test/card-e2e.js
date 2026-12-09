/* E2E: カード確定請求額の一括修正 / カード明細（Shift_JIS CSV）の取り込み・照合・重複防止・取り消し /
   遠征別の精算書（Excel＋領収書ZIP・テンプレート）/ 確定申告用Excel・仕訳CSV。
   データはすべて合成（実在のカード明細・領収書は使わない）。
   実行: node test/card-e2e.js（test/real-server.js を子プロセスで起動する）
   ポート: CARD_E2E_PORT（既定は E2E_PORT+3、未指定なら 8769）。スクリーンショット: CARD_SHOT_DIR（既定 test/out-card） */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const XLSX = require('xlsx');
const JSZip = require('../vendor/jszip.min.js');
const OUT = path.join(__dirname, 'out-card');
const SHOTS = process.env.CARD_SHOT_DIR || OUT;
const PORT = +process.env.CARD_E2E_PORT || ((+process.env.E2E_PORT || 8766) + 3), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const results = [];
let serverProc, dlSeq = 0;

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

/* Node には Shift_JIS のエンコーダーが無いので、デコーダーから逆引き表を作って合成データを Shift_JIS にする */
function sjisEncoder() {
  const dec = new TextDecoder('shift_jis'), map = new Map();
  for (let b = 0xa1; b <= 0xdf; b++) map.set(dec.decode(Buffer.from([b])), [b]);
  for (const lead of [...Array(0x1f).keys()].map(i => 0x81 + i).concat([...Array(0x10).keys()].map(i => 0xe0 + i))) {
    for (let tr = 0x40; tr <= 0xfc; tr++) { if (tr === 0x7f) continue; const ch = dec.decode(Buffer.from([lead, tr])); if (ch.length === 1 && ch !== '�' && !map.has(ch)) map.set(ch, [lead, tr]); }
  }
  return s => { const out = []; for (const ch of s) { const c = ch.codePointAt(0); if (c < 0x80) out.push(c); else { const b = map.get(ch); if (!b) throw new Error('Shift_JIS にできない文字: ' + ch); out.push(...b); } } return Buffer.from(out); };
}

async function collectDownloads(page, n, action) {
  const got = [];
  const on = d => got.push(d);
  page.on('download', on);
  try {
    await action();
    const t0 = Date.now();
    while (got.length < n) { if (Date.now() - t0 > 20000) throw new Error('ダウンロードが ' + n + '件そろわない（' + got.length + '件）'); await page.waitForTimeout(100); }
    const files = [];
    // Chromium（自動テスト）では blob URL のダウンロード名が取れない場合があるため、アプリが付けた名前（Store.download の引数）を記録して使う
    const names = await page.evaluate(n => window.__dlNames.splice(0).slice(-n), n);
    for (let i = 0; i < got.length; i++) { const p = path.join(OUT, (++dlSeq) + '_' + (names[i] || got[i].suggestedFilename())); await got[i].saveAs(p); files.push(p); }
    return files;
  } finally { page.off('download', on); }
}
const shot = async (page, o) => { await page.evaluate(() => { const t = document.getElementById('toasts'); if (t) t.innerHTML = ''; document.querySelectorAll('.sheet-body').forEach(b => { b.scrollTop = 0; }); }); await page.screenshot(o); };
const okDlg = async page => { await page.waitForSelector('#dlg-ok', { timeout: 5000 }); await page.click('#dlg-ok'); await page.waitForTimeout(250); };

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
const readCsv = p => { let s = fs.readFileSync(p, 'utf8').replace(/^﻿/, ''); const wb = XLSX.read(s, { type: 'string', raw: true }); return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { raw: true, defval: '' }); };

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(SHOTS, { recursive: true });
  await startServer();
  const ctx = await chromium.launchPersistentContext(path.join(OUT, 'profile'), { viewport: { width: 1280, height: 800 }, executablePath: '/opt/pw-browsers/chromium', acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });

  // ---- 合成データ ----
  await page.evaluate(async () => {
    window.__dlNames = [];
    const orig = Store.download; Store.download = (name, data) => { window.__dlNames.push(name); return orig(name, data); };
    const png = await new Promise(res => { const c = document.createElement('canvas'); c.width = 40; c.height = 40; const x = c.getContext('2d'); x.fillStyle = '#888'; x.fillRect(0, 0, 40, 40); c.toBlob(res, 'image/jpeg'); });
    const pdf = new Blob(['%PDF-1.4\n% synthetic test receipt\n'], { type: 'application/pdf' });
    for (const [id, blob, tx] of [['rcU1', png, 'u1'], ['rcA2', pdf, 'a2'], ['rcA3', png, 'a3']]) { const ref = await Store.saveImage(id, blob); Store.put('rc', Object.assign({ id, status: 'done', name: id, size: blob.size, txId: tx }, ref)); }
    Store.saveSettings({ methods: ['クレジットカード', 'テストカード', '現金', '電子決済', '銀行振込', 'その他'] });
    Store.put('misc', { id: 'T1', _t: 'trip', name: 'テスト国際大会', kind: '大会', country: 'フランス', city: 'パリ', start: '2026-11-04', end: '2026-11-09', cur: 'EUR' });
    const E = (o) => Store.put('tx', Object.assign({ kind: 'exp', tax: 'target', taxRatio: 100, receiptIds: [], selfJpy: null, memo: '' }, o));
    E({ id: 'u1', date: '2026-11-05', payee: 'Hotel Paris Opera', cat: '宿泊費', cur: 'EUR', amount: 150, rate: 160, jpy: 24000, method: 'クレジットカード', burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T1', receiptIds: ['rcU1'] });
    E({ id: 'u2', date: '2026-11-10', payee: 'Uber', cat: '交通費', cur: 'USD', amount: 20, rate: 150, jpy: 3000, method: 'クレジットカード', burden: 'self' });
    E({ id: 'u3', date: '2026-11-11', payee: 'Cafe Test', cat: '食費', cur: 'USD', amount: 12.5, rate: 150, jpy: 1875, method: 'テストカード', burden: 'self' });
    E({ id: 'u4', date: '2026-10-20', payee: 'Test Store Long Name For Wrapping Check', cat: '消耗品費', cur: 'EUR', amount: 33.2, rate: 0, jpy: 0, rateMissing: true, method: 'クレジットカード', burden: 'self' });
    E({ id: 'j1', date: '2026-11-03', payee: 'スターバックス', cat: '食費', cur: 'JPY', amount: 480, rate: 1, jpy: 480, method: 'クレジットカード', burden: 'self', tax: 'review' });
    E({ id: 'a2', date: '2026-11-06', payee: 'タクシー', cat: '交通費', cur: 'JPY', amount: 3000, rate: 1, jpy: 3000, method: '現金', burden: 'adv_company', settle: { status: 'unfiled' }, tripId: 'T1', receiptIds: ['rcA2'] });
    E({ id: 'a3', date: '2026-11-07', payee: '会場食堂', cat: '食費', cur: 'JPY', amount: 5000, rate: 1, jpy: 5000, method: '現金', burden: 'adv_company', settle: { status: 'filed', batchId: 'B0' }, tripId: 'T1', receiptIds: ['rcA3'] });
    Store.put('misc', { id: 'B0', _t: 'batch', title: '先月分の申請', target: 'adv_company', txIds: ['a3'], status: 'filed', filedDate: '2026-11-20' });
    Store.put('tx', { id: 'i1', kind: 'inc', date: '2026-11-15', payee: '受講者', cat: '個人レッスン', cur: 'JPY', amount: 40000, rate: 1, jpy: 40000, incCls: 'misc', incType: 'cash', payStatus: 'paid', tax: 'target', receiptIds: [] });
    App.period = '2026-11'; App.mode = 'month';
    await Promise.all(['u1', 'u2', 'u3', 'u4', 'j1', 'a2', 'a3', 'i1', 'B0', 'T1', 'rcU1', 'rcA2', 'rcA3'].map(id => Store.written(id)));
  });

  await step('C1. カード確定請求額: 外貨のカード払いを月・カード別に一覧し、Enterで次の入力欄へ移り、まとめて保存でレート・円換算が確定額に置き換わる', async () => {
    await page.goto(BASE + '#card');
    await page.waitForSelector('#cb-u3');
    const ids = await page.$$eval('.card-table input.card-in', els => els.map(e => e.id));
    assert.deepStrictEqual(ids.sort(), ['cb-u1', 'cb-u2', 'cb-u3', 'cb-u4'], '対象（外貨・カード払い・請求額未入力）が違う: ' + ids);
    const heads = await page.$$eval('.card-group-h', els => els.map(e => e.textContent));
    assert.ok(heads.some(x => /2026年11月 · テストカード/.test(x)) && heads.some(x => /2026年10月 · クレジットカード/.test(x)), '月・カード別になっていない: ' + heads);
    await shot(page, { path: path.join(SHOTS, 'card-mac-1280.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    await shot(page, { path: path.join(SHOTS, 'card-iphone-390.png'), fullPage: true });
    const h = await page.$eval('#cb-u3', e => e.getBoundingClientRect().height);
    assert.ok(h >= 48, 'iPhone幅で入力欄が小さい: ' + h);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, 'iPhone幅で横スクロールが発生: ' + overflow);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.fill('#cb-u4', '5,500');
    await page.press('#cb-u4', 'Enter');
    const next = await page.evaluate(() => document.activeElement && document.activeElement.id);
    assert.ok(/^cb-/.test(next) && next !== 'cb-u4', 'Enterで次の入力欄へ移らない: ' + next);
    await page.fill('#cb-u3', '1901');
    await page.click('#card-save-all');
    await page.waitForTimeout(400);
    const [u3, u4] = await page.evaluate(() => ['u3', 'u4'].map(id => Store.st.tx.get(id)));
    assert.deepStrictEqual([u3.billed, u3.jpy, u3.rate, u3.amount, u3.cur, u3.fxSource.src], [1901, 1901, 152.08, 12.5, 'USD', 'カード確定請求額']);
    assert.deepStrictEqual([u4.billed, u4.jpy, u4.rate, 'rateMissing' in u4], [5500, 5500, 165.6627, false]);
    const left = await page.$$eval('.card-table input.card-in', els => els.map(e => e.id).sort());
    assert.deepStrictEqual(left, ['cb-u1', 'cb-u2']);
  });

  const sjis = sjisEncoder();
  const csv = ['会員名,テスト太郎様,,,,,', 'カード名称,テストカード（合成データ）,,,,,', '利用日,利用店名・商品名,利用者,支払方法,利用金額,現地通貨額,通貨略称',
    '2026/11/03,スターバックス 新宿店,本人,1回払い,480,,', '2026/11/07,HOTEL PARIS OPERA,本人,1回払い,"24,512",150.00,EUR',
    '2026/11/12,UBER TRIP,本人,1回払い,"3,150",,', '2026/11/15,テスト書店,本人,1回払い,"2,200",,', ',合計,,,"30,342",,'].join('\r\n') + '\r\n';
  const csvPath = path.join(OUT, 'card_statement_sjis.csv');
  fs.writeFileSync(csvPath, sjis(csv));
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(csvPath)), 'テスト用CSVが Shift_JIS になっていない');
  const importCsv = async () => {
    await page.goto(BASE + '#card');
    await page.waitForSelector('#ci-pick');
    await page.click('#ci-method .pick-btn:has-text("テストカード")');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#ci-pick')]);
    await chooser.setFiles(csvPath);
    await page.waitForSelector('#ci-sum');
    return page.evaluate(() => ['matched', 'cands', 'none', 'done'].map(k => CardUI.imp.results.filter(r => r.status === k).length));
  };

  await step('C2. カード明細（Shift_JIS のCSV）を取り込み、一致・候補あり・該当なしに分けて反映できる（円の取引の金額は変えない）', async () => {
    const before = await page.evaluate(() => Store.txs().length);
    const st = await importCsv();
    assert.deepStrictEqual(st, [2, 1, 1, 0], '一致/候補あり/該当なし/取り込み済み の件数が違う: ' + st);
    const map = await page.evaluate(() => ({ date: $('#ci-map-date').value, payee: $('#ci-map-payee').value, amount: $('#ci-map-amount').value, foreign: $('#ci-map-foreign').value, cur: $('#ci-map-cur').value }));
    assert.deepStrictEqual(map, { date: '0', payee: '1', amount: '4', foreign: '5', cur: '6' }, '列の自動推定が違う');
    await page.click('#cm-tab [data-v="sure"]');
    assert.ok(await page.isVisible('.cm-line .cm-store:has-text("スターバックス 新宿店")'), 'Shift_JIS の店名が文字化けしている');
    await shot(page, { path: path.join(SHOTS, 'card-import-mac-1280.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(200);
    await shot(page, { path: path.join(SHOTS, 'card-import-iphone-390.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.strictEqual(await page.evaluate(() => CardUI.imp.results[2].best), 'u2', 'UBER の最有力が u2 でない');
    await applyAll(page, true);
    const r = await page.evaluate(() => { const g = id => Store.st.tx.get(id); return { u1: g('u1'), u2: g('u2'), j1: g('j1'), n: Store.txs().length, created: Store.txs().filter(t => t.src === 'card-import') }; });
    assert.deepStrictEqual([r.u1.billed, r.u1.jpy, r.u1.amount, r.u1.rate], [24512, 24512, 150, 163.4133], '外貨の取引に確定請求額が反映されていない');
    assert.deepStrictEqual([r.u2.billed, r.u2.jpy], [3150, 3150]);
    assert.deepStrictEqual([r.j1.amount, r.j1.jpy, r.j1.billed, !!r.j1.cardMatched], [480, 480, undefined, true], '円の取引は照合済みの印だけ');
    assert.strictEqual(r.n, before + 1); assert.strictEqual(r.created.length, 1);
    assert.deepStrictEqual([r.created[0].payee, r.created[0].amount, r.created[0].method, r.created[0].tax], ['テスト書店', 2200, 'テストカード', 'review']);
  });

  await step('C3. 同じCSVをもう一度取り込んでも重複登録されない（取り込み済みとして表示）・取り込みを取り消すと元に戻る', async () => {
    const before = await page.evaluate(() => Store.txs().length);
    const st = await importCsv();
    assert.deepStrictEqual(st, [0, 0, 0, 4], '再取り込みで取り込み済みにならない: ' + st);
    assert.strictEqual(await page.$('.cm-line'), null, '取り込み済みの行が照合の一覧に出ている');
    assert.strictEqual(await page.evaluate(() => Store.txs().length), before, '再取り込みで取引が増えた');
    await page.click('button:has-text("やめる")');
    // まとめて確定は操作ごとに取り込みの記録が残る（確定候補・要確認・新規登録）。すべて取り消す
    while (await page.$('[data-imp]')) { await page.click('[data-imp] >> nth=0'); await okDlg(page); }
    const r = await page.evaluate(() => ({ u1: Store.st.tx.get('u1'), j1: Store.st.tx.get('j1'), created: Store.txs().filter(t => t.src === 'card-import').length, fps: Object.keys(Store.st.settings.cardFps || {}).length }));
    assert.deepStrictEqual([r.u1.billed, r.u1.jpy, r.u1.rate, r.u1.cardMatched], [undefined, 24000, 160, undefined], '取り消しで外貨の取引が元に戻らない');
    assert.strictEqual(r.j1.cardMatched, undefined); assert.strictEqual(r.created, 0); assert.strictEqual(r.fps, 0);
    // もう一度取り込める（以降の精算書のテストのため反映しておく）
    const st2 = await importCsv();
    assert.deepStrictEqual(st2, [2, 1, 1, 0]);
    await applyAll(page, false);
    assert.strictEqual(await page.evaluate(() => Store.st.tx.get('u1').billed), 24512);
  });

  await step('C4. 精算書テンプレートを設定で複製・列名変更・並べ替え・列削除でき、保存される', async () => {
    await page.goto(BASE + '#config');
    await page.waitForSelector('#tpl-section');
    await page.click('#tpl-section > summary');
    await page.click('#tpl-dup');
    await page.waitForTimeout(300);
    await page.fill('#tpl-name', '提出先A');
    await page.fill('#tpl-recipient', 'テスト株式会社 総務部');
    await page.fill('#tpl-cols [data-key="no"] input', '番号');
    await page.click('#tpl-cols [data-key="memo"] button[aria-label="列を削除"]');
    await page.click('#tpl-cols [data-key="claim"] button[aria-label="上へ"]');
    await page.selectOption('#tpl-date', 'YYYY/MM/DD');
    await page.click('#tpl-save');
    await page.waitForTimeout(300);
    const t = await page.evaluate(() => Store.st.settings.settleTemplates.find(x => x.name === '提出先A'));
    assert.ok(t, 'テンプレートが保存されていない');
    const keys = t.columns.map(c => c.key);
    assert.ok(!keys.includes('memo')); assert.strictEqual(t.columns[0].label, '番号'); assert.ok(keys.indexOf('claim') < keys.indexOf('billed'), '並べ替えが保存されていない');
    assert.strictEqual(t.recipient, 'テスト株式会社 総務部'); assert.strictEqual(t.dateFormat, 'YYYY/MM/DD');
    assert.strictEqual((await page.evaluate(() => Store.st.settings.settleTemplates.length)), 3);
  });

  await step('C5. 遠征の精算書: Excel（サマリー・明細・領収書一覧）と領収書ZIPのファイル名が一致し、他の申請中の取引は除外、申請済みにできる', async () => {
    await page.goto(BASE + '#trips');
    await page.click('.card[data-id="T1"]');
    await page.click('#trip-settle-report');
    await page.waitForSelector('#se-run');
    await page.click('#se-tpl .pick-btn:has-text("提出先A")');
    await page.check('#se-mark');
    const pv = await page.$$eval('#se-preview .stat-v', els => els.map(e => e.textContent));
    assert.deepStrictEqual(pv, ['2件', '¥27,512', '1件'], 'プレビューの件数・合計が違う: ' + pv);
    await page.click('#se-preview summary');
    assert.ok(await page.isVisible('text=申請「先月分の申請」に含まれています'), '二重申請の除外理由が表示されない');
    await shot(page, { path: path.join(SHOTS, 'settle-export-mac-1280.png') });
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(200);
    await shot(page, { path: path.join(SHOTS, 'settle-export-iphone-390.png') });
    await page.setViewportSize({ width: 1280, height: 800 });
    const files = await collectDownloads(page, 2, () => page.click('#se-run'));
    const xlsxPath = files.find(f => f.endsWith('.xlsx')), zipPath = files.find(f => f.endsWith('.zip'));
    assert.ok(xlsxPath && zipPath, 'Excel と ZIP の両方が出力されていない: ' + files.map(f => path.basename(f)));
    assert.ok(/提出先A/.test(path.basename(xlsxPath)));
    const wb = XLSX.readFile(xlsxPath);
    assert.deepStrictEqual(wb.SheetNames, ['サマリー', '精算明細', '領収書一覧']);
    const det = XLSX.utils.sheet_to_json(wb.Sheets['精算明細']), sumRows = XLSX.utils.sheet_to_json(wb.Sheets['サマリー']), list = XLSX.utils.sheet_to_json(wb.Sheets['領収書一覧']);
    assert.strictEqual(Object.keys(det[0])[0], '番号', 'テンプレートの列名が反映されていない');
    assert.ok(!('メモ' in det[0]), '削除した列が出力されている');
    assert.deepStrictEqual(det.map(r => r['支払先']), ['Hotel Paris Opera', 'タクシー']);
    assert.deepStrictEqual(det.map(r => r['精算対象額(円)']), [24512, 3000]);
    assert.strictEqual(det[0]['利用日'], '2026/11/05');
    assert.ok(sumRows.some(r => r['項目'] === '合計金額(円)' && r['内容'] === 27512)); assert.ok(sumRows.some(r => r['項目'] === '提出先' && r['内容'] === 'テスト株式会社 総務部'));
    const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const inZip = Object.keys(zip.files).sort();
    const inXlsx = det.flatMap(r => String(r['領収書ファイル名'] || '').split(' / ').filter(Boolean)).sort();
    assert.deepStrictEqual(inZip, inXlsx, 'ZIP内のファイル名とExcelの領収書ファイル名が一致しない');
    assert.deepStrictEqual(list.map(r => r['領収書ファイル名']).sort(), inZip);
    assert.ok(inZip.some(n => n.endsWith('.pdf')) && inZip.some(n => n.endsWith('.jpg')));
    const st = await page.evaluate(() => ['u1', 'a2'].map(id => Store.st.tx.get(id).settle.status));
    assert.deepStrictEqual(st, ['filed', 'filed'], '「申請済みにする」が反映されていない');
    // もう一度開くと、申請済みの取引は対象外（二重申請の防止）
    const pv2 = await page.$$eval('#se-preview .stat-v', els => els.map(e => e.textContent));
    assert.deepStrictEqual(pv2[0], '0件');
    // 申請別の精算書では、その申請の取引が対象になる
    await page.click('#se-scope button:has-text("申請別")');
    await page.waitForTimeout(200);
    const pv3 = await page.$$eval('#se-preview .stat-v', els => els.map(e => e.textContent));
    assert.ok(['1件', '2件'].includes(pv3[0]), '申請別の対象件数: ' + pv3);
  });

  await step('C6. テンプレートを変えると精算書の列が変わる（会社提出用（シンプル）: 外貨列なし・カテゴリー別）', async () => {
    await page.keyboard.press('Escape');
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#settle');
    await page.click('#settle-report');
    await page.waitForSelector('#se-run');
    await page.click('#se-scope button:has-text("申請別")');
    await page.click('#se-tpl .pick-btn:has-text("会社提出用（シンプル）")');
    const opts = await page.$$eval('#se-target option', els => els.map(e => e.textContent));
    const pick = opts.find(x => !/先月分/.test(x));
    await page.selectOption('#se-target', { label: pick });
    const files = await collectDownloads(page, 2, () => page.click('#se-run'));
    const wb = XLSX.readFile(files.find(f => f.endsWith('.xlsx')));
    const det = XLSX.utils.sheet_to_json(wb.Sheets['経費明細']);
    assert.deepStrictEqual(Object.keys(det[0]), ['No.', '利用日', '支払先', 'カテゴリー', '精算対象額(円)', '領収書ファイル名']);
    assert.deepStrictEqual(det.map(r => r['カテゴリー']), ['交通費', '宿泊費'], 'カテゴリー別に並んでいない');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step('C7. 確定申告用Excelに区分別集計・カテゴリー別・明細・未確認一覧・仕訳があり、領収書ファイル名がZIPと一致、仕訳CSVの合計が画面の合計と一致', async () => {
    await page.evaluate(() => { App.period = '2026-11'; });
    await page.goto(BASE + '#tax');
    await page.waitForSelector('#tax-xlsx');
    const [x] = await collectDownloads(page, 1, () => page.click('#tax-xlsx'));
    const wb = XLSX.readFile(x);
    for (const s of ['サマリー', '収入区分別集計', '経費カテゴリー別', '明細', '未確認一覧', '仕訳（会計ソフト用）', '領収書一覧']) assert.ok(wb.SheetNames.includes(s), 'シートが無い: ' + s + ' / ' + wb.SheetNames);
    const sum = XLSX.utils.sheet_to_json(wb.Sheets['サマリー']);
    assert.ok(sum.some(r => /最終判断はご本人・税理士/.test(r['項目'])), '税務判断を断定しない注記が無い');
    const unconf = XLSX.utils.sheet_to_json(wb.Sheets['未確認一覧']);
    assert.ok(unconf.some(r => r['ID'] === 'j1' && /要確認/.test(r['確認事項'])), '未確認一覧に要確認の取引が無い');
    const cat = XLSX.utils.sheet_to_json(wb.Sheets['経費カテゴリー別']);
    assert.ok(cat.some(r => r['カテゴリー'] === '宿泊費' && r['勘定科目（参考）'] === '旅費交通費'));
    const detail = XLSX.utils.sheet_to_json(wb.Sheets['明細']);
    assert.ok(detail.some(r => r['ID'] === 'j1' && r['要確認'] === '要確認'));
    const rcList = XLSX.utils.sheet_to_json(wb.Sheets['領収書一覧']).map(r => r['ファイル名']).sort();
    const [z] = await collectDownloads(page, 1, () => page.click('button:has-text("年の領収書画像（ZIP）")'));
    const zip = await JSZip.loadAsync(fs.readFileSync(z));
    assert.deepStrictEqual(Object.keys(zip.files).sort(), rcList, '確定申告用Excelのファイル名と領収書ZIPの中身が一致しない');
    const [j] = await collectDownloads(page, 1, () => page.click('#tax-journal'));
    const rows = readCsv(j);
    assert.deepStrictEqual(Object.keys(rows[0]), ['日付', '借方勘定科目', '借方金額', '貸方勘定科目', '貸方金額', '摘要', '取引先', '税区分']);
    const screen = await page.$$eval('.stats .stat-v', els => els.slice(0, 2).map(e => +e.textContent.replace(/[^\d-]/g, '')));
    const expSum = rows.filter(r => r['貸方勘定科目'] === '事業主借').reduce((s, r) => s + +r['借方金額'], 0);
    const incSum = rows.filter(r => r['借方勘定科目'] === '事業主貸').reduce((s, r) => s + +r['貸方金額'], 0);
    assert.deepStrictEqual([incSum, expSum], screen, '仕訳CSVの合計が確定申告画面の合計と一致しない');
    assert.ok(screen[1] > 0 && screen[0] === 40000, '画面の合計: ' + screen);
  });

  await step('C8. 画面エラーが発生していない', async () => {
    assert.deepStrictEqual(errors, []);
  });

  await ctx.close();
  serverProc.kill();
  console.log('\n=== 結果 ===');
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log(pass + '/' + results.length + ' PASS');
  if (fail.length) { console.log('FAILED:'); fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
