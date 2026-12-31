/* キーボード表示・モーダル・スクロールの共通設計の E2E（v2.11.1）。実ブラウザで、アプリのコードは模擬なし。データはすべて合成。
   iPhone の Safari では、キーボードが出ると「見えている領域」（visualViewport）が縮み、入力欄を見せるために上へ送られる（offsetTop）。
   クラウドのブラウザにはソフトウェアキーボードが無いため、visualViewport をテストから操作できる代役に置き換えて、その動きを再現する
   （実機の iOS の細かな挙動＝送り量・アニメーション・「ペースト」の確認などは再現できない。実機での確認は別途必要）。
   K1. 全画面の入力シート（新規支出・新規収入・取引編集・領収書登録・ChatGPT回答取り込み・カード明細の回答・遠征・プロジェクト・
       応援チケット・精算書・パスワード（バックアップ）・一括変更）で、入力欄ごとにキーボードを出して確認:
       シートが見えている領域に収まる（見出しが画面外に出ない・下に背後の画面が見えない）／入力中の欄が見出しとボタンの間に見える／
       保存・取り込みのボタンが見える／背後の画面は固定（スクロール・操作されない）／文字の大きさ16px以上（入力時に拡大されない）／横にはみ出さない
   K2. キーボードの開閉を5回繰り返しても入力内容が残り、閉じると元の配置に戻る。シートを閉じると背後の画面のスクロール位置が戻る
   K3. 確認ダイアログ・2枚目のシートは一番上だけ操作でき、下のシートは操作できない
   K4. 通常の画面（検索・絞り込み・設定・カード請求額）の入力: キーボード表示中は下部のタブバーを隠し、通知を上に出す
   K5. ChatGPT の回答の取り込みはボタンだけで完結（キーボードを出さない）。読めないときは手で貼り付ける欄を開くが、カーソルは入れない。長文の貼り付け
   K6. 別のアプリから戻る（visibilitychange）・画面の回転でも配置が正しい
   実行: node test/kb-e2e.js（KB_BROWSER=webkit で Safari と同じエンジン、KB_DARK=1 でダークモード） */
const pw = require('playwright');
const WEBKIT = process.env.KB_BROWSER === 'webkit', DARK = !!process.env.KB_DARK;
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.KB_E2E_PORT || 8904, PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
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
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack).split('\n').slice(0, 10).join('\n     ')); }
}
const KB = 336, PAN = 140; // iPhone の日本語キーボードの高さ（目安）と、入力欄を見せるために iOS が画面を送る量

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const tag = (WEBKIT ? 'wk' : 'cr') + (DARK ? '-dark' : '');
  const dir = path.join(OUT, 'profile-kb-' + tag);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await (WEBKIT ? pw.webkit : pw.chromium).launchPersistentContext(dir, Object.assign({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: DARK ? 'dark' : 'light' }, WEBKIT ? {} : { executablePath: '/opt/pw-browsers/chromium' }));
  await require('./send-ok')(ctx);
  await ctx.addInitScript(() => {
    // visualViewport の代役（キーボードの表示を再現する）
    const ev = new EventTarget(), st = { h: null, top: 0 };
    const fake = { get height() { return st.h == null ? window.innerHeight : st.h; }, get width() { return window.innerWidth; }, get offsetTop() { return st.top; }, get offsetLeft() { return 0; }, get pageTop() { return window.scrollY + st.top; }, get pageLeft() { return 0; }, get scale() { return 1; },
      addEventListener: (...a) => ev.addEventListener(...a), removeEventListener: (...a) => ev.removeEventListener(...a), dispatchEvent: e => ev.dispatchEvent(e) };
    Object.defineProperty(window, 'visualViewport', { value: fake, configurable: true });
    window.__kb = (h, top) => { st.h = h; st.top = top || 0; ev.dispatchEvent(new Event('resize')); ev.dispatchEvent(new Event('scroll')); };
    window.open = () => null;
    let clip = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { clip = String(t); }, readText: async () => { if (window.__clipDeny) throw new DOMException('denied', 'NotAllowedError'); return clip; } }, configurable: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource|frankfurter|net::ERR/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', d => d.accept());
  const ready = () => page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  const shot = n => page.screenshot({ path: path.join(OUT, 'kb-' + tag + '-' + n + '.png') });
  await page.goto(BASE, { waitUntil: 'networkidle' }); await ready();
  await page.evaluate(() => {
    Store.saveSettings({ cards: [{ id: 'cdK', name: 'テストカード', last4: '4321', at: nowIso() }] });
    for (let i = 0; i < 60; i++) Store.put('tx', { id: 'tk' + i, kind: 'exp', date: '2026-12-0' + (1 + i % 8), payee: 'キーボード確認用の長い店名の支出 ' + i, amount: 1000 + i, cur: 'JPY', jpy: 1000 + i, method: '現金', cat: '食費', burden: 'self', tax: 'target', taxRatio: 100, receiptIds: [], memo: '', created: nowIso(), updated: nowIso() });
    Store.put('rc', { id: 'rcK1', created: nowIso(), updated: nowIso(), name: 'k.jpg', type: 'image/jpeg', size: 10 });
    Store.put('misc', { id: 'T_K', _t: 'trip', name: '確認用の遠征', start: '2026-12-01', end: '2026-12-05', cur: 'EUR' });
  });
  await page.goto(BASE + '#tx'); await ready();
  await page.evaluate(() => window.scrollTo(0, 600));

  /* 一番上のシートの中の入力欄に順にカーソルを入れ、キーボードを出して配置を確かめる */
  async function checkSheet(name, open, opts) {
    opts = opts || {};
    await page.evaluate(() => { Sheet.closeAll(); window.__kb(null, 0); });
    await page.evaluate(open);
    await page.waitForFunction(() => Sheet.stack.length > 0, null, { timeout: 10000 });
    await page.waitForTimeout(300);
    if (opts.prep) await page.evaluate(opts.prep);
    const n = await page.evaluate(() => {
      const top = [...document.querySelectorAll('#sheets > .sheet-wrap')].pop();
      const all = [...top.querySelectorAll('input, textarea, select, [contenteditable="true"]')].filter(e => !/^(checkbox|radio|button|submit|file|range|color|hidden)$/.test(e.type || '') && (e.checkVisibility ? e.checkVisibility() : e.offsetParent !== null) && !e.disabled && !e.readOnly);
      all.forEach((e, i) => e.setAttribute('data-kbi', String(i)));
      return all.length;
    });
    assert.ok(n > 0 || opts.noInputs, name + ': 入力欄が無い');
    const idx = [...new Set([0, Math.floor(n / 2), n - 1].filter(i => i >= 0 && i < n))];
    let k = 0;
    for (const i of idx) {
      await page.evaluate(i => { const e = document.querySelector('[data-kbi="' + i + '"]'); e.focus(); }, i);
      // iOS と同じく、キーボードが出て見えている領域が縮み、上に送られる
      await page.evaluate(([kb, pan]) => window.__kb(window.innerHeight - kb, pan), [KB, PAN]);
      await page.waitForTimeout(650);
      const r = await page.evaluate(i => {
        const vv = visualViewport, vTop = vv.offsetTop, vBot = vTop + vv.height;
        const wrap = [...document.querySelectorAll('#sheets > .sheet-wrap')].pop(), sh = wrap.querySelector('.sheet');
        const R = e => e ? e.getBoundingClientRect() : null;
        const w = R(wrap), hd = R(sh.querySelector('.sheet-head')), ft = R(sh.querySelector('.sheet-foot')), el = document.querySelector('[data-kbi="' + i + '"]'), er = R(el);
        const cs = getComputedStyle(el);
        return { vTop, vBot, w: [w.top, w.bottom], hd: [hd.top, hd.bottom], ft: ft ? [ft.top, ft.bottom] : null, el: [er.top, er.bottom, er.height], focused: document.activeElement === el,
          font: parseFloat(cs.fontSize), kbOpen: document.documentElement.classList.contains('kb-open'), body: document.body.style.position, appInert: !!document.getElementById('app').inert,
          hOverflow: sh.scrollWidth - sh.clientWidth, id: el.id || el.className, tag: el.tagName };
      }, i);
      const where = name + ' の入力欄 ' + r.tag + '#' + r.id;
      const near = (a, b) => Math.abs(a - b) <= 1.5;
      assert.ok(near(r.w[0], r.vTop) && near(r.w[1], r.vBot), where + ': シートが見えている領域に合っていない ' + JSON.stringify(r));
      assert.ok(r.hd[0] >= r.vTop - 1 && r.hd[1] <= r.vBot, where + ': 見出しが画面外 ' + JSON.stringify(r));
      if (r.ft) assert.ok(r.ft[0] >= r.vTop && r.ft[1] <= r.vBot + 1, where + ': ボタンが見えない ' + JSON.stringify(r));
      const lo = r.hd[1] - 1, hi = (r.ft ? r.ft[0] : r.vBot) + 1;
      if (r.el[2] <= hi - lo) assert.ok(r.el[0] >= lo && r.el[1] <= hi, where + ': 入力中の欄が隠れている ' + JSON.stringify(r));
      else assert.ok(r.el[0] >= lo - 1 && r.el[0] < hi - 30, where + ': 長い入力欄の先頭が見えない ' + JSON.stringify(r));
      assert.ok(r.focused, where + ': カーソルが外れた');
      assert.ok(r.font >= 16, where + ': 文字が16px未満（iPhone で入力時に画面が拡大される） ' + r.font);
      assert.ok(r.kbOpen, where + ': キーボード表示の状態になっていない');
      assert.strictEqual(r.body, 'fixed', where + ': 背後の画面が固定されていない');
      assert.ok(r.appInert, where + ': 背後の画面が操作できる');
      assert.ok(r.hOverflow <= 1, where + ': 横にはみ出している ' + r.hOverflow);
      if (k++ === 0 && opts.shot) await shot(opts.shot);
      await page.evaluate(() => { document.activeElement.blur(); window.__kb(null, 0); });
      await page.waitForTimeout(200);
    }
    // キーボードを閉じたら元の配置（全画面）に戻る
    const back = await page.evaluate(() => { const w = [...document.querySelectorAll('#sheets > .sheet-wrap')].pop().getBoundingClientRect(); return { top: w.top, h: w.height, ih: innerHeight, kb: document.documentElement.classList.contains('kb-open') }; });
    assert.ok(Math.abs(back.top) <= 1 && Math.abs(back.h - back.ih) <= 1 && !back.kb, name + ': キーボードを閉じても元に戻らない ' + JSON.stringify(back));
    await page.evaluate(() => Sheet.closeAll());
  }

  await step(tag + ' K1. 全画面の入力シートでキーボード表示時の配置（入力欄・ボタンが見え、背後は固定）', async () => {
    await checkSheet('新規支出', () => openTxForm('exp'), { shot: '1-exp' });
    await checkSheet('新規支出（詳細を開いた状態）', () => openTxForm('exp'), { prep: () => document.querySelectorAll('.sheet details').forEach(d => { d.open = true; }) });
    await checkSheet('新規収入', () => openTxForm('inc'));
    await checkSheet('取引編集', () => openTxForm('exp', Store.st.tx.get('tk5')));
    await checkSheet('領収書登録', () => openTxForm('exp', null, { fromReceipt: Store.st.rc.get('rcK1') }), { prep: () => { const b = document.querySelector('#rc-choice-manual'); if (b) b.click(); } });
    await checkSheet('ChatGPT回答取り込み', () => AI.openImport(), { prep: () => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }), shot: '2-gpt' });
    await checkSheet('遠征登録', () => openTripForm(null));
    await checkSheet('プロジェクト登録', () => openProjForm(null));
    await checkSheet('応援チケット', () => openSupForm(null));
    await checkSheet('精算書の作成', () => openSettleExport());
    await checkSheet('バックアップのパスワード', () => { passwordDialog('バックアップのパスワード', { confirm: true }); });
    await checkSheet('一括変更（カテゴリー）', () => Bulk.openActions(['tk1', 'tk2']), { noInputs: true });
  });

  await step(tag + ' K1b. カード明細の回答取り込み（カード請求額の画面から）', async () => {
    await page.evaluate(() => Sheet.closeAll());
    await page.goto(BASE + '#card'); await ready();
    await checkSheet('カード明細の回答取り込み', () => document.querySelector('#ci-json').click(), { prep: () => document.querySelectorAll('details.manual-paste').forEach(d => { d.open = true; }) });
  });

  await step(tag + ' K2. キーボードの開閉を5回繰り返しても入力が残り、閉じると元に戻る。シートを閉じるとスクロール位置が戻る', async () => {
    await page.goto(BASE + '#tx'); await ready();
    await page.evaluate(() => window.scrollTo(0, 900));
    const y0 = await page.evaluate(() => window.scrollY);
    await page.evaluate(() => openTxForm('exp'));
    await page.waitForSelector('#tx-amount, .amount-inp', { state: 'attached' });
    const amt = await page.evaluate(() => (document.querySelector('#tx-amount') || document.querySelector('.amount-inp')).id);
    for (let i = 0; i < 5; i++) {
      await page.focus('#' + amt);
      await page.evaluate(([kb, pan]) => window.__kb(window.innerHeight - kb, pan), [KB, PAN]);
      await page.keyboard.type(String(i));
      await page.waitForTimeout(120);
      await page.evaluate(() => { document.activeElement.blur(); window.__kb(null, 0); });
      await page.waitForTimeout(150);
    }
    const v = await page.inputValue('#' + amt);
    assert.ok(/01234/.test(v.replace(/[^0-9]/g, '')), '入力が消えた: ' + v);
    const bg = await page.evaluate(() => window.scrollY);
    // 背後の画面はスクロールしない（固定中は位置が変わらない）
    await page.mouse.wheel(0, 800); await page.waitForTimeout(200);
    assert.strictEqual(await page.evaluate(() => document.body.style.position), 'fixed');
    await page.evaluate(() => Sheet.closeAll());
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => ({ y: window.scrollY, pos: document.body.style.position, inert: document.getElementById('app').inert }));
    assert.ok(Math.abs(after.y - y0) <= 2, 'スクロール位置が戻らない ' + y0 + ' → ' + after.y + '（固定中 ' + bg + '）');
    assert.deepStrictEqual([after.pos, after.inert], ['', false]);
  });

  await step(tag + ' K3. 確認ダイアログ・2枚目のシートは一番上だけ操作でき、見えている領域に収まる', async () => {
    await page.evaluate(() => { openTxForm('exp'); openTripForm(null); });
    await page.waitForFunction(() => Sheet.stack.length === 2);
    const r1 = await page.evaluate(() => { const ws = [...document.querySelectorAll('#sheets > .sheet-wrap')]; return ws.map(w => !!w.inert); });
    assert.deepStrictEqual(r1, [true, false]);
    await page.evaluate(([kb, pan]) => { window.__kb(window.innerHeight - kb, pan); confirmDlg('確認のテスト', { detail: '長い説明'.repeat(60) }); }, [KB, PAN]);
    await page.waitForSelector('#dlg-ok');
    const r2 = await page.evaluate(() => { const ws = [...document.querySelectorAll('#sheets > .sheet-wrap')]; const d = document.querySelector('.dlg').getBoundingClientRect(), vv = visualViewport;
      return { inert: ws.map(w => !!w.inert), d: [d.top, d.bottom], v: [vv.offsetTop, vv.offsetTop + vv.height], ok: document.querySelector('#dlg-ok').getBoundingClientRect().bottom };
    });
    assert.deepStrictEqual(r2.inert, [true, true], '確認ダイアログの下のシートが操作できる');
    assert.ok(r2.d[0] >= r2.v[0] - 1 && r2.d[1] <= r2.v[1] + 1, '確認ダイアログが見えている領域からはみ出す ' + JSON.stringify(r2));
    await shot('3-dialog');
    await page.click('#dlg-ok');
    const r3 = await page.evaluate(() => [...document.querySelectorAll('#sheets > .sheet-wrap')].map(w => !!w.inert));
    assert.deepStrictEqual(r3, [true, false]);
    await page.evaluate(() => { Sheet.closeAll(); window.__kb(null, 0); });
    assert.strictEqual(await page.evaluate(() => document.body.style.position), '');
  });

  await step(tag + ' K4. 通常の画面の入力（検索・設定・カード請求額）: キーボード表示中はタブバーを隠し、通知は上に出す', async () => {
    for (const [hash, sel] of [['#tx', '#tx-q'], ['#receipts', '#rc-q'], ['#config', '#main input.inp:not([type=checkbox])'], ['#card', '#main input.inp']]) {
      await page.goto(BASE + hash); await ready();
      const has = await page.evaluate(sel => { const e = [...document.querySelectorAll(sel)].find(x => x.checkVisibility ? x.checkVisibility() : x.offsetParent); if (e) e.setAttribute('data-kbp', '1'); return !!e; }, sel);
      if (!has) { if (hash === '#card') continue; throw new Error(hash + ' に入力欄 ' + sel + ' が無い'); }
      await page.focus('[data-kbp]');
      await page.evaluate(([kb, pan]) => window.__kb(window.innerHeight - kb, pan), [KB, PAN]);
      await page.waitForTimeout(300);
      await page.evaluate(() => toast('通知のテスト'));
      const r = await page.evaluate(() => ({ tab: getComputedStyle(document.getElementById('tabbar')).display, kb: document.documentElement.classList.contains('kb-open'), t: document.getElementById('toasts').getBoundingClientRect().top, vt: visualViewport.offsetTop, vb: visualViewport.offsetTop + visualViewport.height }));
      assert.ok(r.kb && r.tab === 'none', hash + ': キーボード表示中にタブバーが出ている ' + JSON.stringify(r));
      assert.ok(r.t >= r.vt - 1 && r.t < r.vb, hash + ': 通知が見えない位置 ' + JSON.stringify(r));
      if (hash === '#tx') await shot('4-search');
      await page.evaluate(() => { document.activeElement.blur(); window.__kb(null, 0); });
      await page.waitForTimeout(200);
      assert.notStrictEqual(await page.evaluate(() => getComputedStyle(document.getElementById('tabbar')).display), 'none', hash + ': キーボードを閉じてもタブバーが戻らない');
    }
  });

  await step(tag + ' K5. ChatGPT の回答はボタンだけで取り込める（キーボードを出さない）。読めないときは貼り付け欄を開くだけ。長文も貼れる', async () => {
    await page.goto(BASE + '#home'); await ready();
    await page.evaluate(() => AI.openImport());
    await page.waitForSelector('#gpt-paste');
    assert.ok(!(await page.isVisible('#gpt-answer')), '手で貼り付ける欄が最初から開いている');
    await page.evaluate(() => { window.__clipDeny = true; });
    await page.click('#gpt-paste');
    await page.waitForSelector('#gpt-import-err:not([hidden])');
    const r = await page.evaluate(() => ({ open: document.querySelector('#gpt-answer-box').open, focus: document.activeElement && document.activeElement.id }));
    assert.ok(r.open, '読めないときに貼り付け欄が開かない');
    assert.notStrictEqual(r.focus, 'gpt-answer', '自動でカーソルが入り、キーボードが出てしまう');
    await page.evaluate(() => { window.__clipDeny = false; });
    // 長文の貼り付け（2万文字）
    const long = JSON.stringify({ batch: 'K000000-ZZZZ', receipts: Array.from({ length: 120 }, (_, i) => ({ label: 'R' + i, notes: 'メモ'.repeat(60) })) });
    await page.fill('#gpt-answer', long);
    await page.focus('#gpt-answer');
    await page.evaluate(([kb, pan]) => window.__kb(window.innerHeight - kb, pan), [KB, PAN]);
    await page.waitForTimeout(650);
    const b = await page.evaluate(() => { const ib = document.querySelector('#gpt-import'); ib.scrollIntoView({ block: 'nearest' }); const r = ib.getBoundingClientRect(), vv = visualViewport; return { top: r.top, bottom: r.bottom, v: [vv.offsetTop, vv.offsetTop + vv.height] }; });
    assert.ok(b.top >= b.v[0] && b.bottom <= b.v[1], '取り込むボタンに届かない ' + JSON.stringify(b));
    await page.evaluate(() => { document.activeElement.blur(); window.__kb(null, 0); });
    await page.click('#gpt-import');
    await page.waitForSelector('#gpt-import-err:not([hidden])');
    assert.ok(/K000000-ZZZZ/.test(await page.textContent('#gpt-import-err')), '長文の回答が処理されない');
    await page.evaluate(() => Sheet.closeAll());
  });

  await step(tag + ' K6. 別のアプリから戻る・画面の回転でも配置が正しい', async () => {
    await page.evaluate(() => openTxForm('exp'));
    await page.waitForFunction(() => Sheet.stack.length === 1);
    await page.focus('.sheet input.inp');
    await page.evaluate(([kb, pan]) => window.__kb(window.innerHeight - kb, pan), [KB, PAN]);
    // 別のアプリへ移動（キーボードは閉じた状態で戻る）
    await page.evaluate(() => { document.activeElement.blur(); window.__kb(null, 0); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(300);
    let w = await page.evaluate(() => { const r = document.querySelector('#sheets > .sheet-wrap').getBoundingClientRect(); return [r.top, r.height, innerHeight]; });
    assert.ok(Math.abs(w[0]) <= 1 && Math.abs(w[1] - w[2]) <= 1, '戻ったときの配置 ' + w);
    await page.setViewportSize({ width: 844, height: 390 }); await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(400);
    w = await page.evaluate(() => { const r = document.querySelector('#sheets > .sheet-wrap').getBoundingClientRect(), f = document.querySelector('.sheet-foot'); return [r.top, r.height, innerHeight, f ? f.getBoundingClientRect().bottom : 0]; });
    assert.ok(Math.abs(w[0]) <= 1 && Math.abs(w[1] - w[2]) <= 1 && w[3] <= w[2] + 1, '横向きの配置 ' + w);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => Sheet.closeAll());
    assert.deepStrictEqual(errors, []);
  });

  await ctx.close();
  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length;
  console.log('\n=== 結果（キーボード表示・モーダル・' + tag + '） ===\n' + pass + '/' + results.length + ' PASS');
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (serverProc) serverProc.kill(); process.exit(1); });
