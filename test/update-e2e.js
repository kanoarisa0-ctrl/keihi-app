/* 新しい版への自動更新 E2E（v2.14.1）。Chromium と WebKit（Safari のエンジン、UP_BROWSER=webkit）
   背景: v2.14.0 の公開後も、ホーム画面のアプリが v2.13.0 のままだった（旧版は「今すぐ更新」を押すか、
   2回起動し直さないと切り替わらない。ホーム画面のアプリは再開されるだけのことが多い）。
   U1. 本番の v2.13.0（git の履歴から取り出す）で使っている端末が、最新版の公開後の更新確認だけで、
       何も押さずに最新版に切り替わる。データ（取引・localStorage）はそのまま。言語データは再ダウンロードしない
   U2. 最新版どうしの更新: 操作していないときは、更新確認のあと自動で切り替わる（「最新版に更新しました」）
   U3. 入力画面を開いて入力中は切り替えない（案内だけ）。閉じて操作が止まると自動で切り替わる。入力は下書きに残る
   U4. 長い処理（Updater.hold）の間は切り替えない。終わると切り替わる。「今すぐ更新」は押せばすぐ切り替わる
   U5. 新しい版のファイルを取得できない間は、今の版（オフラインで使える）を残したまま理由を記録して設定画面に表示し、取得できるようになると自動で切り替わる
   U6. 更新後もオフラインで起動でき、最新版のまま。他のアプリのキャッシュ・データには触れない
   実行: node test/update-e2e.js（UP_BROWSER=webkit で WebKit）。ポート: UP_E2E_PORT（既定 8805／WebKit 8806） */
const { chromium, webkit } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const { execSync } = require('child_process');
const WEBKIT = process.env.UP_BROWSER === 'webkit';
const PORT = +process.env.UP_E2E_PORT || (WEBKIT ? 8806 : 8805), BASE = `http://localhost:${PORT}/keihi-app/`;
const ROOT_NEW = path.join(__dirname, '..');
const OLD_COMMIT = 'fdf76a2'; // 本番 v2.13.0（2026-12-08 公開）
const OUT = path.join(__dirname, 'out-update');
const TAG = WEBKIT ? '[webkit]' : '[chromium]';
const results = [];
async function step(name, f) {
  if (process.env.UP_ONLY && !name.startsWith(process.env.UP_ONLY)) return;
  try { await f(); results.push(['PASS', name]); console.log('PASS', TAG, name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', TAG, name, '\n    ', String(e.message).split('\n').slice(0, 12).join('\n     ')); }
}
/* 配信するフォルダ・BUILD_ID・version.json を途中で切り替えられる静的サーバー（＝新しい版の公開を再現） */
let root = ROOT_NEW, build = 'b-new-1', failPath = null;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (!p.startsWith('/keihi-app/')) { res.writeHead(404); return res.end(); }
  p = p.slice('/keihi-app/'.length) || 'index.html';
  if (p === 'version.json') { res.writeHead(200, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' }); return res.end(JSON.stringify({ version: 'x', build })); }
  if (failPath && p === failPath) { res.writeHead(500); return res.end('fail'); }
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  // GitHub Pages と同じく短時間のキャッシュを許す（更新確認が HTTP キャッシュに邪魔されないことも確かめる）
  const headers = { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'max-age=600' };
  if (p === 'service-worker.js') { res.writeHead(200, headers); return res.end(fs.readFileSync(f, 'utf8').replace("const BUILD_ID = 'dev';", "const BUILD_ID = '" + build + "';")); }
  res.writeHead(200, headers); fs.createReadStream(f).pipe(res);
});

(async () => {
  await new Promise(r => server.listen(PORT, r));
  const NEWV = /APP_VERSION = '([\d.]+)'/.exec(fs.readFileSync(path.join(ROOT_NEW, 'js/core.js'), 'utf8'))[1];
  let oldDir = null;
  try {
    oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keihi-v213-'));
    execSync(`git archive ${OLD_COMMIT} index.html manifest.json service-worker.js js vendor icons | tar -x -C "${oldDir}"`, { cwd: ROOT_NEW, stdio: 'pipe' });
  } catch (e) { oldDir = null; console.log('（git の履歴から v2.13.0 を取り出せないため U1 を省略します）'); }

  const B = WEBKIT ? webkit : chromium;
  const prof = path.join(OUT, 'profile-' + (WEBKIT ? 'webkit' : 'chromium'));
  fs.rmSync(prof, { recursive: true, force: true });
  const ctx = await B.launchPersistentContext(prof, Object.assign({ viewport: { width: 390, height: 844 } }, WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }));
  // テストでは待ち時間を短くする（本番の既定値: 操作が止まってから20秒・30秒ごとの再判定）
  await ctx.addInitScript(() => { window.__updCfg = { tick: 700, idleMs: 1500, checkMin: 0 }; });
  const errors = [];
  let page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e))); if (process.env.UP_DEBUG) { let nav=0; page.on('framenavigated', f => { if (f === page.mainFrame()) console.log('  nav', ++nav, f.url(), new Date().toISOString().slice(11,19)); }); page.on('console', m => console.log('  console', new Date().toISOString().slice(11,19), m.text().slice(0,200))); ctx.on('serviceworker', w => { console.log('  sw', w.url(), new Date().toISOString().slice(11,19)); w.on('console', m => console.log('  swlog', new Date().toISOString().slice(11,19), m.text().slice(0,200))); }); }
  const vendorDate = () => page.evaluate(async () => {
    const r = await caches.match(new URL('vendor/jpn.traineddata.gz.b64.txt', location.href).href, { cacheName: 'keihi-vendor-v1' });
    return r ? r.headers.get('date') : null;
  });
  const until = async (fn, label, ms = 60000) => {
    const end = Date.now() + ms; let last;
    while (Date.now() < end) { try { last = await page.evaluate(fn); if (last) return last; } catch (e) { last = String(e.message).split('\n')[0]; } await page.waitForTimeout(400); }
    throw new Error('待機がタイムアウト: ' + label + ' / ' + JSON.stringify(last));
  };
  /* 新しい版に切り替わる直前、まだ読み込み直していない画面にも新しい BUILD_ID が知らされる。その画面を「切り替わった」と
     見なすと、次の操作が読み込み直しとぶつかる。公開の前に今の画面へ印を付け、印の無い（＝読み込み直した）画面になるまで待つ */
  const release = async b => { await page.evaluate(() => { window.__before = true; }); build = b; };
  const info = () => page.evaluate(async () => ({ v: APP_VERSION, sw: window.__swInfo || null, tx: Store.txs().length, keep: localStorage.getItem('e2e_keep'), caches: await caches.keys() }));
  const installed = () => until(async () => !!navigator.serviceWorker.controller && !!(await caches.match(new URL('vendor/jpn.traineddata.gz.b64.txt', location.href).href, { cacheName: 'keihi-vendor-v1' })), 'インストール', 120000);
  const T0 = Date.now(); const ts = l => process.env.UP_DEBUG && console.log('  @', ((Date.now()-T0)/1000).toFixed(1), l);
  const resume = () => page.evaluate(() => { /* ホーム画面のアプリを再開したときと同じ更新確認（旧版・新版とも登録の update を呼ぶ） */ return navigator.serviceWorker.getRegistration().then(r => r.update()).catch(e => String(e)); });
  const addData = (id, payee) => page.evaluate(([id, payee]) => Store.put('tx', { id, kind: 'exp', date: '2026-12-01', amount: 1500, cur: 'JPY', rate: 1, jpy: 1500, payee, cat: '食費', burden: 'self', tax: 'review', receiptIds: [] }), [id, payee]);

  if (oldDir) await step('U1. 本番 v2.13.0 の端末が、最新版の公開後の更新確認だけで何も押さずに最新版へ切り替わる（データ・言語データはそのまま）', async () => {
    root = oldDir; build = 'b-old';
    await page.goto(BASE); await page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
    await installed();
    assert.strictEqual(await page.evaluate(() => APP_VERSION), '2.13.0');
    await addData('e2e-old', 'v2.13.0で登録した店');
    await page.evaluate(() => localStorage.setItem('e2e_keep', 'yes'));
    await page.evaluate(() => caches.open('other-app-cache').then(c => c.put(new URL('dummy', location.href).href, new Response('x'))));
    await page.waitForTimeout(600);
    const d1 = await vendorDate(); await page.waitForTimeout(1100);
    root = ROOT_NEW; build = 'b-new-1';
    const nav = page.waitForEvent('framenavigated', { predicate: f => f === page.mainFrame(), timeout: 90000 });
    ts('resume'); await resume(); ts('resumed');
    // 旧版の画面は何もしない（押さない）。新しい Service Worker が切り替えて画面を読み込み直す
    await nav; await page.waitForLoadState('load'); await page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
    await until(() => typeof APP_VERSION !== 'undefined' && APP_VERSION !== '2.13.0' && typeof Store !== 'undefined' && Store.txs().length > 0, '最新版への自動切り替え', 90000);
    const i = await info();
    assert.strictEqual(i.v, NEWV);
    assert.ok(await page.evaluate(() => Store.txs().some(t => t.payee === 'v2.13.0で登録した店')), 'v2.13.0 のデータが見つからない');
    assert.strictEqual(i.keep, 'yes', 'localStorage が消えた');
    assert.ok(i.caches.includes('other-app-cache'), '他アプリのキャッシュを消した');
    assert.ok(!i.caches.some(k => k.startsWith('keihi-app-2.13.0')), '旧版のキャッシュが残っている: ' + i.caches);
    assert.strictEqual(await vendorDate(), d1, '言語データを再ダウンロードした');
  });

  await step('U2. 最新版どうし: 操作していないときは、更新確認のあと自動で切り替わり「最新版に更新しました」を表示（データはそのまま）', async () => {
    if (!oldDir) { root = ROOT_NEW; build = 'b-new-1'; await page.goto(BASE); await page.waitForSelector('#app:not([hidden])'); await installed(); await addData('e2e-old', 'v2.13.0で登録した店'); await page.evaluate(() => localStorage.setItem('e2e_keep', 'yes')); }
    await until(() => window.__swInfo && window.__swInfo.build === 'b-new-1', '版の情報');
    const n = (await info()).tx;
    await release('b-new-2');
    await page.evaluate(() => Updater.check(true));
    await until(() => !window.__before && window.__swInfo && window.__swInfo.build === 'b-new-2' && typeof Store !== 'undefined' && Store.txs().length > 0, '自動で切り替わる');
    await page.waitForSelector('.toast', { timeout: 5000 });
    assert.ok(/最新版（v[\d.]+）に更新しました/.test(await page.textContent('#toasts, .toasts, body')), '更新の知らせが無い');
    const i = await info();
    assert.strictEqual(i.tx, n); assert.strictEqual(i.keep, 'yes');
  });

  await step('U3. 入力画面で入力中は切り替えない（案内だけ）。閉じて操作が止まると自動で切り替わり、入力は下書きに残る', async () => {
    await page.evaluate(() => { location.hash = '#home'; });
    await page.click('#tab-add'); await page.waitForSelector('.sheet');
    const first = page.locator('.sheet button').filter({ hasText: /支出/ }).first();
    if (await first.count()) await first.click();
    await page.waitForSelector('.sheet input', { timeout: 10000 });
    const inp = page.locator('.sheet input[inputmode="decimal"], .sheet input[type="number"], .sheet input').first();
    await inp.click(); await page.keyboard.type('777');
    await release('b-new-3');
    await page.evaluate(() => Updater.check(true));
    await until(() => Updater.waiting, '新しい版の準備');
    await page.waitForTimeout(2500);
    assert.strictEqual(await page.evaluate(() => window.__swInfo.build), 'b-new-2', '入力中に切り替わった');
    assert.ok(await page.isVisible('#update-banner'), '更新の案内が無い');
    assert.ok(await page.isVisible('.sheet'), '入力画面が消えた');
    // 入力画面を閉じる（下書きの確認が出たら「閉じる」）
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); Sheet.closeAll(); document.querySelectorAll('#sheets > *').forEach(x => x.remove()); });
    await until(() => !window.__before && window.__swInfo && window.__swInfo.build === 'b-new-3' && typeof Store !== 'undefined', '閉じた後の自動切り替え', 30000);
    assert.ok(await page.evaluate(() => !!localStorage.getItem('kh_draft_tx')), '入力が下書きに残っていない');
  });

  await step('U4. 長い処理の間は切り替えない。終わると切り替わる。「今すぐ更新」は押せばすぐ切り替わる', async () => {
    await page.evaluate(() => { window.__rel = Updater.hold(); });
    await release('b-new-4');
    await page.evaluate(() => Updater.check(true));
    await until(() => Updater.waiting, '新しい版の準備');
    await page.waitForTimeout(2000);
    assert.strictEqual(await page.evaluate(() => window.__swInfo.build), 'b-new-3', '処理中に切り替わった');
    await page.evaluate(() => window.__rel());
    await until(() => !window.__before && window.__swInfo && window.__swInfo.build === 'b-new-4' && typeof Store !== 'undefined', '処理の後の自動切り替え', 30000);
    // 「今すぐ更新」: 入力欄にカーソルがあっても押せば切り替わる
    await page.evaluate(() => { window.__rel = Updater.hold(); });
    await release('b-new-5');
    await page.evaluate(() => Updater.check(true));
    await page.waitForSelector('#update-banner #update-now', { timeout: 60000 });
    await page.click('#update-now');
    const dlg = await page.waitForSelector('#dlg-ok', { timeout: 3000 }).catch(() => null);
    if (dlg) await page.click('#dlg-ok');
    await until(() => !window.__before && window.__swInfo && window.__swInfo.build === 'b-new-5' && typeof Store !== 'undefined', '「今すぐ更新」', 30000);
  });

  await step('U5. 新しい版のファイルを取得できない間は今の版（オフラインで使える）を残したまま理由を記録し、取得できるようになると自動で切り替わる', async () => {
    await until(() => window.__swInfo && window.__swInfo.build === 'b-new-5', '版の情報');
    const n = (await info()).tx;
    build = 'b-new-6'; failPath = 'js/finance.js'; // インストールに必要なファイルが取れない
    await page.evaluate(() => localStorage.removeItem('kh_upd_stuck'));
    for (let k = 0; k < 2; k++) await page.evaluate(() => Updater.check(true));
    const si = await page.evaluate(() => Updater.stuckInfo());
    assert.ok(si && si.n >= 2 && si.build === 'b-new-6', '準備できない状態が記録されない: ' + JSON.stringify(si));
    assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller), '今の版の Service Worker を外した');
    assert.strictEqual(await page.evaluate(() => window.__swInfo.build), 'b-new-5');
    // 設定画面に理由が出る
    await page.evaluate(() => { location.hash = '#config'; });
    await page.waitForSelector('#upd-stuck', { timeout: 10000 });
    // 今の版はオフラインでも起動できる
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'load' }); await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    assert.strictEqual((await info()).tx, n);
    await ctx.setOffline(false);
    await page.evaluate(() => { location.hash = '#home'; });
    // ファイルを取得できるようになったら、次の確認で自動で切り替わり、記録は消える
    await release('b-new-6'); failPath = null;
    await until(() => !!window.__swInfo, '版の情報');
    await page.evaluate(() => Updater.check(true));
    await until(() => !window.__before && window.__swInfo && window.__swInfo.build === 'b-new-6' && typeof Store !== 'undefined' && Store.txs().length > 0, '取得できた後の自動切り替え', 60000);
    await page.evaluate(() => Updater.check(true));
    assert.strictEqual(await page.evaluate(() => Updater.stuckInfo()), null, '記録が消えない');
    const i = await info();
    assert.strictEqual(i.tx, n, 'データ件数が変わった'); assert.strictEqual(i.keep, 'yes');
  });

  await step('U6. 更新後もオフラインで起動でき最新版のまま。他アプリのキャッシュに触れない', async () => {
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    assert.strictEqual(await page.evaluate(() => APP_VERSION), NEWV);
    await ctx.setOffline(false);
    if (oldDir) assert.ok((await page.evaluate(() => caches.keys())).includes('other-app-cache'));
    assert.deepStrictEqual(errors.filter(e => !/Failed to fetch|Load failed|NetworkError|network connection/i.test(e)), []);
  });

  await ctx.close(); server.close();
  if (oldDir) fs.rmSync(oldDir, { recursive: true, force: true });
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（自動更新 ' + TAG + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
