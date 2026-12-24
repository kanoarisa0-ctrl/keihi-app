/* MY FENCING の大会から遠征を作る画面と、書き出し後に変わった費用の知らせの E2E（2026-12-24、K-44）。実ブラウザで、アプリのコードは模擬なし。データはすべて架空。
   F1. 違うファイルは断り、何も変えない
   F2. これからの大会だけを作る・重なる遠征は選ぶまで登録しない・既存の内容・取引は変わらない・外部への通信なし・再起動後も残る
   F3. もう一度読んでも増えない。結び付けると費用が大会の ID で書き出される
   F4. 書き出した後に費用が変わると「やること」に出て、書き出すと消える。期間の外の費用も知らせる
   F5. 大会の変更は、選んだときだけ反映。結び付きを外せる
   F6. 遠征のデータを持つ暗号化バックアップで結び付きが引き継がれる
   実行: node test/fencing-e2e.js（ポート FENCING_E2E_PORT、既定 8917。FENCING_BROWSER=webkit で Safari と同じエンジン） */
const pw = require('playwright');
const WEBKIT = process.env.FENCING_BROWSER === 'webkit';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.FENCING_E2E_PORT || 8917, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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

async function main() {
  const browser = await (WEBKIT ? pw.webkit : pw.chromium).launch(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' });
  const errors = [], outside = [];
  const openApp = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true, timezoneId: 'Asia/Tokyo' });
    await ctx.addInitScript(() => window.addEventListener('unhandledrejection', e => console.error('UNHANDLED: ' + ((e.reason && e.reason.message) || e.reason)))); // 受け止めていないエラーは必ず失敗にする
    const page = await ctx.newPage();
    // 新しい版の確認の通信が中断されたときの WebKit だけの報告（アプリは catch 済み。paste-e2e.js の swNoise と同じ）
    page.on('pageerror', e => { if (WEBKIT && /service-worker\.js due to access control checks\.?$/.test(e.message)) return console.log('（警告・WebKit）' + e.message); errors.push('PAGEERROR: ' + e.message); });
    page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
    ctx.on('request', r => { if (/^https?:/.test(r.url()) && !r.url().startsWith('http://localhost:' + PORT)) outside.push(r.url()); });
    await page.clock.setFixedTime(new Date('2026-12-22T10:00:00+09:00'));
    await page.goto(BASE + '#trips', { waitUntil: 'networkidle' });
    await page.waitForSelector('#trip-fencing', { timeout: 30000 });
    return { ctx, page };
  };
  let { ctx, page } = await openApp(), clock = Date.parse('2026-12-22T10:00:00+09:00');
  const ev = (id, title, s, e, o) => Object.assign({ id, kind: 'competition', title, starts_on: s, ends_on: e, place: 'テスト市, テスト国', scope: 'international', entry: 'individual' }, o || {});
  const file = events => ({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: '2026-12-22T09:00:00+09:00', events });
  const choose = async (content) => {
    await page.evaluate(() => { Sheet.closeAll(); location.hash = '#trips'; }); await page.waitForSelector('#trip-fencing');
    const [c] = await Promise.all([page.waitForEvent('filechooser'), page.click('#trip-fencing')]);
    await c.setFiles({ name: 'my-fencing.json', mimeType: 'application/json', buffer: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)) });
  };
  const load = async j => { await choose(j); await page.waitForSelector('#fi-body'); };
  const go = async () => { await page.click('#fi-go'); await page.waitForFunction(() => !document.querySelector('#fi-body')); await page.evaluate(() => Store.flush()); };
  const pick = (id, v) => page.click(`.fi-row[data-id="${id}"] [data-v="${v}"]`);
  const trips = () => page.evaluate(() => Store.all('trip').map(t => [t.id, t.name, t.start, t.end, t.fencingId || '']).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  const tick = () => page.clock.setFixedTime(new Date(clock += 60000));
  const patch = async (id, o) => { await tick(); await page.evaluate(async ({ id, o }) => { Store.put('tx', Object.assign({ id, kind: 'exp', date: '2026-12-20', cat: '宿泊費', cur: 'JPY', rate: 1, payee: 'テスト', receiptIds: [] }, Store.st.tx.get(id), o)); await Store.written(id); }, { id, o }); };
  const exportNow = async setup => {
    await tick(); await page.evaluate(() => { Sheet.closeAll(); location.hash = '#export'; }); await page.click('#ex-studio'); await page.waitForSelector('#st-count'); if (setup) await setup();
    const [d] = await Promise.all([page.waitForEvent('download'), page.click('#st-go')]); await page.waitForSelector('#st-done');
    return JSON.parse(fs.readFileSync(await d.path(), 'utf8'));
  };
  const todo = async () => { await page.evaluate(() => { Sheet.closeAll(); location.hash = '#home'; }); await page.waitForSelector('#home-todo'); await page.waitForTimeout(200); return page.evaluate(() => { const e = document.querySelector('#todo-studio'); return e ? +e.dataset.count : 0; }); };
  const E = [ev('f1', 'テスト国際大会', '2027-01-10', '2027-01-12'), ev('f1#team', 'テスト国際大会', '2027-01-13', '2027-01-13', { entry: 'team' }), ev('f2', 'テスト選手権', '2027-02-05', '2027-02-06'), ev('f3', 'テスト過去大会', '2026-05-05', '2026-05-06')];

  await page.evaluate(async () => {
    Store.put('misc', { id: 'tr_old', _t: 'trip', name: 'テスト冬の遠征', kind: '大会', country: '', city: '', cur: 'EUR', start: '2027-02-02', end: '2027-02-09', memo: '自分のメモ' });
    Store.put('tx', { id: 't1', kind: 'exp', tripId: 'tr_old', date: '2026-12-01', cat: '航空券', cur: 'JPY', amount: 90000, jpy: 90000, rate: 1, payee: 'テスト航空', receiptIds: [] }); await Store.flush();
  });

  await step('F1. 違うファイルは断り、何も変えない', async () => {
    const before = await trips();
    for (const [c, re] of [['これは JSON ではない', /読めませんでした/], [Object.assign(file([]), { source: 'my_finance' }), /MY FINANCE の費用/], [{ a: 1 }, /ではありません/]]) {
      await choose(c); await page.waitForFunction(s => [...document.querySelectorAll('.toast')].some(t => new RegExp(s).test(t.textContent)), re.source);
      assert.strictEqual(await page.locator('#fi-body').count(), 0);
    }
    assert.deepStrictEqual(await trips(), before);
  });

  await step('F2. これからの大会だけを作る・重なる遠征は選ぶまで登録しない・既存の内容と取引は変わらない・再起動後も残る', async () => {
    const snap = () => page.evaluate(() => JSON.stringify([Store.txs(), Store.st.misc.get('tr_old')])), before = await snap();
    await load(file(E));
    assert.strictEqual(await page.getAttribute('.fi-row[data-id=f2]', 'data-status'), 'similar'); assert.strictEqual(await page.locator('.fi-row[data-id=f2] .on').count(), 0);
    assert.strictEqual(await page.isVisible('.fi-row[data-id=f3]'), false); assert.ok(/作る1件/.test(await page.textContent('#fi-go')));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#fi-body').scrollWidth <= document.querySelector('#fi-body').clientWidth), '横にはみ出した');
    await page.waitForTimeout(400); await page.screenshot({ path: path.join(OUT, 'fencing' + (WEBKIT ? '-wk' : '') + '-1.png') });
    await go(); assert.strictEqual(await snap(), before);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#trip-fencing');
    assert.deepStrictEqual(await trips(), [['pf_f1', 'テスト国際大会', '2027-01-10', '2027-01-13', 'f1'], ['tr_old', 'テスト冬の遠征', '2027-02-02', '2027-02-09', '']]);
    assert.deepStrictEqual(outside.filter(u => !/frankfurter/.test(u)), []);
  });

  await step('F3. もう一度読んでも増えない。結び付けると、費用が大会の ID で書き出される', async () => {
    await load(file(E)); assert.ok(/登録済み 1件/.test(await page.textContent('#fi-count'))); await pick('f2', 'link:tr_old'); await go();
    assert.deepStrictEqual((await trips()).map(t => [t[0], t[1], t[2], t[4]]), [['pf_f1', 'テスト国際大会', '2027-01-10', 'f1'], ['tr_old', 'テスト冬の遠征', '2027-02-02', 'f2']]);
    assert.deepStrictEqual(await page.evaluate(() => { const t = Store.st.misc.get('tr_old'); return [t.memo, t.cur, t.city, t.country]; }), ['自分のメモ', 'EUR', 'テスト市', 'テスト国'], '空いている開催地だけ補う');
    assert.strictEqual(await todo(), 0, '一度も書き出していないのに知らせた');
    const j = await exportNow(async () => { await page.click('#st-type [data-v=all]'); await page.waitForSelector('#st-n-linked'); });
    assert.deepStrictEqual(j.events, []); assert.deepStrictEqual(j.costs.map(c => [c.id, c.event_id, c.amount_yen]), [['t1', 'f2', 90000]]);
  });

  await step('F4. 書き出した後に費用が変わると「やること」に出て、書き出すと消える。期間の外の費用も知らせる', async () => {
    assert.strictEqual(await todo(), 0);
    await patch('t1', { amount: 80000, jpy: 80000 }); await patch('t2', { tripId: 'pf_f1', amount: 5000, jpy: 5000 }); await patch('t3', { tripId: '', amount: 1, jpy: 1 });
    assert.strictEqual(await todo(), 2);
    await page.evaluate(() => { const m = document.querySelector('#todo-more'); if (m && m.offsetParent && m.getAttribute('aria-expanded') !== 'true') m.click(); });
    await page.click('#todo-studio .home-todo-main'); await page.waitForSelector('#st-n-outside'); // 初期値の「今年」には、来年の大会の新しい費用が入らない
    assert.ok(/1件あります: テスト国際大会/.test(await page.textContent('#st-n-outside'))); await page.click('#st-type [data-v=all]'); await page.waitForFunction(() => !document.querySelector('#st-n-outside'));
    const j = await exportNow(() => page.click('#st-type [data-v=all]')); assert.deepStrictEqual(j.costs.map(c => [c.id, c.event_id, c.amount_yen]).sort(), [['t1', 'f2', 80000], ['t2', 'f1', 5000]]);
    assert.strictEqual(await todo(), 0);
  });

  await step('F5. 大会の変更は、選んだときだけ反映。結び付きを外せる', async () => {
    const E2 = E.map(e => (e.id.startsWith('f1') ? Object.assign({}, e, { title: 'テスト国際大会（改称）' }) : e));
    await load(file(E2)); assert.strictEqual(await page.getAttribute('.fi-row[data-id=f1]', 'data-status'), 'changed'); await page.evaluate(() => Sheet.closeAll());
    assert.strictEqual((await trips())[0][1], 'テスト国際大会'); await load(file(E2)); await pick('f1', 'apply'); await go(); assert.strictEqual((await trips())[0][1], 'テスト国際大会（改称）');
    await page.evaluate(() => openTripForm(Store.st.misc.get('pf_f1'))); await page.click('#tr-unlink'); await page.click('#tr-save'); await page.evaluate(() => Store.flush()); assert.strictEqual((await trips())[0][4], '');
    await load(file(E2)); assert.strictEqual(await page.getAttribute('.fi-row[data-id=f1]', 'data-status'), 'similar'); await pick('f1', 'link:pf_f1'); await go(); assert.strictEqual((await trips())[0][4], 'f1'); assert.strictEqual((await trips()).length, 2);
  });

  await step('F7. 行ごとの変更日時（updated_at）があるファイルと無いファイルを、どちらの順で読んでも同じ大会として扱い、個人戦と団体戦から遠征を2つ作らない', async () => {
    const c = (id, title, s, e, place, scope, o) => Object.assign({ id: 'TEST-mf-rt-' + id, kind: 'competition', title: '【架空テスト】' + title, starts_on: s, place, scope, season: '2098-99', updated_at: '2026-12-24T05:36:51.535Z' }, e ? { ends_on: e } : {}, o);
    const after = [c('01', 'ペンギン杯（個人だけ）', '2098-08-01', '2098-08-02', '架空市A, 架空国', 'international', { entry: 'individual', result: '7位', rank: 7, field_size: 64 }), c('02#team', 'カピバラ団体選手権（団体だけ）', '2098-09-10', '', '架空市B, 架空国', 'domestic', { entry: 'team', result: '3位' }),
      c('03', 'イルカオープン（個人と団体）', '2098-10-20', '2098-10-22', '架空市C, 架空国', 'international', { entry: 'individual', result: '12位', rank: 12, field_size: 80 }), c('03#team', 'イルカオープン（個人と団体）', '2098-10-20', '2098-10-22', '架空市C, 架空国', 'international', { entry: 'team', result: '5位' }),
      c('04', 'ラッコグランプリ（予定・結果なし）', '2099-01-15', '2099-01-17', '架空市D, 架空国', 'international', { entry: 'individual' })], before = after.map(({ updated_at: _, ...e }) => e);
    const mine = () => page.evaluate(() => Store.all('trip').filter(t => /^TEST-/.test(t.fencingId || '')).map(({ created: _, updated: __, _sync: ___, ...t }) => t).sort((a, b) => (a.id < b.id ? -1 : 1))), seen = [];
    for (const [first, second] of [[before, after], [after, before]]) {
      await load(file(first)); await go(); const one = await mine(); assert.deepStrictEqual(one.map(t => t.fencingId.slice(-2)), ['01', '02', '03', '04']); assert.ok(!/7位|updated_at|rank/.test(JSON.stringify(one)));
      await load(file(second)); assert.deepStrictEqual(await page.$$eval('.fi-row[data-id^=TEST-]', l => l.filter(e => e.dataset.status !== 'linked').length), 0, 'もう一方のファイルで、別の大会・変更ありとして出た'); await page.evaluate(() => Sheet.closeAll());
      assert.deepStrictEqual(await mine(), one); seen.push(one);
      await page.evaluate(async () => { for (const t of Store.all('trip').filter(t => /^TEST-/.test(t.fencingId || ''))) Store.hardDelete('misc', t.id); await Store.flush(); });
    }
    assert.deepStrictEqual(seen[0], seen[1]);
  });

  await step('F6. 暗号化バックアップで結び付きが引き継がれる', async () => {
    const before = await trips(), files = await page.evaluate(async () => {
      const out = [];
      await Backup.create('test-password-1', { onPart: async ({ blob, name }) => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); out.push({ name, b64: btoa(s) }); } });
      return out;
    });
    await ctx.close(); ({ ctx, page } = await openApp());
    await page.evaluate(async files => { const r = await Backup.restore(files.map(f => new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name)), 'test-password-1'); if (r.apply) await r.apply(); await Store.flush(); }, files);
    assert.deepStrictEqual(await trips(), before); assert.deepStrictEqual(errors, []);
  });
  await browser.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  await main();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（MY FENCING の大会から遠征を作る' + (WEBKIT ? '・WebKit' : '') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
