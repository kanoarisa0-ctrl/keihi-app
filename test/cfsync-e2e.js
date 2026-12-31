/* iPhone と Mac の同期（Cloudflare 版）の E2E テスト（2026-12-14〜）。
   本物の中継サーバーのコード（worker/src/index.js・guard.js・sync.js）を Node で動かし、Durable Object の SQLite は node:sqlite で代役にする。
   Chromium の別々のプロファイル2つ（= iPhone と Mac）で、実際の画面・保存処理・同期（js/cloud.js）を動かして確かめる。外部には接続しない。
   実行: node test/cfsync-e2e.js（ポートは CFSYNC_E2E_PORT で変更可） */
const { chromium, webkit } = require('playwright');
const WEBKIT = process.env.CF_BROWSER === 'webkit'; // CF_BROWSER=webkit で iPhone 側を Safari と同じエンジン（タッチ・モバイル）で実行。Mac 側は Chromium のまま
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.CFSYNC_E2E_PORT || 8923;
const PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`;
const SETUP = 'cfsync-e2e-setup-code-0123456789';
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
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  process.removeAllListeners('warning'); // node:sqlite の「実験的機能」の警告を出さない
  const { handle } = await import('../worker/src/index.js');
  const { Guard } = await import('../worker/src/guard.js');
  const { syncNs } = await import('../worker/test/sqlite-do.js');
  const env = { SETUP_CODE: SETUP, ALLOW_CODE_LOGIN: 'true', ALLOWED_ORIGINS: 'http://localhost:' + PORT, RP_ID: 'localhost', SYNC_STORAGE_LIMIT_MB: '512' };
  const store = new Map(), g = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
  env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => g.fetch(new Request(u, i)) }) };
  let ns = syncNs(env);
  env.SYNC = ns;
  const S = { down: 0, requests: 0, log: [] };
  const proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    S.requests++; S.log.push(req.method + ' ' + req.url);
    if (S.failPath && req.method === 'PUT' && req.url.includes(S.failPath)) { res.writeHead(503, { 'access-control-allow-origin': req.headers.origin || '*', 'content-type': 'text/html' }); return res.end('<html>Error 1102 Worker exceeded resource limits</html>'); }
    if (S.down && req.method !== 'OPTIONS') { res.writeHead(500, { 'access-control-allow-origin': req.headers.origin || '*', 'content-type': 'application/json' }); return res.end('{"error":"down"}'); }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const r = await handle(new Request('http://localhost' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => proxy.listen(0, r));
  const PROXY = 'http://localhost:' + proxy.address().port;
  const serverRows = () => ns.db.prepare('SELECT kind, id, data, deleted, rev FROM records ORDER BY rev').all();
  // 画像の本体は blob-0〜7 に分けて置かれる。合計の記録は owner の blob_acct
  const serverBlobs = () => [...ns.dbs.entries()].filter(([n]) => n.startsWith('blob-')).flatMap(([, d]) => d.prepare('SELECT path, size FROM blob_meta').all());

  await startServer();
  async function launch(name) {
    const dir = path.join(OUT, 'profile-cfsync-' + name + (WEBKIT ? '-webkit' : ''));
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = WEBKIT && name === 'iphone'
      ? await webkit.launchPersistentContext(dir, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      : await chromium.launchPersistentContext(dir, { viewport: { width: 420, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('    [pageerror ' + name + ']', e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    return { ctx, page };
  }
  const evalp = (page, f, arg) => page.evaluate(f, arg);
  const sync = page => evalp(page, () => CloudSync.syncNow());
  const status = page => evalp(page, () => CloudSync.status());
  const tx = (page, id) => evalp(page, id => Store.st.tx.get(id) || null, id);
  const putTx = (page, t) => evalp(page, t => Store.put('tx', Object.assign({ kind: 'exp', date: '2026-11-20', cur: 'JPY', rate: 1, cat: '消耗品費' }, t)), t);
  async function idle(page) { await page.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && s.pending === 0; }, null, { timeout: 30000 }); }
  async function saveImg(page, id, kind) {
    return evalp(page, async ([id, kind]) => {
      let blob;
      if (kind === 'pdf') blob = new Blob(['%PDF-1.4\n% ' + id + '\n%%EOF\n'], { type: 'application/pdf' });
      else {
        const c = document.createElement('canvas'); c.width = 400; c.height = 300;
        const g2 = c.getContext('2d'); g2.fillStyle = '#fff'; g2.fillRect(0, 0, 400, 300); g2.fillStyle = '#000'; g2.font = '24px sans-serif'; g2.fillText('RECEIPT ' + id + ' 2026-11-20', 10, 150);
        blob = await new Promise(r => c.toBlob(r, 'image/png'));
      }
      const ref = await Store.saveImage(id, blob);
      Store.put('rc', Object.assign({ id, status: 'new', name: id + (kind === 'pdf' ? '.pdf' : '.png'), size: blob.size, txId: null }, ref));
      return blob.size;
    }, [id, kind]);
  }
  /* 設定画面から：同期先（Cloudflare）を保存 → 本人確認（予備の登録コード）→ 送る内容を確認して同期を始める */
  async function connect(page, { first }) {
    await page.evaluate(() => Sheet.closeAll()).catch(() => {});
    if (page.url().endsWith('#config')) await page.goto(BASE + '#home'); // すでに設定画面にいると goto では描き直されないため、一度ほかの画面に移る（C9 が CI で1回だけ失敗した、2026-12-17）
    await page.goto(BASE + '#config');
    if (first) {
      await page.waitForSelector('#cs-cf-url');
      await page.fill('#cs-cf-url', PROXY);
      await page.click('#cs-cf-save');
    }
    await page.waitForSelector('#cs-cf-login');
    await page.click('#cs-cf-login');
    await page.waitForSelector('#ai-login-code');
    await page.click('#ai-login-code');
    await page.waitForSelector('#ai-setup-code');
    await page.fill('#ai-setup-code', SETUP);
    await page.click('#ai-code-login');
    if (first) {
      await page.waitForSelector('#dlg-ok');
      assert.ok(/同期サーバーに送りますか/.test(await page.textContent('.dlg')), '送る前の確認が出ない');
      await page.click('#dlg-ok');
    }
    await page.waitForFunction(() => CloudSync.status().signedIn, null, { timeout: 10000 });
    await page.waitForFunction(() => CloudSync.status().lastSyncAt, null, { timeout: 30000 });
    await idle(page);
  }

  const A = await launch('iphone'), B = await launch('mac');
  const a = A.page, b = B.page;

  await step('C1. 同期を設定していない間は中継サーバーへ一切通信しない', async () => {
    await putTx(a, { id: 'pre-a1', payee: 'iPhone の既存データ', amount: 1000, jpy: 1000 });
    await putTx(a, { id: 'shared1', payee: '両方にある（古い）', amount: 1, jpy: 1, updated: '2026-11-01T00:00:00.000Z' });
    await saveImg(a, 'rc-pre-a', 'png');
    await putTx(b, { id: 'pre-b1', payee: 'Mac の既存データ', amount: 2000, jpy: 2000 });
    await a.waitForTimeout(500);
    assert.strictEqual(S.requests, 0, '未設定なのに通信した: ' + S.log.join(', '));
    assert.strictEqual((await status(a)).configured, false);
  });

  await step('C2. 本人確認しないと同期サーバーは読めない・書けない。別のサイトからは呼べない', async () => {
    let r = await fetch(PROXY + '/v1/sync/pull?after=0', { headers: { origin: 'http://localhost:' + PORT } });
    assert.strictEqual(r.status, 401);
    r = await fetch(PROXY + '/v1/sync/push', { method: 'POST', headers: { origin: 'http://localhost:' + PORT, 'content-type': 'application/json', authorization: 'Bearer forged' }, body: '{"items":[{"kind":"tx","id":"x","data":{}}]}' });
    assert.strictEqual(r.status, 401);
    r = await fetch(PROXY + '/v1/sync/pull?after=0', { headers: { origin: 'https://evil.example' } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(serverRows().length, 0);
  });

  await step('C3. 初回の接続：iPhone → Mac の順。両方の端末のデータを消さずに合わせ、同じデータが2件にならない', async () => {
    await connect(a, { first: true });
    const rows = serverRows();
    assert.ok(rows.some(r => r.id === 'pre-a1') && rows.some(r => r.id === 'rc-pre-a'), 'iPhone のデータが届いていない');
    assert.ok(serverBlobs().some(x => x.path.endsWith('/rc-pre-a')), 'iPhone の画像が届いていない');
    // Mac にも同じ ID の古いデータがある（以前に同じバックアップを復元した場合など）
    const same = await evalp(a, () => { const d = Object.assign({}, Store.st.tx.get('shared1')); delete d._sync; return d; });
    await evalp(b, d => Store.applyRemote('tx', d), same); // 全く同じ内容（同じバックアップから復元した場合と同じ）
    await connect(b, { first: true });
    await sync(a); await idle(a);
    for (const p of [a, b]) {
      const ids = await evalp(p, () => [...Store.st.tx.values()].map(t => t.id));
      for (const id of ['pre-a1', 'pre-b1', 'shared1']) assert.ok(ids.includes(id), id + ' が無い');
      assert.strictEqual(ids.length, new Set(ids).size, '同じ取引が2件ある');
    }
    const n = serverRows().filter(r => r.id === 'shared1').length;
    assert.strictEqual(n, 1, 'サーバーに同じデータが2行ある');
    // 内容が同じデータは競合にしない（設定など、両方の端末で内容が違うものは新しい方を残し、古い方を競合として残すのが正しい）
    assert.strictEqual((await evalp(b, () => CloudSync.conflicts().filter(c => c.rid === 'shared1').length)), 0, '内容が同じなのに競合扱いになった');
  });

  await step('C4. iPhone で撮った画像・PDF が Mac で表示でき、Mac の画像も iPhone に届く（同じ内容）', async () => {
    const sz = await saveImg(a, 'rc-a-img', 'png');
    await saveImg(a, 'rc-a-pdf', 'pdf');
    await saveImg(b, 'rc-b-img', 'png');
    await sync(a); await idle(a); await sync(b); await idle(b); await sync(a); await idle(a);
    const got = await evalp(b, async () => { const b1 = await Store.imageBlob(Store.st.rc.get('rc-a-img')); const p = await Store.imageBlob(Store.st.rc.get('rc-a-pdf')); return { s: b1 && b1.size, pt: p && p.type, cached: !!(await DB.get('images', 'rc-a-img')) }; });
    assert.strictEqual(got.s, sz, 'Mac で画像の大きさが違う'); assert.strictEqual(got.pt, 'application/pdf'); assert.ok(got.cached, '取得した画像が Mac に保存されていない');
    const back = await evalp(a, async () => { const x = await Store.imageBlob(Store.st.rc.get('rc-b-img')); return x && x.size; });
    assert.ok(back > 100, 'Mac の画像が iPhone で見られない');
    // 画像の送信で送り直しのループにならない
    const before = serverBlobs().length;
    await sync(a); await sync(b);
    assert.strictEqual((await status(a)).pending + (await status(b)).pending, 0);
    assert.strictEqual(serverBlobs().length, before);
  });

  await step('C5. 両方で同時に編集 → 新しい方を残し、古い方も競合として保持。古いデータで新しいデータを上書きしない', async () => {
    await putTx(a, { id: 'c1', payee: '競合', amount: 100, jpy: 100 });
    await sync(a); await idle(a); await sync(b); await idle(b);
    await evalp(b, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c1'), { amount: 200, jpy: 200 })));
    await b.waitForTimeout(30);
    await evalp(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('c1'), { amount: 300, jpy: 300 })));
    await sync(b); await idle(b);   // 古い編集が先に届く
    await sync(a); await idle(a); await sync(b); await idle(b);
    assert.strictEqual((await tx(a, 'c1')).amount, 300); assert.strictEqual((await tx(b, 'c1')).amount, 300, '古いデータで上書きされた');
    const all = [...await evalp(a, () => CloudSync.conflicts()), ...await evalp(b, () => CloudSync.conflicts())];
    assert.ok(all.some(c => c.rid === 'c1' && c.groups.some(g => g.alts.some(x => x.v.amount === 200))), '古い方の編集が競合として残っていない');
  });

  await step('C6. 削除は論理削除として伝わる（サーバーの内容は残る）', async () => {
    await putTx(a, { id: 'del1', payee: '削除', amount: 5, jpy: 5 });
    await sync(a); await idle(a);
    await evalp(a, () => Store.softDelete ? Store.softDelete('tx', 'del1') : Store.put('tx', Object.assign({}, Store.st.tx.get('del1'), { del: new Date().toISOString() })));
    await sync(a); await idle(a); await sync(b); await idle(b);
    assert.ok((await tx(b, 'del1')).del, 'Mac で削除になっていない');
    const r = serverRows().find(x => x.id === 'del1');
    assert.ok(r && JSON.parse(r.data).payee === '削除', 'サーバーの内容が消えた');
  });

  await step('C7. オフライン中の変更は送信待ちに残り、再読み込みしても消えず、通信回復後に自動で送信される', async () => {
    await a.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 20000 });
    await A.ctx.setOffline(true);
    await putTx(a, { id: 'off1', payee: 'オフライン1', amount: 11, jpy: 11 });
    await saveImg(a, 'rc-off', 'png');
    await sync(a);
    assert.strictEqual((await status(a)).pending, 2);
    await a.reload({ waitUntil: 'domcontentloaded' });
    await a.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    await a.waitForFunction(() => CloudSync.status().pending === 2, null, { timeout: 10000 });
    await A.ctx.setOffline(false);
    await a.waitForFunction(() => { const s = CloudSync.status(); return s.pending === 0 && !s.busy; }, null, { timeout: 30000 });
    await sync(b); await idle(b);
    assert.ok(await tx(b, 'off1'), 'オフライン中の変更が届いていない');
    assert.ok(serverBlobs().some(x => x.path.endsWith('/rc-off')), 'オフライン中の画像が届いていない');
  });

  await step('C8. サーバーの障害でもアプリは普通に使え、変更は失われず、復旧後に送信される', async () => {
    S.down = 1;
    await putTx(a, { id: 'down1', payee: '障害中', amount: 9, jpy: 9 });
    const st = await sync(a);
    assert.ok(st.lastError && /サーバー/.test(st.lastError), st.lastError);
    assert.ok(st.pending >= 1);
    S.down = 0;
    const st2 = await sync(a);
    assert.strictEqual(st2.lastError, null); assert.strictEqual(st2.pending, 0);
    await sync(b); await idle(b); assert.ok(await tx(b, 'down1'));
  });

  await step('C9. 本人確認の期限切れ・全端末のログアウト：送信待ちは失わず、もう一度本人確認すると送られる', async () => {
    await b.waitForTimeout(6000); // b に残っている「保存の4秒後の同期」を終わらせ、下の確認が画面に戻ったときの同期だけを見るようにする
    await evalp(a, async url => { const c = AI.cfg(); await fetch(url + '/v1/auth/logout-all', { method: 'POST', headers: { authorization: 'Bearer ' + c.session.token, 'content-type': 'application/json' }, body: '{}' }); }, PROXY);
    await putTx(a, { id: 'auth1', payee: '期限切れ中', amount: 3, jpy: 3 });
    const st = await sync(a);
    assert.strictEqual(st.signedIn, false); assert.strictEqual(st.needLogin, true);
    assert.ok(/本人確認/.test(st.lastError || ''), st.lastError);
    assert.strictEqual(st.pending, 1, '送信待ちが失われた');
    await connect(a, { first: false });
    assert.ok(serverRows().some(r => r.id === 'auth1'), '本人確認の後に送られていない');
    // b は次に同期するまでログアウトされたことを知らない（同期の前は待っても変わらない。CI で失敗、2026-12-22）。
    // 画面に戻ったときの自動の同期で気づき、設定画面に「もう一度本人確認」が出ることを、操作なしで確かめる
    assert.strictEqual((await status(b)).signedIn, true);
    await evalp(b, () => { document.dispatchEvent(new Event('visibilitychange')); });
    await b.waitForFunction(() => CloudSync.status().needLogin, null, { timeout: 10000 });
    await b.waitForSelector('#cs-relogin', { timeout: 5000 });
    await connect(b, { first: false });
    assert.ok(await tx(b, 'auth1'));
  });

  await step('C10. 保存容量の上限：内容の同期は続き、画像は端末に残り、上限を上げると自動で送り直す', async () => {
    const used = serverBlobs().reduce((s, x) => s + x.size, 0) + serverRows().reduce((s, x) => s + x.data.length, 0);
    env.SYNC_STORAGE_LIMIT_MB = String((used + 3000) / 1048576); // 画像は上限の手前（10%）で止まり、取引などの内容には余りがある
    await saveImg(a, 'rc-quota', 'png');
    await putTx(a, { id: 'quota-tx', payee: '容量いっぱい', amount: 4, jpy: 4 });
    const st = await sync(a);
    assert.strictEqual(st.lastErrorCode, 'quota', st.lastError);
    assert.ok(serverRows().some(r => r.id === 'quota-tx'), '内容の同期が止まった');
    assert.ok(!(await evalp(a, () => Store.st.rc.get('rc-quota'))).cloud, '送れなかった画像に印が付いた');
    assert.ok(await evalp(a, async () => !!(await DB.get('images', 'rc-quota'))), '端末の画像が失われた');
    env.SYNC_STORAGE_LIMIT_MB = '512';
    const st2 = await sync(a); await idle(a);
    assert.strictEqual(st2.lastError, null, st2.lastError);
    assert.ok(serverBlobs().some(x => x.path.endsWith('/rc-quota')), '画像が送り直されていない');
  });

  await step('C11. 1日の回数の上限（無料枠を超えない）に達しても、データは失わず、エラーを分かりやすく出す', async () => {
    env.SYNC_DAILY_MAX = '1';
    await putTx(a, { id: 'lim1', payee: '上限', amount: 1, jpy: 1 });
    const st = await sync(a);
    assert.ok(/上限/.test(st.lastError || ''), st.lastError);
    assert.ok(st.pending >= 1);
    delete env.SYNC_DAILY_MAX;
    // 日付が変わった扱い（上限の数え直し）は Guard の日付で行う。ここでは上限を戻して再送されることを確かめる
    const gs = await g.core.load(); gs.syncDay = { day: '', n: 0 };
    const st2 = await sync(a); await idle(a);
    assert.strictEqual(st2.lastError, null, st2.lastError);
    assert.ok(serverRows().some(r => r.id === 'lim1'));
  });

  await step('C13. 1つのファイルだけサーバーで失敗し続けても（例：大きな PDF で処理の上限）、ほかの画像と内容の同期は止まらず、そのファイルは後で送り直される', async () => {
    S.failPath = encodeURIComponent('rc-poison');
    await saveImg(a, 'rc-poison', 'pdf');
    await saveImg(a, 'rc-after-poison', 'png');
    await putTx(a, { id: 'after-poison', payee: 'あとの取引', amount: 5, jpy: 5 });
    const st = await sync(a);
    assert.ok(/一部の画像/.test(st.lastError || ''), '案内が出ない: ' + st.lastError);
    assert.ok(serverRows().some(r => r.id === 'after-poison'), '内容の同期が止まった');
    assert.ok(serverBlobs().some(x => x.path.endsWith('/rc-after-poison')), 'ほかの画像が送られていない');
    assert.ok(!serverBlobs().some(x => x.path.endsWith('/rc-poison')));
    assert.ok(await evalp(a, async () => !!(await DB.get('images', 'rc-poison'))), '端末の画像が残っていない');
    S.failPath = null;
    const st2 = await sync(a); await idle(a);
    assert.strictEqual(st2.lastError, null, st2.lastError);
    assert.ok(serverBlobs().some(x => x.path.endsWith('/rc-poison')), '後で送り直されない');
  });

  await step('C14. 暗号化バックアップからの復元と同期：同期中の端末に古いバックアップを戻しても新しい内容を上書きせず、新しい端末にバックアップを戻してから同期しても重複しない', async () => {
    const PW = 'cfsync-backup-pw-123';
    await putTx(a, { id: 'bk1', payee: 'バックアップ時点', amount: 10, jpy: 10 });
    await sync(a); await idle(a);
    const parts = await evalp(a, async pw => {
      const list = [];
      await Backup.create(pw, { onPart: async ({ blob, name }) => { const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); list.push({ name, b64: btoa(bin) }); } });
      return list;
    }, PW);
    await evalp(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('bk1'), { payee: 'バックアップ後に編集' })));
    await sync(a); await idle(a); await sync(b); await idle(b);
    const restoreIn = (page) => evalp(page, async ([files, pw]) => {
      const toFile = f => { const bin = atob(f.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], f.name); };
      const r = await Backup.restore(files.map(toFile), pw); await r.apply(); return true;
    }, [parts, PW]);
    await restoreIn(b);
    await sync(b); await idle(b); await sync(a); await idle(a);
    assert.strictEqual(await evalp(b, () => Store.st.tx.get('bk1').payee), 'バックアップ後に編集', '古いバックアップで上書きされた');
    assert.strictEqual(await evalp(a, () => Store.st.tx.get('bk1').payee), 'バックアップ後に編集');
    // 新しい端末（Mac の買い替えなど）：先にバックアップを戻してから同期を始める
    const C = await launch('newmac'); const c = C.page;
    await restoreIn(c);
    await connect(c, { first: true });
    await sync(c); await idle(c);
    const snap = p => evalp(p, () => [...Store.st.tx.values()].filter(t => !t.del).map(t => t.id + ':' + (t.payee || '')).sort());
    assert.deepStrictEqual(await snap(c), await snap(a), '新しい端末のデータが一致しない');
    assert.strictEqual(await evalp(c, () => Store.st.tx.get('bk1').payee), 'バックアップ後に編集');
    const ids = serverRows().map(r => r.kind + ':' + r.id);
    assert.strictEqual(ids.length, new Set(ids).size, 'サーバーに重複した行がある');
    await C.ctx.close();
  });

  await step('C15. PRIVATE STUDIO 用の書き出し：先に同期するので、もう一方の端末の変更と控えが必ず入る（届いていない費用を 0円にしない）。同期できないときは確認し、やめれば何も作らない', async () => {
    for (const p of [a, b]) await evalp(p, () => { window.__out = []; Store.download = async (n, d) => { window.__out.push(JSON.parse(d)); }; IO.save = async (n, d) => { await Store.download(n, d); return true; }; });
    const run = p => evalp(p, async () => { const r = await StudioExport.run({ type: 'all' }, 'trip'); const j = window.__out[window.__out.length - 1]; return r && Object.fromEntries(j.costs.map(c => [c.id, c.amount_yen])); });
    const outs = p => evalp(p, () => window.__out.length);
    await evalp(a, async () => { Store.put('misc', { id: 'st-trip', _t: 'trip', name: 'テスト大会', kind: '大会', start: '2026-11-20', end: '2026-11-21' }); await Store.flush(); });
    await putTx(a, { id: 'st-1', tripId: 'st-trip', amount: 1000, jpy: 1000 }); await putTx(a, { id: 'st-2', tripId: 'st-trip', amount: 2000, jpy: 2000 }); await evalp(a, () => Store.flush());
    const first = await run(a); assert.deepStrictEqual([first['st-1'], first['st-2']], [1000, 2000]);
    // もう一方の端末は、同期の操作をせずに書き出す
    const other = await run(b); assert.deepStrictEqual([other && other['st-1'], other && other['st-2']], [1000, 2000]);
    await evalp(b, async () => { Store.hardDelete('tx', 'st-2'); await Store.flush(); });
    const del = await run(b); assert.deepStrictEqual([del['st-1'], del['st-2']], [1000, 0]);
    const back = await run(a); assert.deepStrictEqual([back['st-1'], back['st-2']], [1000, 0], '別の端末で削除した費用が古い金額で出た');
    // 同期できないとき
    const n = await outs(b); S.down = 1;
    const p1 = run(b); await b.waitForSelector('.dlg'); assert.ok(/同期できていません/.test(await b.textContent('.dlg'))); await b.click('.dlg .btn:not(#dlg-ok)'); assert.strictEqual(await p1, null); assert.strictEqual(await outs(b), n);
    const p2 = run(b); await b.waitForSelector('.dlg'); await b.click('#dlg-ok'); assert.ok(await p2);
    S.down = 0; await sync(b); await idle(b); await sync(a); await idle(a);
    await evalp(a, async () => { Store.hardDelete('tx', 'st-2'); await Store.flush(); }); await sync(a); await idle(a); // 完全削除は、もう一方の端末ではごみ箱に残る仕様（C12 の比較のため、こちらも消す）
  });

  await step('C16. 設定の合わせ方：バックアップの記録だけがある新しい端末が、カテゴリー・登録カード・学習内容を消さない。両方で設定を変えても項目ごとに残る', async () => {
    await evalp(a, async () => { const S = Store.st.settings; Store.saveSettings({ expCats: S.expCats.concat([{ name: '独自カテゴリー', sport: true }]), cards: [{ id: 'cd1', name: '架空カード', last4: '1234' }], payeeLearned: { x: 1 } }); await Store.flush(); });
    await sync(a); await idle(a);
    const D = await launch('settings-mac'), d = D.page;
    await d.waitForTimeout(30);
    await evalp(d, async () => { Backup.recordSuccess({ parts: 1 }); await Store.flush(); }); // iPhone の設定より新しい、中身のほとんど無い設定
    await connect(d, { first: true }); await sync(d); await idle(d); await sync(a); await idle(a);
    const get = p => evalp(p, () => { const s = Store.st.settings; return { cat: s.expCats.some(c => c.name === '独自カテゴリー'), card: (s.cards || []).map(c => c.id).join(), learn: s.payeeLearned && s.payeeLearned.x, last: !!s.lastBackup }; });
    for (const p of [a, d]) assert.deepStrictEqual(await get(p), { cat: true, card: 'cd1', learn: 1, last: true }, '設定が消えた');
    assert.strictEqual(await evalp(d, () => CloudSync.conflicts().filter(c => c.rid === 'settings').length), 0, '失われた値が無いのに競合扱いになった');
    // 両方で別々の設定を変える → どちらも残る
    await evalp(a, async () => { Store.saveSettings({ cards: Store.st.settings.cards.concat([{ id: 'cd2', name: '架空カード2' }]) }); await Store.flush(); });
    await evalp(d, async () => { Store.saveSettings({ cards: Store.st.settings.cards.concat([{ id: 'cd3', name: '架空カード3' }]), company: '架空の会社' }); await Store.flush(); });
    await sync(a); await idle(a); await sync(d); await idle(d); await sync(a); await idle(a);
    for (const p of [a, d]) assert.deepStrictEqual(await evalp(p, () => [Store.st.settings.cards.map(c => c.id).sort().join(), Store.st.settings.company]), ['cd1,cd2,cd3', '架空の会社']);
    await D.ctx.close();
    // 同じ原因の点検：先にバックアップの記録だけができている新しい端末に、暗号化バックアップを復元しても、設定が入る（反対に、この端末の設定も消えない）
    const PW2 = 'settings-restore-1';
    const bk = p => evalp(p, async pw => { let b64; await Backup.create(pw, { onPart: async ({ blob }) => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); b64 = btoa(s); } }); return b64; }, PW2);
    const rs = (p, b64) => evalp(p, async ([b64, pw]) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); const r = await Backup.restore([new File([u], 'x.keihibackup')], pw); await r.apply(); await Store.flush(); }, [b64, PW2]);
    const R = await launch('restore-mac'), full = await bk(a), cards = p => evalp(p, () => (Store.st.settings.cards || []).map(c => c.id).sort().join() + '/' + Store.st.settings.expCats.some(c => c.name === '独自カテゴリー'));
    await R.page.waitForTimeout(30); const thin = await bk(R.page); // full より新しい、中身のほとんど無い設定
    await rs(R.page, full); assert.strictEqual(await cards(R.page), 'cd1,cd2,cd3/true', '復元で設定が入らない');
    await rs(a, thin); assert.strictEqual(await cards(a), 'cd1,cd2,cd3/true', '復元で設定が消えた');
    await R.ctx.close(); await sync(a); await idle(a);
  });

  await step('C17. 同期の設定をいったん消し、その間に変更してから設定し直しても、変更が失われずに送られる', async () => {
    await putTx(a, { id: 'rs1', payee: '元の内容', amount: 1, jpy: 1 }); await putTx(a, { id: 'rs2', payee: '元の内容', amount: 1, jpy: 1 });
    await sync(a); await idle(a); await sync(b); await idle(b);
    await a.waitForTimeout(1500); const n = S.requests; // 画像の先読みなどが終わってから数える
    await evalp(a, async () => { CloudSync.clearConfig(); for (const id of ['rs1', 'rs2']) Store.put('tx', Object.assign({}, Store.st.tx.get(id), { payee: '停止中に変更' })); await Store.flush(); });
    await a.waitForTimeout(300); assert.strictEqual(S.requests, n, '設定を消したのに通信した');
    await evalp(b, async () => { Store.put('tx', Object.assign({}, Store.st.tx.get('rs2'), { payee: 'もう一方で変更' })); await Store.flush(); }); await sync(b); await idle(b);
    await a.reload({ waitUntil: 'networkidle' }); await a.waitForSelector('#app:not([hidden])');
    await evalp(a, async url => { const s = AI.cfg().session; CloudSync.configure({ type: 'cf', url }); AI.setCfg({ session: s }); await CloudSync.signInCf(); }, PROXY);
    await sync(a); await idle(a); await sync(b); await idle(b);
    assert.strictEqual((await tx(b, 'rs1')).payee, '停止中に変更', '停止中の変更が送られていない');
    const c = await evalp(a, () => CloudSync.conflicts().filter(c => c.rid === 'rs2').map(c => [Store.st.tx.get('rs2').payee, c.groups[0].alts[0].v.payee].sort().join('/')));
    assert.deepStrictEqual(c, ['もう一方で変更/停止中に変更'], '食い違いの一方が黙って消えた');
  });

  await step('C18. Mac で2つのタブを開いていても、片方の変更をもう片方が消さない（設定・取引・受信した内容・送信待ち）', async () => {
    const b2 = await B.ctx.newPage(); await b2.goto(BASE, { waitUntil: 'networkidle' }); await b2.waitForSelector('#app:not([hidden])');
    await evalp(b, async () => { Store.saveSettings({ company: 'タブ1の会社' }); Store.put('tx', { id: 'tab1', kind: 'exp', date: '2026-11-20', cur: 'JPY', rate: 1, amount: 10, jpy: 10, payee: 'タブ1' }); await Store.flush(); });
    await b2.waitForFunction(() => Store.st.tx.has('tab1') && Store.st.settings.company === 'タブ1の会社', null, { timeout: 5000 });
    assert.strictEqual(await evalp(b2, () => CloudSync._outbox.has('tx:tab1')), true, '送信待ちが共有されていない');
    await evalp(b2, async () => { Store.saveSettings({ rates: { USD: 150 } }); await Store.flush(); });
    await b.waitForFunction(() => (Store.st.settings.rates || {}).USD === 150, null, { timeout: 5000 });
    assert.strictEqual(await evalp(b, () => Store.st.settings.company), 'タブ1の会社', '古い設定で上書きされた');
    await sync(b2); await sync(b);
    for (const p of [b, b2]) assert.strictEqual(await evalp(p, () => CloudSync.status().pending), 0);
    await putTx(a, { id: 'tab2', payee: 'iPhone から', amount: 20, jpy: 20 }); await sync(a); await idle(a); await sync(b2);
    await b.waitForFunction(() => Store.st.tx.has('tab2'), null, { timeout: 5000 });
    await Promise.all([sync(b), sync(b2)]);
    assert.strictEqual(serverRows().filter(r => r.id === 'tab1').length, 1);
    await b2.close();
  });

  await step('C19. まだ届いていない画像がある端末のバックアップ：先に取得して全部入れる。取得できなければ「不完全」と知らせ、成功として記録しない', async () => {
    const add = async id => { await saveImg(a, id, 'png'); await sync(a); await idle(a); };
    // 取得しないまま受信した状態を作る（画像の先読みを止める）
    const recvOnly = async id => { S.down = 0; await sync(b); await idle(b); await b.waitForTimeout(500); await evalp(b, id => DB.delete('images', id), id); };
    await add('rc-away1'); await recvOnly('rc-away1');
    const make = async () => {
      await b.goto(BASE + '#export'); await evalp(b, () => { window.__sum = undefined; Store.download = async () => ({ status: 'saved' }); Backup.runCreateUI().then(r => { window.__sum = r; }); });
      await b.waitForSelector('#pwd-1'); await b.fill('#pwd-1', 'cfsync-away-pw-1'); await b.fill('#pwd-2', 'cfsync-away-pw-1'); await b.click('.sheet-foot button:has-text("OK")');
    };
    const before = await evalp(b, () => Backup.status().lastAt);
    await make(); await b.waitForSelector('#bk-done');
    let sum = await evalp(b, () => window.__sum);
    assert.ok(sum && !sum.incomplete, '取得できるのに不完全になった'); assert.ok(await evalp(b, async () => !!(await DB.get('images', 'rc-away1'))), '画像を取得していない');
    const ok = await evalp(b, () => Backup.status().lastAt); assert.notStrictEqual(ok, before);
    await b.click('#bk-done');
    await add('rc-away2'); await recvOnly('rc-away2'); S.down = 1;
    await make(); await b.waitForSelector('#bk-away', { timeout: 30000 }); await b.click('#bk-partial'); await b.waitForSelector('#bk-done');
    sum = await evalp(b, () => window.__sum);
    assert.ok(sum.incomplete && sum.notHere === 1); assert.strictEqual(await evalp(b, () => Backup.status().lastAt), ok, '不完全なバックアップを成功として記録した');
    assert.ok(/届いていない画像 1件/.test(await b.textContent('#bk-progress')));
    await b.click('#bk-done'); S.down = 0;
    await sync(b); await idle(b);
  });

  await step('C20. 領収書のデータだけ届き、画像はまだ撮影した端末にしか無いときも、画像の無いバックアップを「完了」にしない', async () => {
    S.failPath = 'rc-late'; await saveImg(a, 'rc-late', 'png'); await sync(a).catch(() => {});
    await sync(b); await idle(b);
    const s1 = await evalp(b, async () => { const rc = Store.st.rc.get('rc-late'); return { has: !!rc, cloud: !!(rc && rc.cloud), miss: (await CloudSync.missingImages()).map(r => r.id) }; });
    assert.ok(s1.has && !s1.cloud, JSON.stringify(s1)); assert.deepStrictEqual(s1.miss, ['rc-late']);
    const code = await evalp(b, async () => { try { await Backup.create('cfsync-late-pw-1', {}); return 'ok'; } catch (e) { return e.code; } });
    assert.strictEqual(code, 'not_here');
    S.failPath = null; await sync(a); await idle(a); await sync(b); await idle(b);
    await b.waitForFunction(async () => !(await CloudSync.missingImages()).length, null, { timeout: 20000 });
  });

  await step('C21. 受信した内容を端末に保存できなかったとき（容量不足など）：受け取り済みにせず、次の同期で受け取り直す', async () => {
    await putTx(a, { id: 'tx-c21', amount: 2100, payee: '保存失敗の店' }); await sync(a); await idle(a);
    await evalp(b, () => { const put = IDBObjectStore.prototype.put; window.__put = put; IDBObjectStore.prototype.put = function (o, ...x) { const q = put.call(this, o, ...x); if (o && o.id === 'tx-c21') q.addEventListener('success', () => this.transaction.abort()); return q; }; });
    await sync(b);
    const s1 = await evalp(b, () => ({ mem: Store.st.tx.has('tx-c21'), err: !!CloudSync.status().lastError, busy: CloudSync.status().busy }));
    assert.deepStrictEqual(s1, { mem: false, err: true, busy: false });
    await evalp(b, () => { IDBObjectStore.prototype.put = window.__put; });
    await sync(b); await idle(b);
    assert.strictEqual(await evalp(b, async () => ((await DB.get('tx', 'tx-c21')) || {}).amount), 2100);
    assert.strictEqual((await tx(b, 'tx-c21')).amount, 2100);
  });

  await step('C23. 登録端末の管理を同期の欄から開ける（AI の読み取り方法を変えなくてよい）。削除した端末だけが止まり、データは残る', async () => {
    const mode = () => evalp(a, () => AI.cfg().mode); const before = await mode(); assert.notStrictEqual(before, 'api', '読み取り方法が Claude API では確かめられない');
    const count = await evalp(a, () => [Store.st.tx.size, Store.st.rc.size]);
    // なくした端末（パスキーで登録・ログイン中）を中継サーバーに用意する
    const now = Date.now(), tok = 'lost-device-token-0123456789', hash = async t => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))).toString('base64url');
    const gc = g.core; await gc.load(); gc.s.creds.push({ id: 'lostlostlost-1', name: 'なくした iPhone', createdAt: now }, { id: 'keepkeepkeep-1', name: '手元の Mac', createdAt: now });
    gc.s.sessions[await hash(tok)] = { created: now, expires: now + 864e5, via: 'passkey', credId: 'lostlostlost-1' }; await gc.save();
    const pull = () => fetch(PROXY + '/v1/sync/pull?after=0', { headers: { origin: 'http://localhost:' + PORT, authorization: 'Bearer ' + tok } }).then(r => r.status);
    assert.strictEqual(await pull(), 200, 'なくした端末が、削除の前に読めるはず');
    await a.goto(BASE + '#home'); await a.goto(BASE + '#config'); await a.waitForSelector('#cs-devices'); assert.strictEqual(await a.locator('#ai-devices').count(), 0);
    if (process.env.SHOT) await a.locator('#cs-devices').scrollIntoViewIfNeeded().then(() => a.screenshot({ path: process.env.SHOT }));
    await a.click('#cs-devices'); await a.waitForSelector('#ai-device-list .tx-row');
    const row = a.locator('#ai-device-list .tx-row', { hasText: 'なくした iPhone' }); assert.strictEqual(await a.locator('#ai-device-list .tx-row').count(), 2);
    await row.locator('button').click(); await a.waitForSelector('#dlg-ok'); assert.ok(/同期が止まります/.test(await a.textContent('.dlg'))); await a.click('#dlg-ok');
    await row.waitFor({ state: 'detached' }); assert.strictEqual(await a.locator('#ai-device-list .tx-row').count(), 1);
    assert.strictEqual(await pull(), 401, '削除した端末がまだ読める');
    await evalp(a, () => Sheet.closeAll(true)); await sync(a); await idle(a); assert.strictEqual((await status(a)).signedIn, true, '手元の端末まで止まった');
    assert.strictEqual(await mode(), before); assert.deepStrictEqual(await evalp(a, () => [Store.st.tx.size, Store.st.rc.size]), count, 'データが変わった');
    // 通信できないときは一覧を出さずに知らせる（消えたように見せない）
    S.down = 1; await a.click('#cs-devices'); await a.waitForSelector('#ai-device-list .warn-note'); S.down = 0; await evalp(a, () => Sheet.closeAll(true));
  });

  await step('C24. 支援者の個人情報を消すと、同期サーバーともう一方の端末からも消え、金額・枚数・収入の集計は変わらない', async () => {
    const NAME = '架空 応援太郎', MAIL = 'taro@example.invalid';
    await evalp(a, async ([n, m]) => {
      const s = Store.put('misc', { id: 'sup-c24', _t: 'sup', name: n, contact: m, date: '2026-11-20', amount: 20000, tickets: 2, payStatus: 'paid', paidDate: '2026-11-21', memo: n + 'さんからの伝言' }); syncSupportIncome(s);
      Store.put('misc', { id: 'use-c24', _t: 'use', supId: s.id, date: '2026-11-25', count: 1, memo: '練習会 ' + n }); await Store.flush();
      const t = Store.txs().find(t => t.supId === s.id); Store.put('tx', { ...t, payee: '別の名前' }); Store.put('tx', { ...Store.st.tx.get(t.id), payee: n }); await Store.flush(); // 修正履歴にも名前が残っている状態
    }, [NAME, MAIL]);
    await sync(a); await idle(a); await sync(b); await idle(b);
    const all = p => evalp(p, () => JSON.stringify([[...Store.st.tx.values()], [...Store.st.misc.values()]])), srv = () => JSON.stringify(serverRows()), num = p => evalp(p, () => { const l = Store.txs(); return [l.filter(t => t.supId === 'sup-c24').map(t => [t.jpy, t.payStatus]), Calc.ticketState(Store.st.misc.get('sup-c24'), Store.all('use'), '2026-12-01'), l.length]; });
    for (const x of [await all(b), srv()]) assert.ok(x.includes(NAME) && x.includes(MAIL)); const before = await num(a);
    // 連絡先とメモだけ → 名前は残る
    await evalp(a, () => { location.hash = '#tickets'; }); await a.click('[data-id="sup-c24"]'); await a.click('#sup-erase'); await a.click('#spv-ok'); await a.click('#dlg-ok'); await a.waitForFunction(() => Store.st.misc.get('sup-c24').contact === '');
    assert.strictEqual(await evalp(a, () => Store.st.misc.get('sup-c24').name), NAME); await evalp(a, () => Sheet.closeAll(true)); await sync(a); await idle(a); assert.ok(!srv().includes(MAIL) && srv().includes(NAME));
    // ごみ箱に入れた後でも、名前まで消せる
    await evalp(a, () => { Store.trash('misc', 'sup-c24'); location.hash = '#trash'; }); await a.locator('.tx-row', { hasText: NAME }).locator('button', { hasText: '個人情報を消す' }).click(); await a.click('#spv-what [data-v="all"]'); await a.click('#spv-ok'); await a.click('#dlg-ok');
    await a.waitForFunction(() => /匿名の支援者/.test(Store.st.misc.get('sup-c24').name)); await evalp(a, async () => { Sheet.closeAll(true); Store.restore('misc', 'sup-c24'); await Store.flush(); });
    await sync(a); await idle(a); await sync(b); await idle(b); await sync(a); await idle(a);
    for (const [w, x] of [['この端末', await all(a)], ['もう一方の端末', await all(b)], ['サーバー', srv()]]) assert.ok(!x.includes(NAME) && !x.includes(MAIL), w + 'に個人情報が残った');
    assert.deepStrictEqual(await num(a), before); assert.deepStrictEqual(await num(b), before);
  });

  await step('C22. 同期サーバーを作り直したとき（中身も登録も消えた）：つなぎ直すと、両方の端末の内容と画像が新しいサーバーに揃う。重複せず、後から足した端末でも画像が見える', async () => {
    await saveImg(a, 'rc-c22a', 'png'); await saveImg(b, 'rc-c22b', 'pdf'); await putTx(a, { id: 'tx-c22', amount: 2200, payee: '作り直しの店' });
    for (const p of [a, b, a]) { await sync(p); await idle(p); }
    await evalp(b, () => DB.delete('images', 'rc-c22a')); // Mac には無い画像（iPhone にだけある）
    const snap = p => evalp(p, () => ['tx', 'rc'].flatMap(k => [...Store.st[k].values()].map(d => k + d.id + ':' + (d.payee || '') + (d.amount || '') + (d.del ? 'D' : ''))).sort());
    const before = [await snap(a), await snap(b)], uid = await evalp(a, () => JSON.parse(localStorage.getItem('kh_cloud_state')).uid);
    store.clear();
    const g2 = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env), ns2 = syncNs(env);
    env.GUARD = { idFromName: x => x, get: () => ({ fetch: (u, i) => g2.fetch(new Request(u, i)) }) }; env.SYNC = ns2; ns = ns2;
    await sync(a).catch(() => {}); await sync(b).catch(() => {});
    assert.deepStrictEqual([await snap(a), await snap(b)], before, 'サーバーが空になっただけで端末の内容が変わった');
    await connect(b, {}); await connect(a, {}); // 画像を持っていない Mac を先につなぐ
    for (const p of [b, a, b]) { await sync(p); await idle(p); }
    const uid2 = await evalp(a, () => JSON.parse(localStorage.getItem('kh_cloud_state')).uid); assert.notStrictEqual(uid2, uid);
    assert.deepStrictEqual([await snap(a), await snap(b)], before);
    const have = new Set(serverBlobs().map(x => x.path)), want = await evalp(a, async () => { const k = new Set((await DB.getAllKeys('images')).map(String)); return [...Store.st.rc.values()].filter(r => !r.del && k.has(r.id)).map(r => r.id); });
    assert.deepStrictEqual(want.filter(id => !have.has(uid2 + '/' + encodeURIComponent(id))), [], '新しいサーバーに無い画像がある');
    assert.ok(want.includes('rc-c22a') && have.has(uid2 + '/rc-c22b'));
    assert.ok(await evalp(b, async () => { const r = await CloudSync.fetchImage(Store.st.rc.get('rc-c22a')); return !!(r && r.size); }), 'Mac で画像が見えない');
    assert.strictEqual((await status(a)).pending + (await status(b)).pending, 0);
  });

  await step('C12. 最終確認：両方の端末のデータと画像が一致し、欠け・重複が無い。設定画面に同期先と使用量が出る', async () => {
    await sync(a); await idle(a); await sync(b); await idle(b); await sync(a); await idle(a);
    const snap = p => evalp(p, () => [...Store.st.tx.values()].map(t => t.id + ':' + (t.payee || '') + ':' + (t.amount || 0) + ':' + (t.del ? 'D' : '')).sort());
    assert.deepStrictEqual(await snap(a), await snap(b));
    const rcs = p => evalp(p, () => [...Store.st.rc.values()].map(r => r.id).sort());
    assert.deepStrictEqual(await rcs(a), await rcs(b));
    const ids = serverRows().map(r => r.kind + ':' + r.id);
    assert.strictEqual(ids.length, new Set(ids).size, 'サーバーに重複した行がある');
    await b.goto(BASE + '#config'); await b.waitForSelector('#cs-now');
    const txt = await b.textContent('#view');
    assert.ok(/Cloudflare/.test(txt) && /使用量/.test(txt), '同期先・使用量が表示されない');
    // 選んでいない食い違いがある間は「同期済み」と出さない。両方の端末に同じ件数が出て、選び終えると両方とも「同期済み」（K-46）
    const wait = (await status(a)).conflicts; assert.strictEqual((await status(b)).conflicts, wait, '食い違いの件数が端末で違う'); assert.ok(wait > 0);
    assert.strictEqual((await a.textContent('#sync')).trim(), '要確認 ' + wait + '件');
    await evalp(a, async () => { for (const c of CloudSync.conflicts()) await CloudSync.resolveConflict(c.id, Object.fromEntries(c.groups.map(g => [g.id, 'cur']))); });
    await sync(a); await idle(a); await sync(b); await idle(b);
    for (const p of [a, b]) assert.strictEqual((await p.textContent('#sync')).trim(), '同期済み');
  });

  await A.ctx.close(); await B.ctx.close();
  proxy.close(); serverProc.kill();
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' Cloudflare sync E2E passed');
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); try { serverProc && serverProc.kill(); } catch (x) { /* ignore */ } process.exit(1); });
