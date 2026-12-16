/* 同期サーバーの動作確認（本物の Cloudflare の実行環境＝workerd で動かした中継サーバーに対して行う）。
   使い方:
     SMOKE_BASE=http://127.0.0.1:8787 SMOKE_CODE=<登録コード> node scripts/smoke-sync.mjs
   - 送るのは作り物のデータだけ（実際の取引・領収書は使わない）。ID は smoke_ で始まる
   - 中継サーバーは ALLOW_CODE_LOGIN="true"（登録コードで何度でもログインできる）で動かしておく
   - 登録コード・セッションは画面に出さない
   - 確かめること: 本人確認・送信元の制限、送受信と rev、古い rev での上書きの拒否、1回の送信の不可分性、
     画像（0.6MB・3MB・25MB 超）の保存と取得の一致、他人のフォルダの拒否、使用量、CPU 時間の上限で落ちないか */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const BASE = (process.env.SMOKE_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '');
const ORIGIN = process.env.SMOKE_ORIGIN || 'https://kanoarisa0-ctrl.github.io';
const CODE = process.env.SMOKE_CODE;
if (!CODE) { console.error('SMOKE_CODE（登録コード）を指定してください'); process.exit(2); }

const runId = 'smoke_' + Date.now().toString(36);
let token = null;
const req = async (method, path, { body, headers = {}, origin = ORIGIN, auth = true, raw = false } = {}) => {
  const h = Object.assign({}, headers);
  if (origin) h.origin = origin;
  if (auth && token) h.authorization = 'Bearer ' + token;
  if (body !== undefined && !(body instanceof Uint8Array)) { h['content-type'] = 'application/json'; body = JSON.stringify(body); }
  const t0 = Date.now();
  const r = await fetch(BASE + path, { method, headers: h, body });
  const ms = Date.now() - t0;
  const out = raw ? new Uint8Array(await r.arrayBuffer()) : await r.json().catch(() => null);
  return { status: r.status, body: out, ms, type: r.headers.get('content-type') || '' };
};
const results = [];
async function step(name, fn) {
  try { await fn(); results.push([true, name]); console.log('PASS ' + name); }
  catch (e) { results.push([false, name]); console.log('FAIL ' + name + '\n     ' + (e && e.message || e)); }
}
const rec = (id, extra) => ({ kind: 'tx', id: runId + '_' + id, data: Object.assign({ id: runId + '_' + id, amount: 100, updated: new Date().toISOString() }, extra || {}), deleted: false, client_updated: new Date().toISOString(), device_id: 'smoke-device' });

await step('L1. 稼働確認（/v1/health に同期あり）', async () => {
  const r = await req('GET', '/v1/health', { auth: false });
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.sync, true);
});
await step('L2. 本人確認なし・別のサイトからは同期を使えない', async () => {
  const a = await req('GET', '/v1/sync/me', { auth: false });
  assert.equal(a.status, 401, '本人確認なし: ' + a.status);
  const b = await req('GET', '/v1/sync/me', { auth: false, origin: 'https://evil.example' });
  assert.equal(b.status, 403, '別のサイト: ' + b.status);
  const c = await req('POST', '/v1/auth/code-login', { body: { setupCode: 'wrong-' + crypto.randomUUID() }, auth: false });
  assert.ok(c.status >= 400, '間違った登録コードでログインできてはいけない');
});
let uid = null;
await step('L3. 登録コードでログイン → 利用者ID と使用量', async () => {
  const r = await req('POST', '/v1/auth/code-login', { body: { setupCode: CODE }, auth: false });
  assert.equal(r.status, 200, 'ログイン: ' + r.status + ' ' + JSON.stringify(r.body && r.body.error));
  token = r.body.token; assert.ok(token);
  const me = await req('GET', '/v1/sync/me');
  assert.equal(me.status, 200); uid = me.body.uid; assert.match(uid, /^[\w-]{1,64}$/);
  assert.equal(typeof me.body.usage.limitBytes, 'number');
});
let revs = {};
await step('L4. 送信 → 受信（rev の順・内容が一致）', async () => {
  const items = [rec('a'), rec('b'), rec('c')].map(x => Object.assign(x, { base_rev: null }));
  const p = await req('POST', '/v1/sync/push', { body: { items } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  for (const x of p.body.results) { assert.equal(x.conflict, false, JSON.stringify(x)); revs[x.id] = x.rev; }
  let after = 0, got = [];
  for (;;) { const r = await req('GET', '/v1/sync/pull?after=' + after + '&limit=200'); assert.equal(r.status, 200); got = got.concat(r.body.rows); if (!r.body.rows.length || r.body.rows.length < 200) break; after = r.body.rows[r.body.rows.length - 1].rev; }
  const mine = got.filter(x => x.id.startsWith(runId));
  assert.equal(mine.length, 3);
  for (let i = 1; i < got.length; i++) assert.ok(got[i].rev > got[i - 1].rev, 'rev が増える順');
});
await step('L5. 古い rev での上書きは拒否（競合）・正しい rev なら更新', async () => {
  const id = runId + '_a';
  const stale = await req('POST', '/v1/sync/push', { body: { items: [Object.assign(rec('a', { amount: 1 }), { base_rev: revs[id] - 1 })] } });
  assert.equal(stale.status, 200); assert.equal(stale.body.results[0].conflict, true, JSON.stringify(stale.body.results[0]));
  const ok = await req('POST', '/v1/sync/push', { body: { items: [Object.assign(rec('a', { amount: 200 }), { base_rev: revs[id] })] } });
  assert.equal(ok.body.results[0].conflict, false); assert.ok(ok.body.results[0].rev > revs[id]);
});
await step('L6. 削除は論理削除（行は残る）・消す API は無い', async () => {
  const id = runId + '_b';
  const d = await req('POST', '/v1/sync/push', { body: { items: [Object.assign(rec('b'), { deleted: true, base_rev: revs[id] })] } });
  assert.equal(d.body.results[0].conflict, false);
  const r = await req('GET', '/v1/sync/pull?after=' + revs[id] + '&limit=200');
  const row = r.body.rows.find(x => x.id === id); assert.ok(row && row.deleted === true, '削除の印が付いた行が残る');
  const del = await req('DELETE', '/v1/sync/blob/' + uid + '/x');
  assert.ok(del.status === 404 || del.status === 405, 'DELETE は無い: ' + del.status);
});
await step('L7. 不正な送信は全体を拒否（一部だけ書かれない）', async () => {
  const bad = await req('POST', '/v1/sync/push', { body: { items: [Object.assign(rec('d'), { base_rev: null }), { kind: 'nope', id: '../x', data: {} }] } });
  assert.ok(bad.status >= 400, '不正な送信: ' + bad.status);
  const r = await req('GET', '/v1/sync/pull?after=0&limit=200');
  assert.ok(!r.body.rows.some(x => x.id === runId + '_d'), '前半の行が書かれていない');
});
const blob = n => new Uint8Array(crypto.randomBytes(n));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
for (const [label, size] of [['0.6MB', 600 * 1024], ['3MB（1MB ずつ3つ以上に分割）', 3 * 1024 * 1024 + 123], ['10MB（大きな PDF 相当）', 10 * 1024 * 1024]]) {
  await step('L8. 画像の保存と取得が一致（' + label + '）', async () => {
    const b = blob(size), path = uid + '/' + encodeURIComponent(runId + '_img_' + size);
    const put = await req('PUT', '/v1/sync/blob/' + path, { body: b, headers: { 'content-type': 'image/jpeg' } });
    assert.equal(put.status, 200, 'PUT ' + put.status + ' ' + JSON.stringify(put.body));
    const get = await req('GET', '/v1/sync/blob/' + path, { raw: true });
    assert.equal(get.status, 200); assert.equal(get.body.length, size); assert.equal(sha(get.body), sha(b));
    console.log('     PUT ' + put.ms + 'ms / GET ' + get.ms + 'ms');
  });
}
await step('L9. 同じ画像の送り直しは上書き（使用量が二重にならない）', async () => {
  const before = (await req('GET', '/v1/sync/me')).body.usage;
  const path = uid + '/' + encodeURIComponent(runId + '_img_' + 600 * 1024);
  const put = await req('PUT', '/v1/sync/blob/' + path, { body: blob(600 * 1024), headers: { 'content-type': 'image/jpeg' } });
  assert.equal(put.status, 200);
  const after = (await req('GET', '/v1/sync/me')).body.usage;
  assert.equal(after.files, before.files); assert.equal(after.fileBytes, before.fileBytes);
});
await step('L10. 他人のフォルダ・25MB 超は拒否', async () => {
  const other = await req('PUT', '/v1/sync/blob/someone-else/' + runId, { body: blob(10), headers: { 'content-type': 'image/jpeg' } });
  assert.ok(other.status === 403 || other.status === 400, '他人のフォルダ: ' + other.status);
  const big = await req('PUT', '/v1/sync/blob/' + uid + '/' + runId + '_big', { body: blob(26 * 1024 * 1024), headers: { 'content-type': 'application/pdf' } });
  assert.equal(big.status, 413, '25MB 超: ' + big.status);
});
await step('L11. 使用量が記録されている', async () => {
  const u = (await req('GET', '/v1/sync/me')).body.usage;
  assert.ok(u.records >= 3 && u.files >= 3 && u.fileBytes >= 13 * 1024 * 1024, JSON.stringify(u));
});

const fails = results.filter(x => !x[0]);
console.log('\n' + (results.length - fails.length) + '/' + results.length + ' live sync smoke passed');
process.exit(fails.length ? 1 : 0);
