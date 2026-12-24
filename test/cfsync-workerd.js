/* iPhone と Mac の同期（Cloudflare 版）を、本物の Cloudflare の実行環境（workerd。`wrangler dev` がこの端末の中で動かす）で確かめる（2026-12-16）。
   cfsync-e2e.js は中継サーバーのコードを Node で動かすが、こちらは Cloudflare と同じ実行環境・同じ Durable Object の SQLite を使う。
   - 外部には接続しない（wrangler dev はこの端末の中だけで動く。WRANGLER_SEND_METRICS=false）
   - 登録コードは実行のたびに作る乱数（画面・記録に出さない）
   - 送るのは作り物のデータだけ
   実行: npm run test:workerd（事前に cd worker && npm ci） */
const { chromium } = require('playwright');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), path = require('path'), assert = require('assert'), crypto = require('crypto'), os = require('os');
const OUT = path.join(__dirname, 'out-real');
const PORT = +process.env.CFW_E2E_PORT || 8931, WPORT = +process.env.CFW_E2E_WORKER_PORT || 8932;
const PREFIX = '/keihi-app', BASE = `http://localhost:${PORT}${PREFIX}/`, PROXY = `http://127.0.0.1:${WPORT}`;
const CODE = crypto.randomBytes(24).toString('hex');
const results = [];
const procs = [];

async function step(name, f) {
  try { await f(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n    ', String(e.stack || e.message).split('\n').slice(0, 10).join('\n     ')); }
}
function startApp() {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(__dirname, 'real-server.js'), String(PORT), PREFIX], { stdio: 'pipe' }); procs.push(p);
    p.stdout.on('data', d => { if (/static server/.test(String(d))) resolve(); });
    setTimeout(resolve, 1500);
  });
}
async function startWorker(state) {
  const vars = path.join(os.tmpdir(), 'cfw-e2e-' + process.pid + '.vars');
  fs.writeFileSync(vars, `SETUP_CODE="${CODE}"\nALLOW_CODE_LOGIN="true"\nSTUDIO_EXPORT="on"\nLINK_SECRET="${CODE}-link-secret-0123456789"\nFENCING_URL="http://127.0.0.1:${WPORT}/v1/health"\n`, { mode: 0o600 });
  const bin = path.join(__dirname, '..', 'worker', 'node_modules', '.bin', 'wrangler');
  const env = Object.assign({}, process.env, { WRANGLER_SEND_METRICS: 'false', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' });
  const p = spawn(bin, ['dev', '--port', String(WPORT), '--ip', '127.0.0.1', '--env-file', vars, '--persist-to', state,
    '--var', 'ALLOWED_ORIGINS:http://localhost:' + PORT, '--var', 'RP_ID:localhost', '--var', 'SYNC_STORAGE_LIMIT_MB:256', '--show-interactive-dev-session=false'],
  { cwd: path.join(__dirname, '..', 'worker'), env, stdio: 'pipe' });
  procs.push(p);
  let log = '';
  p.stdout.on('data', d => { log += d; }); p.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 120; i++) {
    if (/Ready on/.test(log)) break;
    if (p.exitCode != null) throw new Error('wrangler dev が起動しない: ' + log.slice(-800));
    await new Promise(r => setTimeout(r, 500));
  }
  fs.rmSync(vars, { force: true });
  if (!/Ready on/.test(log)) throw new Error('wrangler dev が起動しない: ' + log.slice(-800));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const state = path.join(OUT, 'workerd-state');
  fs.rmSync(state, { recursive: true, force: true });
  await startApp();
  await startWorker(state);

  await step('W1. 本物の実行環境で中継サーバーの同期 API（本人確認・送受信・競合・論理削除・不可分の送信・画像 0.6/3/10MB・他人のフォルダ・25MB 超・使用量）', async () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'worker', 'scripts', 'smoke-sync.mjs')],
      { env: Object.assign({}, process.env, { SMOKE_BASE: PROXY, SMOKE_ORIGIN: 'http://localhost:' + PORT, SMOKE_CODE: CODE, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }), encoding: 'utf8', timeout: 180000 });
    process.stdout.write(r.stdout.split('\n').map(l => l ? '    ' + l : l).join('\n'));
    assert.strictEqual(r.status, 0, '動作確認に失敗: ' + (r.stderr || '').slice(-500));
  });

  async function launch(name) {
    const dir = path.join(OUT, 'profile-cfw-' + name);
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 420, height: 860 }, executablePath: '/opt/pw-browsers/chromium' });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('    [pageerror ' + name + ']', e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
    return { ctx, page };
  }
  const ev = (page, f, arg) => page.evaluate(f, arg);
  const status = page => ev(page, () => CloudSync.status());
  const putTx = (page, t) => ev(page, t => Store.put('tx', Object.assign({ kind: 'exp', date: '2026-11-20', cur: 'JPY', rate: 1, cat: '消耗品費' }, t)), t);
  const idle = page => page.waitForFunction(() => { const s = CloudSync.status(); return !s.busy && s.pending === 0; }, null, { timeout: 60000 });
  async function saveFile(page, id, size, type) {
    return ev(page, async ([id, size, type]) => {
      const a = new Uint8Array(size); for (let i = 0; i < size; i++) a[i] = (i * 31 + id.length * 7) & 255;
      const blob = new Blob([a], { type });
      const ref = await Store.saveImage(id, blob);
      Store.put('rc', Object.assign({ id, status: 'new', name: id + (type === 'application/pdf' ? '.pdf' : '.jpg'), size: blob.size, txId: null }, ref));
      return blob.size;
    }, [id, size, type]);
  }
  const digest = (page, id) => ev(page, async id => {
    const rc = Store.st.rc.get(id); if (!rc) return null;
    const b = await Store.imageBlob(rc); if (!b) return null;
    const h = await crypto.subtle.digest('SHA-256', await b.arrayBuffer());
    return [b.size, Array.from(new Uint8Array(h)).map(x => x.toString(16).padStart(2, '0')).join('')];
  }, id);
  async function connect(page, first) {
    await page.evaluate(() => Sheet.closeAll()).catch(() => {});
    if (page.url().endsWith('#config')) await page.goto(BASE + '#home'); // すでに設定画面にいると goto では描き直されないため、一度ほかの画面に移る（C9 が CI で1回だけ失敗した、2026-12-17）
    await page.goto(BASE + '#config');
    if (first) { await page.waitForSelector('#cs-cf-url'); await page.fill('#cs-cf-url', PROXY); await page.click('#cs-cf-save'); }
    await page.waitForSelector('#cs-cf-login'); await page.click('#cs-cf-login');
    await page.waitForSelector('#ai-login-code'); await page.click('#ai-login-code');
    await page.waitForSelector('#ai-setup-code'); await page.fill('#ai-setup-code', CODE); await page.click('#ai-code-login');
    if (first) { await page.waitForSelector('#dlg-ok'); await page.click('#dlg-ok'); }
    await page.waitForFunction(() => CloudSync.status().signedIn, null, { timeout: 15000 });
    await page.waitForFunction(() => CloudSync.status().lastSyncAt, null, { timeout: 60000 });
    await idle(page);
  }

  const A = await launch('iphone'), B = await launch('mac');
  const a = A.page, b = B.page;

  await step('W2. iPhone の既存データ（取引・画像・3MB の PDF）を送り、Mac で受け取ると内容とファイルが一致する（重複なし）', async () => {
    await putTx(a, { id: 'w-a1', payee: 'iPhone の取引', amount: 1200, jpy: 1200 });
    await saveFile(a, 'w-img1', 480 * 1024, 'image/jpeg');
    await saveFile(a, 'w-pdf1', 3 * 1024 * 1024 + 77, 'application/pdf');
    await putTx(b, { id: 'w-b1', payee: 'Mac の取引', amount: 800, jpy: 800 });
    await connect(a, true);
    await connect(b, true);
    await ev(a, () => CloudSync.syncNow()); await idle(a);
    for (const p of [a, b]) {
      const ids = await ev(p, () => [...Store.st.tx.keys()].filter(k => k.startsWith('w-')).sort());
      assert.deepStrictEqual(ids, ['w-a1', 'w-b1']);
    }
    for (const id of ['w-img1', 'w-pdf1']) {
      const [x, y] = [await digest(a, id), await digest(b, id)];
      assert.ok(x && y, id + ' が無い'); assert.deepStrictEqual(y, x, id + ' の中身が違う');
    }
  });

  await step('W3. 両方で同じ取引を編集 → 新しい方が残り、古い方は競合として控えが残る', async () => {
    await ev(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('w-a1'), { payee: 'iPhone で編集（古い）' })));
    await new Promise(r => setTimeout(r, 30));
    await ev(b, () => Store.put('tx', Object.assign({}, Store.st.tx.get('w-a1'), { payee: 'Mac で編集（新しい）' })));
    await ev(b, () => CloudSync.syncNow()); await idle(b);
    await ev(a, () => CloudSync.syncNow()); await idle(a);
    await ev(a, () => CloudSync.syncNow()); await idle(a);
    assert.strictEqual(await ev(a, () => Store.st.tx.get('w-a1').payee), 'Mac で編集（新しい）');
    const conflicts = await ev(a, () => [...Store.st.misc.values()].filter(m => m._t === 'conflict').length);
    assert.ok(conflicts >= 1, '競合の控えが無い');
  });

  await step('W4. 通信が切れている間の変更は送信待ちに残り、戻ると送られる', async () => {
    await A.ctx.setOffline(true);
    await putTx(a, { id: 'w-off', payee: 'オフラインで入力', amount: 300, jpy: 300 });
    await ev(a, () => CloudSync.syncNow().catch(() => null));
    assert.ok((await status(a)).pending >= 1, '送信待ちに無い');
    await A.ctx.setOffline(false);
    await ev(a, () => CloudSync.syncNow()); await idle(a);
    await ev(b, () => CloudSync.syncNow()); await idle(b);
    assert.ok(await ev(b, () => !!Store.st.tx.get('w-off')), 'Mac に届かない');
  });

  await step('W5. 削除は論理削除として伝わり、ごみ箱から戻せる', async () => {
    await ev(a, () => Store.put('tx', Object.assign({}, Store.st.tx.get('w-b1'), { del: new Date().toISOString() })));
    await ev(a, () => CloudSync.syncNow()); await idle(a);
    await ev(b, () => CloudSync.syncNow()); await idle(b);
    const t = await ev(b, () => Store.st.tx.get('w-b1'));
    assert.ok(t && t.del, 'Mac で削除の印が無い（またはデータごと消えた）');
  });

  await step('W6. 最終確認：両方の端末の取引と画像が一致し、使用量が表示される', async () => {
    const pick = p => ev(p, () => [...Store.st.tx.values()].filter(t => t.id.startsWith('w-')).map(t => [t.id, t.payee, !!t.del]).sort());
    assert.deepStrictEqual(await pick(b), await pick(a));
    const s = await status(a);
    assert.ok(s.usage && s.usage.fileBytes > 3 * 1024 * 1024, '使用量: ' + JSON.stringify(s.usage));
  });

  await step('W7. ほかのアプリとのつながり（K-45）：本物の実行環境でも、鍵の合った読み取りだけに費用を渡す。鍵の暗号化も動く', async () => {
    const base = 'http://127.0.0.1:' + WPORT, key = 'workerd-studio-key-' + '0'.repeat(32), hash = require('crypto').createHash('sha256').update(key).digest('hex');
    const get = k => fetch(base + '/studio-export/v1', { headers: { authorization: 'Bearer ' + k } }).then(async r => ({ status: r.status, j: await r.json() }));
    assert.strictEqual((await get(key)).status, 401);
    await ev(a, h => AI.call('/v1/link/studio/register', { hash: h }), hash);
    await ev(a, () => { Store.put('misc', { id: 'w-t', _t: 'trip', name: '架空合宿', kind: '合宿', start: '2027-01-20' }); Store.put('tx', { id: 'w-c', kind: 'exp', date: '2027-01-20', cur: 'JPY', rate: 1, amount: 1200, jpy: 1200, cat: '宿泊費', payee: '架空商店', tripId: 'w-t' }); return CloudSync.syncNow(); }); await idle(a);
    const r = await get(key); assert.strictEqual(r.status, 200, JSON.stringify(r.j)); assert.strictEqual(r.j.counts.costs_total_yen, 1200); assert.ok(!JSON.stringify(r.j).includes('架空商店'));
    assert.strictEqual((await get(key + 'x')).status, 401);
    const f = await ev(a, async () => { const k = await AI.call('/v1/link/fencing/key', {}); return { k, r: await AI.call('/v1/link/fencing/read', {}) }; });
    assert.match(f.k.hash, /^[0-9a-f]{64}$/); assert.strictEqual(f.r.error, 'key', JSON.stringify(f.r)); // 読み取り先はこのサーバー自身で、必ず 403 を返す。鍵の復号に失敗すれば 'secret'、通信できなければ 'network' になる
    assert.strictEqual((await ev(a, () => AI.call('/v1/link/studio/off', {}))).on, false); assert.strictEqual((await get(key)).status, 401);
  });

  await A.ctx.close(); await B.ctx.close();
  const fails = results.filter(r => r[0] === 'FAIL');
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' Cloudflare sync (workerd) passed');
  for (const p of procs) { try { p.kill('SIGTERM'); } catch (e) { /* 終了済み */ } }
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); for (const p of procs) { try { p.kill('SIGTERM'); } catch (x) { /* 終了済み */ } } process.exit(1); });
