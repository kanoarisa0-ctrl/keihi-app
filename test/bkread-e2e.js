/* 画像を読み出せないときの暗号化バックアップ（2026-12-21、iPhone で「The I/O read operation failed.」）。
   iPhone の Safari では IndexedDB の画像（Blob）の読み出しが NotReadableError で失敗することがある。
   ここではブラウザの読み出し（Blob.arrayBuffer・FileReader・Response・slice・画像のデコード）を、決まったサイズの Blob だけ失敗させて再現する
   （アプリのコードは模擬しない）。
   確かめること: 黙って除外して成功扱いにしない／端末の画像・記録を削除・変更しない／一時的な失敗は再試行で完全なバックアップ／
   本人が選んだときだけ不完全なバックアップ（代わりの画像を含む）を作り、最終バックアップとして記録しない／復元で元の画像を上書きしない。
   実行: node test/bkread-e2e.js（BKR_BROWSER=webkit で WebKit）。ポートは BKR_E2E_PORT（既定 8890） */
const pw = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert');
const BROWSER = process.env.BKR_BROWSER === 'webkit' ? 'webkit' : 'chromium';
const OUT = path.join(__dirname, 'out-bkread-' + BROWSER);
const PORT = +process.env.BKR_E2E_PORT || (BROWSER === 'webkit' ? 8892 : 8890), PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const PW = 'Backup-Read-1234';
const results = [];
let serverProc, profiles = 0;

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
/* ブラウザの読み出しの失敗を再現する（ページの読み込み前に入れる）。
   __broken: このサイズの Blob はいつも読めない／__flaky: このサイズの Blob は最初の n 回だけ読めない／__undecodable: 画像としても表示できない */
const FAULTS = () => {
  window.__broken = new Set(); window.__flaky = new Map(); window.__undecodable = new Set();
  const marked = new WeakSet();
  const NR = () => new DOMException('The I/O read operation failed.', 'NotReadableError');
  const fails = b => {
    if (!(b instanceof Blob)) return false;
    if (marked.has(b) || window.__broken.has(b.size)) return true;
    const n = window.__flaky.get(b.size);
    if (n > 0) { window.__flaky.set(b.size, n - 1); return true; }
    return false;
  };
  const ab = Blob.prototype.arrayBuffer;
  Blob.prototype.arrayBuffer = function () { return fails(this) ? Promise.reject(NR()) : ab.call(this); };
  const sl = Blob.prototype.slice;
  Blob.prototype.slice = function (...a) { const r = sl.apply(this, a); if (marked.has(this) || window.__broken.has(this.size)) marked.add(r); return r; };
  const ra = FileReader.prototype.readAsArrayBuffer;
  FileReader.prototype.readAsArrayBuffer = function (b) {
    if (!fails(b)) return ra.call(this, b);
    Object.defineProperty(this, 'error', { value: NR(), configurable: true });
    setTimeout(() => { this.dispatchEvent(new ProgressEvent('error')); if (this.onerror) this.onerror(new ProgressEvent('error')); }, 0);
  };
  const R = window.Response;
  window.Response = class extends R {
    constructor(body, init) { if (fails(body)) { super(null, init); this.__bad = true; } else super(body, init); }
    arrayBuffer() { return this.__bad ? Promise.reject(NR()) : super.arrayBuffer(); }
  };
  const cib = window.createImageBitmap;
  window.createImageBitmap = function (b, ...a) { return (b instanceof Blob && window.__undecodable.has(b.size)) ? Promise.reject(NR()) : cib.call(this, b, ...a); };
  const cou = URL.createObjectURL;
  URL.createObjectURL = function (b) { return (b instanceof Blob && window.__undecodable.has(b.size)) ? 'data:image/png;base64,AAAA' : cou.call(URL, b); };
};
async function openApp(browser, hash) {
  // WebKit の一時的な（非永続の）コンテキストは IndexedDB に Blob を保存できないため、端末ごとに永続のプロフィールを使う
  const dir = path.join(OUT, 'profile' + (++profiles));
  const opts = { viewport: { width: 390, height: 844 }, acceptDownloads: true, hasTouch: BROWSER === 'webkit' };
  const ctx = BROWSER === 'webkit' ? await pw.webkit.launchPersistentContext(dir, opts) : await pw.chromium.launchPersistentContext(dir, Object.assign({ executablePath: '/opt/pw-browsers/chromium' }, opts));
  await ctx.addInitScript(FAULTS);
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  await page.goto(BASE + (hash || ''), { waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  return { ctx, page };
}
/* 画像ストアの要約（読み出さずに分かること: キー・サイズ・形式） */
const inventoryFn = async () => {
  const out = {};
  for (const id of await DB.getAllKeys('images')) { const r = await DB.get('images', id); out[id] = { size: r.blob.size, type: r.blob.type, rescued: r.rescued || null }; }
  return { images: out, tx: Store.st.tx.size, rc: Store.st.rc.size };
};
/* データの用意: 読めない画像3枚（描き直せる A・縮小画像だけある B・何も無い C）、一時的に読めない D、正常 E〜H */
const seedFn = async () => {
  const at = i => new Date(Date.UTC(2026, 11, 1 + i, 3)).toISOString();
  const pad = async (blob, size) => new Blob([blob, new Uint8Array(size - blob.size)], { type: 'image/jpeg' }); // JPEG の終端より後ろの余白はデコードに影響しない
  const c = document.createElement('canvas'); c.width = 60; c.height = 40; const g = c.getContext('2d'); g.fillStyle = '#2a6'; g.fillRect(0, 0, 60, 40); g.fillStyle = '#fff'; g.fillRect(10, 10, 20, 10);
  const real = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
  const fake = size => { const u = new Uint8Array(size - 4); for (let o = 0; o < u.length; o += 65536) crypto.getRandomValues(u.subarray(o, Math.min(u.length, o + 65536))); return new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]), u], { type: 'image/jpeg' }); };
  const imgs = { rcA: await pad(real, 70001), rcB: fake(70002), rcC: fake(70003), rcD: await pad(real, 70004), rcE: await pad(real, 70005), rcF: fake(5000), rcG: fake(6000), rcH: new Blob(['%PDF-1.4\n%%EOF\n'], { type: 'application/pdf' }) };
  const payee = { rcA: 'ホテルA', rcB: 'カフェB', rcC: 'タクシーC', rcD: '空港D', rcE: '駅E', rcF: '店F', rcG: '店G', rcH: '会場H' };
  let i = 0;
  for (const [id, blob] of Object.entries(imgs)) {
    await Store.saveImage(id, blob);
    Store.putRaw('tx', { id: 'tx' + id, kind: 'exp', date: '2026-12-1' + i, amount: 1000 + i, cur: 'JPY', rate: 1, jpy: 1000 + i, payee: payee[id], cat: '交通費', burden: 'self', tax: 'review', receiptIds: [id], created: at(i), updated: at(i) });
    Store.putRaw('rc', { id, mime: blob.type, txId: 'tx' + id, created: at(i), updated: at(i) });
    i++;
  }
  // B だけは一覧用の縮小画像がある（本物の小さな JPEG）
  const t = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.5));
  await DB.put('images', { id: 'thumb:rcB', blob: t, mime: 'image/jpeg', size: t.size, thumb: true });
  await Promise.all([...Store.st.tx.keys(), ...Store.st.rc.keys()].map(id => Store.written(id)));
  window.__broken = new Set([70001, 70002, 70003]);
  window.__undecodable = new Set([70002, 70003]);
  return { thumbSize: t.size };
};
const b64 = async blob => { const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(bin); };

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();
  const browser = null; // 端末ごとに openApp で永続のプロフィールを開く
  const src = await openApp(browser, '#export');
  let before, partialFiles = [], seeded, fullB64;

  await step('R1. 読み出せない画像があると、黙って除外せずに止まる（どの領収書かを示す）。端末の画像・記録は変わらず、成功の記録も残さない', async () => {
    seeded = await src.page.evaluate(seedFn);
    before = await src.page.evaluate(inventoryFn);
    assert.strictEqual(Object.keys(before.images).length, 9, JSON.stringify(Object.keys(before.images)));
    const r = await src.page.evaluate(async pw => { try { await Backup.create(pw, {}); return { ok: true }; } catch (e) { return { code: e.code, message: e.message }; } }, PW);
    assert.strictEqual(r.code, 'unreadable', JSON.stringify(r));
    assert.ok(/ホテルA/.test(r.message) && /The I\/O read operation failed/.test(r.message), r.message);
    const st = await src.page.evaluate(() => [Backup.status().lastAt, localStorage.getItem('kh_backup_status'), localStorage.getItem('kh_backup_partial')]);
    assert.deepStrictEqual(st, [null, null, null], '失敗したのに記録が残った');
    assert.deepStrictEqual(await src.page.evaluate(inventoryFn), before, '端末の画像・記録が変わった');
  });

  await step('R2. 画像の読み出しの確認: 読めない3件を領収書の情報と代わりの画像の有無つきで示し、一時的に読めない画像（再試行で読める）は含めない', async () => {
    await src.page.evaluate(() => { window.__flaky = new Map([[70004, 1]]); });
    const r = await src.page.evaluate(() => Backup.checkImages());
    assert.strictEqual(r.total, 8);
    const by = Object.fromEntries(r.unreadable.map(u => [u.id, u]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['rcA', 'rcB', 'rcC']);
    assert.strictEqual(by.rcA.rescue, 'redrawn'); assert.strictEqual(by.rcB.rescue, 'thumb'); assert.strictEqual(by.rcC.rescue, null);
    assert.ok(/タクシーC/.test(by.rcC.label) && /NotReadableError/.test(by.rcC.error), JSON.stringify(by.rcC));
    // 画面からの確認
    await src.page.click('#bk-check');
    await src.page.waitForSelector('#bk-check-close', { timeout: 20000 });
    assert.ok(/3件を読み出せません/.test(await src.page.textContent('#bk-check-progress')));
    assert.strictEqual(await src.page.$$eval('#bk-unreadable li', l => l.length), 3);
    await src.page.click('#bk-check-close');
    assert.deepStrictEqual(await src.page.evaluate(inventoryFn), before);
  });

  await step('R3. 画面から作成: 一覧を示して本人が「除いて作成（不完全）」を選んだときだけ作る。最終バックアップは「まだありません」のまま、不完全なバックアップとして表示', async () => {
    const downloads = [];
    src.page.on('download', d => downloads.push(d));
    // まず「作成しない」: 何も保存せず、記録も残さない
    await src.page.click('#bk-enc-make');
    await src.page.fill('#pwd-1', PW); await src.page.fill('#pwd-2', PW);
    await src.page.click('.sheet-foot button:has-text("OK")');
    await src.page.waitForSelector('#bk-stop', { timeout: 20000 });
    assert.strictEqual(await src.page.$$eval('#bk-unreadable li', l => l.length), 3);
    assert.ok(/ホテルA/.test(await src.page.textContent('#bk-unreadable')));
    await src.page.click('#bk-stop');
    await src.page.waitForFunction(() => /中止/.test((document.querySelector('#bk-progress') || {}).textContent || ''));
    assert.strictEqual(downloads.length, 0);
    assert.strictEqual(await src.page.evaluate(() => localStorage.getItem('kh_backup_partial')), null);
    await src.page.keyboard.press('Escape').catch(() => {});
    await src.page.evaluate(() => { document.querySelectorAll('.sheet-wrap').forEach(e => e.remove()); location.hash = '#home'; });
    await src.page.evaluate(() => { location.hash = '#export'; });
    await src.page.waitForSelector('#bk-enc-make');
    // 次に「除いて作成」
    await src.page.click('#bk-enc-make');
    await src.page.fill('#pwd-1', PW); await src.page.fill('#pwd-2', PW);
    await src.page.click('.sheet-foot button:has-text("OK")');
    await src.page.waitForSelector('#bk-partial', { timeout: 20000 });
    await src.page.click('#bk-partial');
    await src.page.waitForSelector('#bk-done', { timeout: 30000 });
    const msg = await src.page.textContent('#bk-progress');
    assert.ok(/不完全なバックアップを作成しました/.test(msg) && /3件/.test(msg) && /代わりの画像 2件/.test(msg) && /記録は更新していません/.test(msg), msg);
    for (let i = 0; i < 50 && !downloads.length; i++) await src.page.waitForTimeout(100);
    assert.strictEqual(downloads.length, 1);
    const f = path.join(OUT, downloads[0].suggestedFilename()); await downloads[0].saveAs(f); partialFiles.push(f);
    await src.page.click('#bk-done');
    const st = await src.page.evaluate(() => ({ s: Backup.status(), p: JSON.parse(localStorage.getItem('kh_backup_partial')), ok: localStorage.getItem('kh_backup_status') }));
    assert.strictEqual(st.s.lastAt, null, '不完全なのに最終バックアップとして記録した');
    assert.strictEqual(st.s.needed, true); assert.strictEqual(st.ok, null);
    assert.deepStrictEqual(st.p.unreadable.map(u => u.id).sort(), ['rcA', 'rcB', 'rcC']);
    await src.page.evaluate(() => { location.hash = '#home'; });
    await src.page.evaluate(() => { location.hash = '#export'; });
    await src.page.waitForSelector('#bk-partial-row');
    assert.ok(/読み出せない画像 3件を除く/.test(await src.page.textContent('#bk-partial-row')));
    assert.ok(/まだありません/.test(await src.page.textContent('#bk-last')));
    assert.deepStrictEqual(await src.page.evaluate(inventoryFn), before, '端末の画像・記録が変わった');
  });

  await step('R4. 不完全なバックアップを新しい端末で復元: 取引・領収書はすべて、読めた画像は同じ内容、代わりの画像は印を付けて入り、不完全である旨を知らせる', async () => {
    const dst = await openApp(browser);
    const files = partialFiles.map(f => ({ name: path.basename(f), b64: fs.readFileSync(f).toString('base64') }));
    const r = await dst.page.evaluate(async ({ files, pw }) => {
      const toFile = f => { const bin = atob(f.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], f.name); };
      const x = await Backup.restore(files.map(toFile), pw);
      const summary = Backup.summaryText(x.prep), src = x.prep.sourceUnreadable;
      const res = await x.apply();
      await new Promise(r2 => setTimeout(r2, 200));
      return { summary, src, res };
    }, { files, pw: PW });
    assert.strictEqual(r.src, 3);
    assert.ok(/不完全/.test(r.summary) && /3件/.test(r.summary), r.summary);
    assert.ok(!/作成中に削除/.test(r.summary), '読めなかった画像を「作成中に削除」と誤って案内した: ' + r.summary);
    assert.strictEqual(r.res.imagesRescued, 2);
    const inv = await dst.page.evaluate(inventoryFn);
    assert.strictEqual(inv.tx, 8); assert.strictEqual(inv.rc, 8);
    for (const id of ['rcD', 'rcE', 'rcF', 'rcG', 'rcH']) assert.deepStrictEqual(inv.images[id], before.images[id], id);
    assert.strictEqual(inv.images.rcA.rescued, 'redrawn'); assert.strictEqual(inv.images.rcA.type, 'image/jpeg');
    assert.strictEqual(inv.images.rcB.rescued, 'thumb'); assert.strictEqual(inv.images.rcB.size, seeded.thumbSize);
    assert.strictEqual(inv.images.rcC, undefined);
    await dst.ctx.close();
  });

  await step('R5. 元の端末に戻しても、元の画像（読めないもの）を代わりの画像で上書きしない', async () => {
    const files = partialFiles.map(f => ({ name: path.basename(f), b64: fs.readFileSync(f).toString('base64') }));
    const r = await src.page.evaluate(async ({ files, pw }) => {
      const toFile = f => { const bin = atob(f.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], f.name); };
      const x = await Backup.restore(files.map(toFile), pw);
      const images = x.prep.images; const res = await x.apply();
      return { images, res };
    }, { files, pw: PW });
    assert.strictEqual(r.images.add, 0, JSON.stringify(r.images));
    assert.strictEqual(r.res.imagesWritten, 0);
    assert.deepStrictEqual(await src.page.evaluate(inventoryFn), before);
  });
  await src.ctx.close();

  await step('R6. 一時的に読めないだけの画像は、再試行で読み直して完全なバックアップになり、最終バックアップとして記録する', async () => {
    const s = await openApp(browser, '#export');
    await s.page.evaluate(seedFn);
    const r = await s.page.evaluate(async pw => {
      window.__broken = new Set(); window.__undecodable = new Set();
      window.__flaky = new Map([[70001, 2], [70002, 5], [5000, 1]]); // 1回目の読み方では失敗、別の読み方・再試行で読める
      let blob = null;
      const sum = await Backup.create(pw, { onPart: ({ blob: b }) => { blob = b; } });
      return { sum, rec: JSON.parse(localStorage.getItem('kh_backup_status')), partial: localStorage.getItem('kh_backup_partial'), b64: blob ? 1 : 0 };
    }, PW);
    assert.ok(!r.sum.incomplete, JSON.stringify(r.sum));
    assert.strictEqual(r.sum.counts.images, 8);
    assert.ok(r.rec && r.rec.backupId === r.sum.backupId); assert.strictEqual(r.partial, null);
    // 中身の確認: 新しい端末で復元して画像8件がそろう
    fullB64 = await s.page.evaluate(async pw => {
      window.__flaky = new Map();
      let out = null; await Backup.create(pw, { onPart: async ({ blob }) => { const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); out = btoa(bin); } }); return out;
    }, PW);
    const dst = await openApp(browser);
    const n = await dst.page.evaluate(async ({ b, pw }) => {
      const bin = atob(b); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      const x = await Backup.restore([new File([u], 'a.keihibackup')], pw); const res = await x.apply(); return [res.imagesWritten, x.prep.sourceUnreadable];
    }, { b: fullB64, pw: PW });
    assert.deepStrictEqual(n, [8, 0]);
    await dst.ctx.close(); await s.ctx.close();
  });

  await step('R7. 端末の画像が読み出せない・代わりの画像しか無いときは、完全なバックアップからの復元で元の画像に直る（途中で止まらない）', async () => {
    const d = await openApp(browser);
    const r = await d.page.evaluate(async ({ b, pw }) => {
      const bin = atob(b); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      const run = async () => { const x = await Backup.restore([new File([u], 'a.keihibackup')], pw); const images = Object.assign({}, x.prep.images); return { images, res: await x.apply() }; };
      await run();
      await DB.put('images', { id: 'rcA', blob: new Blob(['x'.repeat(300)], { type: 'image/jpeg' }), mime: 'image/jpeg', size: 300, rescued: 'thumb' });
      window.__broken = new Set([5000]); // rcF が読み出せなくなった
      const again = await run();
      window.__broken = new Set();
      const a = await DB.get('images', 'rcA'), f = await DB.get('images', 'rcF');
      return { again, a: [a.blob.size, a.rescued || null], f: f.blob.size, last: await run() };
    }, { b: fullB64, pw: PW });
    assert.strictEqual(r.again.images.replace, 1); assert.strictEqual(r.again.res.imagesWritten, 2, JSON.stringify(r.again));
    assert.deepStrictEqual(r.a, [70001, null]); assert.strictEqual(r.f, 5000);
    assert.strictEqual(r.last.res.imagesWritten, 0, '直った後にもう一度書いた');
    await d.ctx.close();
  });

  await step('R8. 保存の確定に失敗した（容量不足など）とき: 待ち続けずに失敗と分かる。復元では、保存できなかった件数を成功に含めない', async () => {
    const d = await openApp(browser);
    const r = await d.page.evaluate(async ({ b, pw }) => {
      const put = IDBObjectStore.prototype.put;
      const fail = new Set(['zz', 'txrcB']);
      IDBObjectStore.prototype.put = function (o, ...x) { const q = put.call(this, o, ...x); if (o && fail.has(o.id)) q.addEventListener('success', () => this.transaction.abort()); return q; };
      const one = await Promise.race([DB.put('images', { id: 'zz', mime: 'image/jpeg' }).then(() => 'saved', () => 'failed'), new Promise(r2 => setTimeout(() => r2('hang'), 5000))]);
      const bin = atob(b); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      const x = await Backup.restore([new File([u], 'a.keihibackup')], pw); const n = x.prep.plan.add.length + x.prep.plan.update.length;
      const res = await Promise.race([x.apply(), new Promise(r2 => setTimeout(() => r2(null), 20000))]);
      IDBObjectStore.prototype.put = put;
      return { one, n, res, banner: Store.st.error };
    }, { b: fullB64, pw: PW });
    assert.strictEqual(r.one, 'failed');
    assert.ok(r.res, '復元が終わらない'); assert.strictEqual(r.res.failed, 1); assert.strictEqual(r.res.records, r.n - 1); assert.strictEqual(r.res.imagesWritten, 8);
    assert.ok(/保存に失敗しました/.test(r.banner || ''));
    await d.ctx.close();
  });

  serverProc.kill();
  const pass = results.filter(r => r[0] === 'PASS').length, fail = results.filter(r => r[0] === 'FAIL');
  console.log('\n=== 画像を読み出せないときのバックアップ E2E（' + BROWSER + '）結果 ===\n' + pass + '/' + results.length + ' PASS');
  if (fail.length) { fail.forEach(f => console.log(' - ' + f[1] + ': ' + f[2])); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FATAL', e); if (serverProc) serverProc.kill(); process.exit(1); });
