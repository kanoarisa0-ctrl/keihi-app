/* 会社の領収書・明細を、外部の AI へ誤って送らないための仕組みの E2E（2026-12-31 本人の指示）。
   データはすべて架空。外部への通信はすべて止めて記録し、1件も出ていないことも確かめる。共有メニューと中継サーバーは代役。
   G1. まとめて読み取る画面：未確認は選ばれていない・会社のものは出ない・「すべて選択」でも未確認は選ばれない
   G2. ほかの入口（一括・1枚・一括操作・まとめ取り込み・Claude API）でも、確かめる画面が出て、選ばなければ何も送らない
   G3. 選んだ画像だけが共有され、「個人のもの」の印が付いて次から聞かれない
   G4. 取引を会社への立替にすると、個人の印があっても送れない。準備ができた後・別の回で「会社のもの」にしても写しを捨てる
   G5. 前の版の途中の一括読み取り（印が無い）は、更新後に確かめるまで送れない
   G6. 自動の読み取り・OCR.space・Claude API の直接の呼び出しでも、確かめていない画像は出ていかない
   G7. カード明細：会社のカードは送れない。個人のカードも毎回確かめる。外部 AI 用の集計に会社の分が入らない
   G8. 2台で違う印を付けたら、選ぶまで送らない。印は再起動の後も残る
   実行: node test/sendguard-e2e.js（SG_E2E_PORT、既定 8971。SG_BROWSER=webkit） */
const pw = require('playwright'), { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), assert = require('assert');
const WEBKIT = process.env.SG_BROWSER === 'webkit', PORT = +process.env.SG_E2E_PORT || 8971, BASE = `http://localhost:${PORT}/keihi-app/`, results = [];
async function step(name, f) { try { await f(); results.push(1); console.log('PASS', name); } catch (e) { results.push(0); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); } }
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), '/keihi-app'], { stdio: 'pipe' });
  await new Promise(r => { srv.stdout.on('data', d => { if (/static server/.test(String(d))) r(); }); setTimeout(r, 1500); });
  // WebKit の一時的なコンテキストは IndexedDB に画像を保存できないため、永続のプロフィールを使う（bkread-e2e.js と同じ）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendguard-')), ctx = await (WEBKIT ? pw.webkit : pw.chromium).launchPersistentContext(dir, { ...(WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }), viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' }), out = [], errors = [];
  // WebKit は端末の中の画像の表示（blob:）もここを通る。外への通信ではないので数えない
  await ctx.route(u => u.protocol !== 'blob:' && u.hostname !== 'localhost', r => { out.push(r.request().url()); return r.abort(); });
  await ctx.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    Object.defineProperty(navigator, 'share', { configurable: true, value: async d => { window.__shared.push((d.files || []).length); } });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {}, readText: async () => '' } });
    window.open = () => null;
  });
  const page = await ctx.newPage(); page.on('pageerror', e => { if (!(WEBKIT && /access control checks/.test(e.message))) errors.push(e.message); });
  const boot = async () => { await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('#app:not([hidden])'); }; await boot();
  const ev = (f, a) => page.evaluate(f, a), shared = () => ev(() => window.__shared.reduce((n, x) => n + x, 0)), gone = s => page.waitForSelector(s, { state: 'detached' });
  const mk = ids => ev(async ids => { for (const id of ids) { const c = document.createElement('canvas'); c.width = 300; c.height = 200; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 300, 200); g.fillStyle = '#000'; g.fillText(id, 9, 90); const b = await new Promise(r => c.toBlob(r, 'image/png')), ref = await Store.saveImage(id, b); Store.put('rc', { id, status: 'new', name: id + '.png', size: b.size, txId: null, ...ref }); } await Store.flush(); }, ids);
  const tx = (id, burden, rcs) => ev(async ([id, burden, rcs]) => { Store.put('tx', { id, kind: 'exp', date: '2027-02-01', cur: 'JPY', rate: 1, amount: 100, jpy: 100, cat: '', payee: '', burden, settle: /^adv/.test(burden) ? { status: 'unfiled' } : null, receiptIds: rcs }); for (const r of rcs) Store.put('rc', { ...Store.st.rc.get(r), txId: id }); await Store.flush(); }, [id, burden, rcs]);
  const send = id => ev(id => Store.st.rc.get(id).send, id), closeAll = () => ev(() => Sheet.closeAll(true));
  await ev(() => AI.setCfg({ consentChatgpt: '2027-01-01T00:00:00Z', mode: 'chatgpt', gptVia: 'share' }));

  await step('G1. まとめて読み取る画面：未確認は選ばれていない・会社のものは出ない・「すべて選択」でも未確認は選ばれない', async () => {
    await mk(['r1', 'r2', 'r3', 'p1', 'c1', 'c2', 'c3']); await ev(() => { SendGuard.mark(['p1'], 'personal'); SendGuard.mark(['c1'], 'company'); }); await tx('t2', 'company', ['c2']); await tx('t3', 'adv_company', ['c3']);
    await ev(() => AI.openPicker()); await page.waitForSelector('#ai-picker'); const picked = () => page.$$eval('.pick-row[data-rc]', l => l.filter(x => x.querySelector('input').checked).map(x => x.dataset.rc)), rows = await page.$$eval('.pick-row[data-rc]', l => l.map(x => x.dataset.rc).sort());
    assert.deepStrictEqual(rows, ['p1', 'r1', 'r2', 'r3']); assert.deepStrictEqual(await picked(), ['p1']); assert.ok(/会社の領収書 3枚/.test(await page.textContent('#ai-pick-company')));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '-pick.png' });
    await page.click('#ai-pick-all'); assert.deepStrictEqual(await picked(), ['p1']); await closeAll();
  });
  await step('G2. ほかの入口でも確かめる画面が出て、選ばなければ何も送らない', async () => {
    const before = await ev(() => JSON.stringify([...Store.st.rc.values()]));
    for (const [n, f] of [['一括', () => { AI.startRun(['r1', 'r2']); }], ['1枚', () => { AI.startChatgpt(['r1']); }], ['会社と混在', () => { AI.startRun(['c1', 'c2', 'r3']); }]]) {
      await ev(f); await page.waitForSelector('#sg-ask'); assert.strictEqual(await page.isDisabled('#sg-go'), true, n); assert.strictEqual(await page.locator('.sg-row.picked').count(), 0); await closeAll(); await gone('#sg-ask'); await page.waitForTimeout(100);
      assert.strictEqual(await page.locator('#gpt-run,#gpt-send').count(), 0, n + 'が先へ進んだ');
    }
    await ev(() => { AI.setCfg({ mode: 'api', proxyUrl: 'https://relay.example.invalid', consentApi: 'x', session: { token: 'x', expires: Date.now() + 9e6 } }); AI.readOne('r1'); }); await page.waitForSelector('#sg-ask'); await closeAll(); await gone('#sg-ask');
    await ev(() => { AI.readPendingWithConsent(); }); await page.waitForSelector('#sg-ask'); await closeAll(); await gone('#sg-ask');
    await ev(() => { Bulk.rcActions(['r1', 'c1']); }); await page.click('#rcb-gpt'); await page.click('#dlg-ok'); await page.waitForSelector('#sg-ask'); await closeAll(); await gone('#sg-ask');
    await ev(() => { AI.startRun(['c1', 'c2', 'c3']); }); await page.waitForTimeout(200); assert.strictEqual(await page.locator('#sg-ask,#gpt-run').count(), 0, '会社のものだけなら何も起きない');
    assert.strictEqual(await ev(() => JSON.stringify([...Store.st.rc.values()])), before, '送らなかったのに記録が変わった'); assert.strictEqual(await shared(), 0); assert.deepStrictEqual(out, []); await ev(() => AI.setCfg({ mode: 'chatgpt' }));
  });
  await step('G3. 選んだ画像だけが共有され、印が付いて次から聞かれない。確かめる画面から「会社のもの」にもできる', async () => {
    await ev(() => { AI.startRun(['r1', 'r2', 'r3', 'c1', 'p1']); }); await page.waitForSelector('#sg-ask'); if (process.env.SHOT) { await page.locator('[data-rc="r1"] .sg-pick').click(); await page.waitForTimeout(300); await page.screenshot({ path: process.env.SHOT + '-ask.png' }); } else await page.locator('[data-rc="r1"] .sg-pick').click();
    await page.locator('[data-rc="r3"] .sg-company').click(); await page.click('#sg-go'); await page.waitForSelector('#gpt-share'); await page.click('#gpt-share'); await page.waitForFunction(() => window.__shared.length === 1);
    assert.strictEqual(await shared(), 2, 'r1 と p1 だけ'); assert.deepStrictEqual([await send('r1'), await send('r2'), await send('r3')], ['personal', undefined, 'company']); assert.deepStrictEqual(await ev(() => AI.getRun().rcIds), ['r1', 'p1']);
    await closeAll(); await ev(() => { AI.startRun(['r1']); }); await page.waitForSelector('#gpt-run'); assert.strictEqual(await page.locator('#sg-ask').count(), 0);
  });
  await step('G4. 会社への立替にすると送れない。準備の後で「会社のもの」にしても写しを捨てる', async () => {
    await closeAll(); await ev(() => { localStorage.removeItem('kh_ai_gpt_run'); localStorage.removeItem('kh_ai_batches'); }); await mk(['q1', 'q2']); await ev(() => { SendGuard.mark(['q1', 'q2'], 'personal'); AI.startRun(['q1', 'q2']); }); await page.waitForSelector('#gpt-share'); const n0 = await shared();
    await tx('tq', 'adv_company', ['q1']); await closeAll(); await ev(() => AI.openGptRun()); await page.waitForSelector('#gpt-share'); await page.click('#gpt-share'); await page.waitForFunction(n => window.__shared.reduce((a, b) => a + b, 0) > n, n0); assert.strictEqual(await shared(), n0 + 1);
    // 登録済み（空欄の補完）の画像も、取引が会社への立替なら送らない画像に数える
    await mk(['q3']); await tx('tq3', 'self', ['q3']); await closeAll(); await ev(() => { localStorage.removeItem('kh_ai_gpt_run'); localStorage.removeItem('kh_ai_batches'); SendGuard.mark(['q3'], 'personal'); AI.startRun(['q2', 'q3']); }); await page.waitForSelector('#gpt-share'); await tx('tq3', 'company', ['q3']); await closeAll(); await ev(() => AI.openGptRun()); await page.waitForSelector('#gpt-held'); assert.ok(/会社のもの 1枚/.test(await page.textContent('#gpt-held')));
    await closeAll(); await ev(() => { AI.startChatgpt(['r2']); }); await page.waitForSelector('#sg-ask'); await page.locator('[data-rc="r2"] .sg-pick').click(); await page.click('#sg-go'); await page.waitForSelector('#gpt-send'); await ev(() => SendGuard.mark(['r2'], 'company')); await page.click('#gpt-send #gpt-share'); await page.waitForTimeout(200); assert.strictEqual(await shared(), n0 + 1, '印を付けた後に共有された');
  });
  await step('G5. 前の版の途中の一括読み取りは、更新後に確かめるまで送れない', async () => {
    await closeAll(); await mk(['o1', 'o2']); const n0 = await shared();
    await ev(() => { localStorage.setItem('kh_ai_gpt_run', JSON.stringify({ id: 'run_old', created: nowIso(), rcIds: ['o1', 'o2'], fill: [] })); localStorage.setItem('kh_ai_batches', JSON.stringify([{ id: 'K270101-OLD1', created: nowIso(), run: 'run_old', items: [{ label: 'R1', rcId: 'o1' }, { label: 'R2', rcId: 'o2' }], imported: false }])); });
    await boot(); await ev(() => AI.openGptRun()); await page.waitForSelector('#gpt-held-ask'); await page.waitForTimeout(300); assert.strictEqual(await page.locator('#gpt-share').count(), 0);
    await page.click('#gpt-held-ask'); await page.locator('[data-rc="o2"] .sg-pick').click(); await page.click('#sg-go'); await page.waitForSelector('#gpt-share'); await page.click('#gpt-share'); await page.waitForFunction(() => window.__shared.length === 1); assert.strictEqual(await shared(), 1); assert.ok(n0 >= 0);
  });
  await step('G6. 自動の読み取り・OCR.space・API の直接の呼び出しでも、確かめていない画像は出ていかない', async () => {
    await closeAll(); await mk(['a1', 'a2']); out.length = 0;
    const r = await ev(async () => {
      AI.setCfg({ mode: 'api', autoOnCapture: true }); Ocr.setOnlineConfig(true, 'dummy'); const o = {}, img = async id => { try { await AI.imageFor(Store.st.rc.get(id)); return 'ok'; } catch (e) { return 'ng'; } };
      const rec = Ocr.recognizeBest; let on = []; Ocr.recognizeBest = async (b, m) => { on.push(!!m); return { text: '', fields: {} }; };
      o.api = await AI.readWithApi(['a1', 'c1']); await Receipts.runOcr('a1'); await Receipts.runOcr('a1', { device: true }); o.on = on; Ocr.recognizeBest = rec;
      o.img = [await img('a1'), await img('c1'), await img('c2')]; o.st = await AI.readStatement({ text: '2027/02/01 架空商店 100', card: '' }); SendGuard.mark(['a2'], 'personal'); o.ok = await img('a2'); return o;
    });
    assert.strictEqual(r.api.done, 0); assert.strictEqual(r.api.held, 2); assert.deepStrictEqual(r.on, [false]); assert.deepStrictEqual(r.img, ['ng', 'ng', 'ng']); assert.strictEqual(r.st.ok, false); assert.strictEqual(r.ok, 'ok'); assert.deepStrictEqual(out, []);
    await ev(() => Receipts.runOcr('a2')); assert.ok(out.some(u => /relay\.example/.test(u)), '確かめた画像は、これまでどおり自動で読み取る'); await ev(() => { AI.setCfg({ mode: 'chatgpt' }); Ocr.setOnlineConfig(false); });
  });
  await step('G7. 会社のカードの明細は送れない。個人のカードも毎回確かめる。外部 AI 用の集計に会社の分が入らない', async () => {
    await closeAll(); await ev(async () => { Store.saveSettings({ cards: [{ id: 'k1', name: '架空カード' }, { id: 'k2', name: '架空の会社カード' }] }); await Store.flush(); location.hash = '#card'; }); await page.click('#cc-company-k2');
    assert.strictEqual(await ev(() => SendGuard.statement('k2')), false); const p = ev(() => SendGuard.statement('k1')); await page.waitForSelector('.dlg'); assert.ok(/会社のカードの明細/.test(await page.textContent('.dlg'))); await page.click('.dlg button:not(#dlg-ok)'); assert.strictEqual(await p, false);
    const has = await ev(async () => { Store.put('tx', { id: 'big', kind: 'exp', date: App.year() + '-03-01', cur: 'JPY', rate: 1, amount: 987654, jpy: 987654, cat: '交通費', payee: 'x', burden: 'company', receiptIds: [] }); await Store.flush(); return Assist.prompt('trend').includes('987654'); }); assert.strictEqual(has, false);
  });
  await step('G8. 2台で違う印を付けたら、選ぶまで送らない。印は再起動の後も残る。画像の画面で変えられる', async () => {
    const k = await ev(() => { const b = { id: 'z', send: undefined }, m = Merge.merge3({ kind: 'rc', base: b, local: { id: 'z', send: 'personal', updated: '2027-01-02' }, remote: { id: 'z', send: 'company', updated: '2027-01-01' }, newerLocal: true, now: '2027-01-03' }); const d = m && (m.doc || m); return [SendGuard.judge({ id: 'z', send: 'personal', conf: { g: { send: [{}] } } }, new Set(), () => null), d && d.conf ? Object.keys(d.conf.g) : null]; });
    assert.deepStrictEqual(k, ['unknown', ['send']]); await boot(); assert.strictEqual(await send('r3'), 'company');
    await ev(() => Receipts.view(Store.st.rc.get('r3'))); await page.click('#sg-mark [data-v="personal"]'); assert.strictEqual(await send('r3'), 'personal'); await page.click('#sg-mark [data-v=""]'); assert.strictEqual(await send('r3'), undefined); await closeAll(); await ev(() => Receipts.view(Store.st.rc.get('c3'))); await page.waitForSelector('#sg-bytx');
    assert.deepStrictEqual(errors, []);
  });
  await step('G9. 送る画面を開いている間に、もう一方の端末からの同期で会社のものになった画像は、押しても送らない（まとめ取り込みも）', async () => {
    await closeAll(); await mk(['s1', 's2']); await ev(() => { AI.endRun && AI.endRun(); localStorage.removeItem('kh_ai_gpt_run'); SendGuard.mark(['s1', 's2'], 'personal'); return Store.flush(); });
    const remote = id => ev(async id => { Store.applyRemote('rc', { ...Store.st.rc.get(id), send: 'company' }); await Store.flush(); }, id);
    let n = await shared(); ev(() => { AI.startRun(['s1']); }); await page.waitForSelector('#gpt-share'); await remote('s1'); if (await page.$('#gpt-share')) await page.evaluate(() => document.querySelector('#gpt-share').click()); await page.waitForTimeout(300); assert.strictEqual(await shared(), n);
    await closeAll(); await ev(() => localStorage.setItem('kh_shots', JSON.stringify({ id: 'M1', created: nowIso(), rcIds: ['s2'], res: {}, batches: [], done: [], stmtDone: [] }))); await ev(() => Shots.open()); await page.click('#shots-gpt'); await page.waitForSelector('#shots-share'); await remote('s2'); await page.click('#shots-share'); await page.waitForTimeout(300); assert.strictEqual(await shared(), n);
    assert.deepStrictEqual(errors, []);
  });
  await ctx.close(); srv.kill(); fs.rmSync(dir, { recursive: true, force: true });
  const ok = results.filter(Boolean).length; console.log('\n' + ok + '/' + results.length + ' PASS'); process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
