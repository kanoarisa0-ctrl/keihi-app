/* PRIVATE STUDIO 用の費用の書き出しの E2E（2026-12-22、K-41）。実ブラウザで、アプリのコードは模擬なし。データはすべて合成（大会名・金額は架空）。
   S1. 画面: 初期値は暦年・大会や遠征の費用だけ。件数と総費用を確認して書き出す。ファイルの形式・総費用の一致・書き出さない情報・外部への通信なし
   S2. 書き出しは取引・遠征・領収書を変更しない。控えは再起動後も残り、同じ内容の再書き出しでは増えない
   S3. 全額返金・一部返金（年をまたぐ）・完全削除・ごみ箱・紐付けの解除と変更・遠征の削除 → 同じ ID で 0円または新しい金額・新しい遠征
   S4. ごみ箱からの復元で元の金額に戻る。期間から外れただけの費用は 0円にしない
   S5. シーズン（8月始まり）・期間の指定・すべての支出（結び付いていない費用は同じ ID で #free、大会との付け替え）。日付が逆なら書き出せない
   S6. 控えを保存できないときはファイルを作らない
   S7. 控えは暗号化バックアップで別の端末に引き継がれ、復元後に削除した費用も 0円で書き出せる
   書き出したファイルは test/out-real/studio-*.json に残す（PRIVATE STUDIO の取り込みとの通し確認用）。
   実行: node test/studio-e2e.js（ポート STUDIO_E2E_PORT、既定 8914。STUDIO_BROWSER=webkit で Safari と同じエンジン） */
const pw = require('playwright');
const WEBKIT = process.env.STUDIO_BROWSER === 'webkit';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.STUDIO_E2E_PORT || 8914, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
    await page.goto(BASE + '#export', { waitUntil: 'networkidle' });
    await page.waitForSelector('#ex-studio', { timeout: 30000 });
    return { ctx, page };
  };
  let { ctx, page } = await openApp(), nFile = 0, lastAt = '', clock = Date.parse('2026-12-22T10:00:00+09:00');
  // 保存の直後は画面が1回描き直される（scheduleRefresh）。押してから離すまでの間に描き直されるとタップが消えるため、ボタンが約0.6秒変わらなくなるのを待つ（TODO.md「描き直し中のタップ」。yearend-e2e.js の Y2 と同じ）
  const settled = () => page.evaluate(() => new Promise(res => { let el = null, n = 0; const t = setInterval(() => { const now = document.querySelector('#ex-studio'); if (now !== el) { el = now; n = 0; } else if (el && ++n >= 12) { clearInterval(t); res(); } }, 50); }));
  const openSheet = async () => { await page.evaluate(() => { Sheet.closeAll(); location.hash = '#export'; }); await settled(); await page.click('#ex-studio'); await page.waitForSelector('#st-count'); };
  /* 画面から書き出して、保存されたファイルを読む */
  const exportNow = async (setup, name) => {
    await page.clock.setFixedTime(new Date(clock += 60000)); // 書き出すたびに時刻が進む
    await openSheet(); if (setup) await setup();
    const shown = async () => (await page.textContent('#st-sum b')).replace(/[^\d-]/g, ''), before = await shown();
    const [d] = await Promise.all([page.waitForEvent('download'), page.click('#st-go')]);
    assert.ok(/^private-studio-finance-\d{8}-\d{6}\.json$/.test(d.suggestedFilename()), d.suggestedFilename());
    const f = path.join(OUT, 'studio-' + (WEBKIT ? 'wk-' : '') + (++nFile) + '-' + name + '.json'); await d.saveAs(f);
    await page.waitForSelector('#st-done');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(/T.*(Z|[+-]\d\d:\d\d)$/.test(j.exported_at) && j.exported_at > lastAt, '書き出し日時が前のファイルより新しくない'); lastAt = j.exported_at;
    // 画面の合計＝ファイルの全行の合計（取り込み先の確認画面の「合計」と見比べる数字）
    const sum = String(j.costs.reduce((a, c) => a + c.amount_yen, 0)); assert.strictEqual(before, sum); assert.strictEqual(await shown(), sum);
    return j;
  };
  const shot = async n => { await page.waitForTimeout(400); await page.screenshot({ path: path.join(OUT, 'studio' + (WEBKIT ? '-wk' : '') + '-' + n + '.png') }); };
  const cost = (j, id) => j.costs.find(c => c.id === id);
  const total = (j, ev) => j.costs.filter(c => c.event_id === ev).reduce((a, c) => a + c.amount_yen, 0);
  const appTotal = id => page.evaluate(id => Math.round(Calc.tripSummary(Store.st.misc.get(id), Store.txs()).total), id);
  const patch = (id, o) => page.evaluate(async ({ id, o }) => { Store.put('tx', Object.assign({}, Store.st.tx.get(id), o)); await Store.written(id); }, { id, o });
  const ledger = () => page.evaluate(() => Store.all('stexp').reduce((a, d) => a + d.rows.length, 0));

  await page.evaluate(async () => {
    const trip = (id, name, kind, start, end) => Store.put('misc', { id, _t: 'trip', name, kind, country: 'テスト国', city: 'テスト市', start, end });
    trip('ev_a', 'テスト国際大会', '大会', '2026-01-10', '2026-01-15'); trip('ev_b', 'テスト合宿', '合宿', '2026-08-01', '2026-08-05'); trip('ev_c', 'テスト選手権', '大会', '2027-02-01', '2027-02-04'); trip('ev_old', '前の年の大会', '大会', '2025-05-01', '2025-05-03');
    const tx = (id, tripId, date, jpy, o) => Store.put('tx', Object.assign({ id, kind: 'exp', tripId, date, cat: '宿泊費', cur: 'JPY', amount: jpy, rate: 1, jpy, payee: '書き出さない支払先', desc: '書き出さない内容', memo: '書き出さないメモ', burden: 'self', tax: 'review', receiptIds: [] }, o || {}));
    tx('t_air', 'ev_a', '2025-11-20', 120000, { cat: '航空券' });                                 // 前の年に買った航空券
    tx('t_dep', 'ev_a', '2026-01-10', 150000, { payStatus: 'paid', bill: { stage: 'deposit' } });   // 予納金
    tx('t_fin', 'ev_a', '2026-01-10', 30000, { payStatus: 'unpaid', bill: { stage: 'final', amounts: { total_cost: 180000 } } }); // 最終請求書の追加請求額
    tx('t_com', 'ev_a', '2026-01-12', 8000, { burden: 'company' }); tx('t_adv', 'ev_a', '2026-01-13', 5000, { settle: { status: 'unfiled' } });
    tx('t_b1', 'ev_b', '2026-08-01', 20000); tx('t_b2', 'ev_b', '2026-08-02', 3000); tx('t_c', 'ev_c', '2026-12-01', 40000); tx('t_old', 'ev_old', '2025-05-01', 9000);
    tx('t_free', '', '2026-03-01', 700); Store.put('tx', { id: 't_inc', kind: 'inc', tripId: 'ev_a', date: '2026-01-10', cur: 'JPY', amount: 99999, jpy: 99999, payee: '支援者', receiptIds: [] });
    await Store.flush();
  });
  const snapshot = () => page.evaluate(() => JSON.stringify([Store.txs(), Store.all('trip'), Store.rcs()].map(a => a.slice().sort((x, y) => x.id < y.id ? -1 : 1))));

  await step('S1. 初期値は今年・大会や遠征の費用だけ。形式・総費用の一致・書き出さない情報・外部への通信なし', async () => {
    const before = await snapshot();
    await openSheet();
    assert.strictEqual(await page.getAttribute('#st-type .on', 'data-v'), 'year'); assert.strictEqual(await page.getAttribute('#st-year .on', 'data-v'), '2026'); assert.strictEqual(await page.getAttribute('#st-mode .on', 'data-v'), 'trip');
    assert.ok(/大会・遠征 2件・費用 7件/.test(await page.textContent('#st-count')), await page.textContent('#st-count'));
    await shot('1-preview');
    const j = await exportNow(null, 'first'); await shot('2-done');
    assert.deepStrictEqual([j.format, j.source, isNaN(Date.parse(j.exported_at))], ['private-studio-common/1', 'my_finance', false]);
    assert.deepStrictEqual(Object.keys(j).sort(), ['costs', 'events', 'exported_at', 'format', 'source']);
    assert.deepStrictEqual(j.events.map(e => [e.id, e.kind]).sort(), [['ev_a', 'competition'], ['ev_b', 'camp']]);
    assert.strictEqual(total(j, 'ev_a'), 313000); assert.strictEqual(await appTotal('ev_a'), 313000); assert.strictEqual(total(j, 'ev_b'), await appTotal('ev_b'));
    assert.strictEqual(cost(j, 't_air').spent_on, '2025-11-20'); assert.ok(!cost(j, 't_free') && !cost(j, 't_inc') && !cost(j, 't_old'));
    assert.ok(!/書き出さない|支援者|burden|settle|bill|payStatus/.test(JSON.stringify(j)));
    assert.strictEqual(await snapshot(), before, '書き出しで取引・遠征・領収書が変わった');
    assert.deepStrictEqual(outside.filter(u => !/frankfurter/.test(u)), []);
  });

  await step('S2. 控えは再起動後も残り、同じ内容の再書き出しでは増えない（同じファイルになる）', async () => {
    const n = await ledger(); assert.strictEqual(n, 7);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('#ex-studio');
    assert.strictEqual(await ledger(), n, '再起動で控えが消えた');
    const a = JSON.parse(fs.readFileSync(path.join(OUT, 'studio-' + (WEBKIT ? 'wk-' : '') + '1-first.json'), 'utf8')), b = await exportNow(null, 'same');
    const key = x => JSON.stringify([x.events, x.costs].map(l => l.slice().sort((p, q) => p.id < q.id ? -1 : 1)));
    assert.strictEqual(key(a), key(b)); assert.strictEqual(await ledger(), n);
  });

  await step('S3. 返金・削除・ごみ箱・紐付けの解除と変更・遠征の削除で古い金額が残らない（翌年の期間で書き出しても）', async () => {
    await patch('t_air', { refundJpy: 120000 }); await patch('t_com', { refundJpy: 3000 }); await patch('t_adv', { tripId: 'ev_old' });
    await page.evaluate(async () => { Store.hardDelete('tx', 't_dep'); Store.trash('tx', 't_fin'); Store.trash('misc', 'ev_b'); await Store.flush(); });
    const j = await exportNow(async () => { await page.click('#st-type [data-v=custom]'); await page.fill('#st-from', '2027-01-01'); await page.fill('#st-to', '2027-12-31'); await page.waitForSelector('#st-n-zero'); }, 'changed');
    assert.deepStrictEqual(['t_air', 't_com', 't_dep', 't_fin', 't_b1', 't_b2'].map(i => cost(j, i).amount_yen), [0, 5000, 0, 0, 0, 0]);
    assert.strictEqual(cost(j, 't_dep').event_id, 'ev_a'); assert.strictEqual(cost(j, 't_b1').event_id, 'ev_b');
    assert.deepStrictEqual([cost(j, 't_adv').event_id, cost(j, 't_adv').amount_yen], ['ev_old', 5000]); assert.ok(j.events.some(e => e.id === 'ev_old'));
    assert.strictEqual(total(j, 'ev_a'), await appTotal('ev_a')); assert.strictEqual(total(j, 'ev_old'), await appTotal('ev_old')); assert.strictEqual(total(j, 'ev_c'), 40000);
    assert.ok(/期間外でも/.test(await page.textContent('#st-n-late')));
  });

  await step('S4. 復元で元の金額に戻る・紐付けを外すと 0円・期間から外れただけの費用は 0円にしない', async () => {
    await page.evaluate(async () => { Store.restore('tx', 't_fin'); Store.restore('misc', 'ev_b'); await Store.flush(); });
    await patch('t_b2', { tripId: '' });
    const j = await exportNow(null, 'restored');
    assert.deepStrictEqual(['t_fin', 't_b1', 't_b2', 't_dep'].map(i => cost(j, i).amount_yen), [30000, 20000, 0, 0]);
    assert.strictEqual(total(j, 'ev_a'), await appTotal('ev_a')); assert.strictEqual(total(j, 'ev_b'), await appTotal('ev_b'));
    assert.ok(!cost(j, 't_c'), '期間外の費用（変更なし）を書き出した');
  });

  await step('S5. シーズン（8月始まり）・期間の指定・すべての支出・日付が逆', async () => {
    await openSheet(); await page.click('#st-type [data-v=season]');
    assert.strictEqual(await page.getAttribute('#st-season .on', 'data-v'), '2026'); assert.strictEqual((await page.textContent('#st-season .on')).trim(), '2026-2027');
    await shot('3-season');
    const only = await page.evaluate(() => StudioCore.plan({ txs: Store.txs(), trips: Store.all('trip'), ledger: [], period: { type: 'season', y: 2026 }, mode: 'trip' }).file.events.map(e => e.id).sort());
    assert.deepStrictEqual(only, ['ev_b', 'ev_c']);
    await page.click('#st-type [data-v=custom]'); await page.fill('#st-from', '2026-12-31'); await page.fill('#st-to', '2026-01-01');
    await page.waitForFunction(() => document.querySelector('#st-go').disabled && /終了日/.test(document.querySelector('#st-preview').textContent));
    const j = await exportNow(async () => { await page.click('#st-type [data-v=all]'); await page.click('#st-mode [data-v=all]'); }, 'all');
    assert.deepStrictEqual(['t_free', 't_b2'].map(i => [cost(j, i).event_id, cost(j, i).amount_yen]), [['#free', 700], ['#free', 3000]], '結び付いていない費用は同じ ID で #free');
    assert.ok(j.costs.every(c => c.event_id && !c.id.includes('#')) && new Set(j.costs.map(c => c.id)).size === j.costs.length);
    assert.strictEqual(j.events.length, 4);
    // #free ⇔ 大会の付け替え: 同じ ID のまま event_id だけが変わる
    await patch('t_free', { tripId: 'ev_a' }); await patch('t_b2', { tripId: 'ev_b' });
    const k = await exportNow(null, 'linked');
    assert.deepStrictEqual(['t_free', 't_b2'].map(i => [cost(k, i).event_id, cost(k, i).amount_yen]), [['ev_a', 700], ['ev_b', 3000]]);
    assert.strictEqual(total(k, 'ev_a'), await appTotal('ev_a')); assert.strictEqual(total(k, 'ev_b'), await appTotal('ev_b'));
    await patch('t_free', { tripId: '' }); await patch('t_b2', { tripId: '' });
    const m = await exportNow(async () => { await page.click('#st-mode [data-v=all]'); await page.waitForSelector('#st-n-free'); await shot('4-all'); }, 'unlinked');
    assert.deepStrictEqual(['t_free', 't_b2'].map(i => [cost(m, i).event_id, cost(m, i).amount_yen]), [['#free', 700], ['#free', 3000]]);
    assert.strictEqual(total(m, 'ev_a'), await appTotal('ev_a'));
    // 「大会・遠征の費用だけ」でも、以前に書き出した結び付いていない費用が変わると入る。遠征別の合計とはずれるが、画面の合計には入る（exportNow の検査）
    await patch('t_free', { amount: 800, jpy: 800 });
    const f = await exportNow(null, 'free-changed');
    assert.deepStrictEqual([cost(f, 't_free').event_id, cost(f, 't_free').amount_yen], ['#free', 800]);
    assert.ok(f.costs.reduce((a, c) => a + c.amount_yen, 0) > f.events.reduce((a, e) => a + total(f, e.id), 0));
  });

  await step('S6. 控えを保存できないときはファイルを作らない', async () => {
    await patch('t_c', { jpy: 41000, amount: 41000 });
    await openSheet(); await page.click('#st-type [data-v=all]');
    let got = 0; const on = () => got++; page.on('download', on);
    await page.evaluate(() => { window.__w = Store.written; Store.written = () => Promise.reject(new Error('quota')); });
    await page.click('#st-go');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(t => /中止しました/.test(t.textContent)));
    await page.waitForTimeout(500); page.off('download', on); assert.strictEqual(got, 0);
    await page.evaluate(() => { Store.written = window.__w; });
  });

  await step('S7. 控えは暗号化バックアップで別の端末に引き継がれ、そこで削除した費用も 0円で書き出せる', async () => {
    const files = await page.evaluate(async () => {
      const out = [];
      await Backup.create('test-password-1', { onPart: async ({ blob, name }) => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); out.push({ name, b64: btoa(s) }); } });
      return out;
    });
    const n = await ledger(); await ctx.close(); ({ ctx, page } = await openApp());
    await page.evaluate(async files => { const r = await Backup.restore(files.map(f => new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name)), 'test-password-1'); if (r.apply) await r.apply(); await Store.flush(); }, files);
    assert.strictEqual(await ledger(), n);
    await page.evaluate(async () => { Store.hardDelete('tx', 't_b1'); await Store.flush(); });
    const j = await exportNow(null, 'other-device'); assert.strictEqual(cost(j, 't_b1').amount_yen, 0); assert.strictEqual(cost(j, 't_dep').amount_yen, 0);
    assert.deepStrictEqual(errors, []);
  });
  await browser.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (new RegExp('^studio-' + (WEBKIT ? 'wk-' : '') + '\\d').test(f)) fs.unlinkSync(path.join(OUT, f));
  await startServer();
  await main();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（PRIVATE STUDIO 用の書き出し' + (WEBKIT ? '・WebKit' : '') + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
