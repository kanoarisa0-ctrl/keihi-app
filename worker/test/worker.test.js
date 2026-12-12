/* 中継サーバーのテスト。本物の Claude API には接続しない（ローカルの偽サーバーで応答を再現）。費用は発生しない。
   パスキーはテスト内のソフトウェア認証器（本物の P-256 鍵と署名）で検証する。
   実行: cd worker && npm test */
import assert from 'node:assert';
import http from 'node:http';
import { webcrypto as crypto } from 'node:crypto';
import { handle } from '../src/index.js';
import { Guard } from '../src/guard.js';
import { b64u } from '../src/webauthn.js';

const ORIGIN = 'https://kanoarisa0-ctrl.github.io', RP_ID = 'kanoarisa0-ctrl.github.io', SETUP = 'setup-code-long-random-1234567890';
let upstreamCalls = [], upstreamReply = null, upstreamDelay = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    upstreamCalls.push({ path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    const r = upstreamReply || { status: 200, body: {} };
    setTimeout(() => { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)); }, upstreamDelay);
  });
});
await new Promise(r => server.listen(0, r));
const BASE = 'http://127.0.0.1:' + server.address().port;

/* Durable Object の代わり（メモリ上のストレージ。本番と同じ Guard クラスを使う） */
function guardNs(env) {
  const store = new Map();
  const obj = new Guard({ storage: { get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); } } }, env);
  return { idFromName: n => n, get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }) };
}
function makeEnv(over) {
  const env = Object.assign({ ANTHROPIC_API_KEY: 'sk-test-not-real', SETUP_CODE: SETUP, MONTHLY_BUDGET_USD: '1', MODEL: 'claude-haiku-5-5', ALLOWED_ORIGINS: ORIGIN, RP_ID, ANTHROPIC_BASE_URL: BASE }, over || {});
  if (!('GUARD' in (over || {}))) env.GUARD = guardNs(env);
  return env;
}
const call = (env, path, opt) => handle(new Request('https://proxy.example' + path, Object.assign({}, opt, { headers: Object.assign({ origin: ORIGIN, 'content-type': 'application/json' }, (opt && opt.headers) || {}) })), env);
const post = (env, path, body, token, headers) => call(env, path, { method: 'POST', body: JSON.stringify(body), headers: Object.assign(token ? { authorization: 'Bearer ' + token } : {}, headers || {}) });

/* ---- ソフトウェア認証器（テスト用パスキー） ---- */
function cbor(v) {
  const head = (mt, n) => n < 24 ? [mt << 5 | n] : n < 256 ? [mt << 5 | 24, n] : [mt << 5 | 25, n >> 8, n & 255];
  if (typeof v === 'number') return Uint8Array.from(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === 'string') { const b = new TextEncoder().encode(v); return Uint8Array.from([...head(3, b.length), ...b]); }
  if (v instanceof Uint8Array) return Uint8Array.from([...head(2, v.length), ...v]);
  if (v instanceof Map) { const parts = [Uint8Array.from(head(5, v.size))]; for (const [k, x] of v) parts.push(cbor(k), cbor(x)); return Uint8Array.from(parts.flatMap(p => [...p])); }
  throw new Error('cbor');
}
const sha = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof b === 'string' ? new TextEncoder().encode(b) : b));
function rawToDer(raw) {
  const int = b => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let v = [...b.slice(i)]; if (v[0] & 0x80) v = [0, ...v]; return [0x02, v.length, ...v]; };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}
async function authenticator(rpId, origin) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const credId = crypto.getRandomValues(new Uint8Array(16)), id = b64u.enc(credId);
  const rpHash = await sha(rpId);
  return {
    id,
    async create(challenge, opts) {
      opts = opts || {};
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, b64u.dec(jwk.x)], [-3, b64u.dec(jwk.y)]]));
      const authData = Uint8Array.from([...rpHash, opts.flags != null ? opts.flags : 0x45, 0, 0, 0, 0, ...new Uint8Array(16), 0, credId.length, ...credId, ...cose]);
      const clientData = JSON.stringify({ type: 'webauthn.create', challenge, origin: opts.origin || origin });
      return { id, rawId: id, type: 'public-key', response: { clientDataJSON: b64u.enc(new TextEncoder().encode(clientData)), attestationObject: b64u.enc(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))) } };
    },
    async get(challenge, opts) {
      opts = opts || {};
      const authData = Uint8Array.from([...rpHash, 0x05, 0, 0, 0, 0]);
      const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge, origin: opts.origin || origin }));
      const data = Uint8Array.from([...authData, ...await sha(clientData)]);
      let sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (opts.key || kp).privateKey, data));
      return { id, rawId: id, type: 'public-key', response: { clientDataJSON: b64u.enc(clientData), authenticatorData: b64u.enc(authData), signature: b64u.enc(rawToDer(sig)), userHandle: null } };
    },
  };
}
async function registerAndLogin(env) {
  const a = await authenticator(RP_ID, ORIGIN);
  const opt = await (await post(env, '/v1/auth/register/options', { setupCode: SETUP })).json();
  const reg = await post(env, '/v1/auth/register/verify', { setupCode: SETUP, credential: await a.create(opt.challenge), name: 'iPhone' });
  const rj = await reg.json();
  assert.strictEqual(reg.status, 200, JSON.stringify(rj));
  return { a, token: rj.token };
}
const item = (label, mime) => ({ label, mime: mime || 'image/jpeg', data: Buffer.from('fake-image-' + label).toString('base64') });
const extractBody = items => ({ items, context: { categories: ['食費', '交通費'], methods: ['現金'], currencies: ['JPY', 'USD'] } });
const okMessage = receipts => ({ status: 200, body: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify({ batch: null, receipts }) }], stop_reason: 'end_turn', usage: { input_tokens: 7000, output_tokens: 1500 } } });
const R1 = { label: 'R1', is_receipt: true, date: '2026-11-30', date_certain: true, total: 980, currency: 'JPY', tax: 89, payee: '見本カフェ', payment_method: 'card', category: '食費', description: 'ランチ', receipt_number: null, invoice_reg_no: null, notes: null };

let n = 0;
const t = async (name, f) => { upstreamCalls = []; upstreamReply = null; upstreamDelay = 0; await f(); n++; console.log('ok  ' + name); };

await t('他のWebページ（許可されていない送信元）からは使えない', async () => {
  const r = await call(makeEnv(), '/v1/status', { headers: { origin: 'https://evil.example' } });
  assert.strictEqual(r.status, 403);
});
await t('ログインしていなければ読み取れない（APIを呼ばない）', async () => {
  for (const tok of [null, 'forged-token']) {
    const r = await post(makeEnv(), '/v1/extract', extractBody([item('R1')]), tok);
    assert.strictEqual(r.status, 401); assert.strictEqual((await r.json()).error, 'login_required');
  }
  assert.strictEqual(upstreamCalls.length, 0);
});
await t('パスキー: 登録コードが必要。正しい登録→Face ID相当の署名でログインでき、セッションで状態確認できる', async () => {
  const env = makeEnv();
  assert.strictEqual((await post(env, '/v1/auth/register/options', { setupCode: 'wrong' })).status, 401);
  const { a } = await registerAndLogin(env);
  const lo = await (await post(env, '/v1/auth/login/options', {})).json();
  assert.deepStrictEqual(lo.allow, [a.id]); assert.strictEqual(lo.rpId, RP_ID);
  const lv = await post(env, '/v1/auth/login/verify', { credential: await a.get(lo.challenge) });
  const { token } = await lv.json();
  assert.strictEqual(lv.status, 200); assert.ok(token && token.length > 30);
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(st.ok, true); assert.strictEqual(st.budgetUsd, 1); assert.strictEqual(st.devices[0].name, 'iPhone');
  assert.ok(!JSON.stringify(st).includes('sk-test-not-real'), 'APIキーが応答に含まれている');
});
await t('パスキー: 別の鍵の署名・別サイト(origin)・使い回したチャレンジは拒否する', async () => {
  const env = makeEnv();
  const { a } = await registerAndLogin(env);
  const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  let lo = await (await post(env, '/v1/auth/login/options', {})).json();
  assert.strictEqual((await post(env, '/v1/auth/login/verify', { credential: await a.get(lo.challenge, { key: other }) })).status, 401, '偽の署名を受け付けた');
  lo = await (await post(env, '/v1/auth/login/options', {})).json();
  assert.strictEqual((await post(env, '/v1/auth/login/verify', { credential: await a.get(lo.challenge, { origin: 'https://evil.example' }) })).status, 401, '別サイトの署名を受け付けた');
  lo = await (await post(env, '/v1/auth/login/options', {})).json();
  const cred = await a.get(lo.challenge);
  assert.strictEqual((await post(env, '/v1/auth/login/verify', { credential: cred })).status, 200);
  assert.strictEqual((await post(env, '/v1/auth/login/verify', { credential: cred })).status, 400, '同じ認証結果の再利用（リプレイ）を受け付けた');
});
await t('登録コードの総当たりは5回失敗でロックされる（正しいコードでも1時間拒否）', async () => {
  const env = makeEnv();
  for (let i = 0; i < 5; i++) assert.strictEqual((await post(env, '/v1/auth/code-login', { setupCode: 'guess' + i })).status, 401);
  const r = await post(env, '/v1/auth/code-login', { setupCode: SETUP });
  assert.strictEqual(r.status, 429); assert.strictEqual((await r.json()).error, 'locked');
});
await t('予備のログイン（登録コード）でもセッションを得られる（パスキーが使えない場合）', async () => {
  const env = makeEnv();
  const r = await post(env, '/v1/auth/code-login', { setupCode: SETUP });
  assert.strictEqual(r.status, 200); assert.ok((await r.json()).token);
});
await t('登録コードは使い捨て: 端末を登録した後は、同じコードで登録も予備ログインもできない（漏えい・再利用対策）', async () => {
  const env = makeEnv();
  await registerAndLogin(env);
  const r1 = await post(env, '/v1/auth/register/options', { setupCode: SETUP });
  assert.strictEqual(r1.status, 403); assert.strictEqual((await r1.json()).error, 'code_used');
  const r2 = await post(env, '/v1/auth/code-login', { setupCode: SETUP });
  assert.strictEqual(r2.status, 403);
  // ALLOW_CODE_LOGIN="true" のときだけ再利用できる
  const env2 = makeEnv({ ALLOW_CODE_LOGIN: 'true' });
  await registerAndLogin(env2);
  assert.strictEqual((await post(env2, '/v1/auth/code-login', { setupCode: SETUP })).status, 200);
});
await t('登録コードを変更すると、古いコードで得た予備ログインのセッションは無効になる', async () => {
  const env = makeEnv();
  const { token } = await (await post(env, '/v1/auth/code-login', { setupCode: SETUP })).json();
  assert.strictEqual((await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).status, 200);
  env.SETUP_CODE = 'rotated-new-setup-code-0987654321';
  assert.strictEqual((await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).status, 401);
});
await t('登録コードの総当たりでロックされても、本人のパスキーでのログインは止まらない', async () => {
  const env = makeEnv();
  const { a } = await registerAndLogin(env);
  for (let i = 0; i < 5; i++) await post(env, '/v1/auth/code-login', { setupCode: 'guess' + i });
  assert.strictEqual((await post(env, '/v1/auth/code-login', { setupCode: 'x' })).status, 429);
  const lo = await (await post(env, '/v1/auth/login/options', {})).json();
  assert.strictEqual((await post(env, '/v1/auth/login/verify', { credential: await a.get(lo.challenge) })).status, 200);
});
await t('端末を失効させると、その端末のパスキーとセッションは使えなくなる', async () => {
  const env = makeEnv();
  const { a, token } = await registerAndLogin(env);
  const list = await (await call(env, '/v1/auth/devices', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(list.devices.length, 1);
  const r = await post(env, '/v1/auth/revoke', { deviceId: list.devices[0].id }, token);
  assert.strictEqual(r.status, 200); assert.strictEqual((await r.json()).devices.length, 0);
  assert.strictEqual((await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).status, 401, '失効した端末のセッションが残っている');
  const lo = await post(env, '/v1/auth/login/options', {});
  assert.strictEqual(lo.status, 400, '失効後もログインできてしまう');
});
await t('すべての端末をログアウトすると、以前のセッションは使えない', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  assert.strictEqual((await post(env, '/v1/auth/logout-all', {}, token)).status, 200);
  assert.strictEqual((await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).status, 401);
});
await t('読み取り: 構造化出力で要求し、結果と実費を返し、利用額を記録する', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  upstreamReply = okMessage([R1]);
  const r = await post(env, '/v1/extract', extractBody([item('R1'), item('R2', 'application/pdf')]), token);
  const j = await r.json();
  assert.strictEqual(r.status, 200, JSON.stringify(j));
  assert.strictEqual(j.receipts[0].total, 980);
  const sent = upstreamCalls[0];
  assert.strictEqual(sent.path, '/v1/messages');
  assert.ok(sent.headers['authorization'] === 'Bearer sk-test-not-real' || sent.headers['x-api-key'] === 'sk-test-not-real');
  assert.strictEqual(sent.body.model, 'claude-haiku-5-5');
  assert.strictEqual(sent.body.output_config.format.type, 'json_schema');
  assert.strictEqual(sent.body.output_config.effort, 'low');
  assert.deepStrictEqual(sent.body.messages[0].content.map(c => c.type), ['text', 'image', 'text', 'document', 'text']);
  const expected = (7000 * 0.10 + 1500 * 0.50) / 1e6;
  assert.ok(Math.abs(j.costUsd - expected) < 1e-6, '実費の計算が違う: ' + j.costUsd);
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.ok(Math.abs(st.spentUsd - expected) < 1e-4); assert.strictEqual(st.monthReceipts, 2); assert.strictEqual(st.reservedUsd, 0);
});
await t('同時に大量の要求が来ても月の上限を超えない（予約方式）', async () => {
  // 上限 0.01ドル。1回の最悪費用（5枚）は約0.0066ドル → 同時に10回送っても通るのは1回だけ
  const env = makeEnv({ MONTHLY_BUDGET_USD: '0.01' });
  const { token } = await registerAndLogin(env);
  upstreamReply = okMessage([R1]); upstreamDelay = 50;
  const body = extractBody([1, 2, 3, 4, 5].map(i => item('R' + i)));
  const rs = await Promise.all(Array.from({ length: 10 }, () => post(env, '/v1/extract', body, token)));
  const codes = rs.map(r => r.status);
  assert.strictEqual(codes.filter(c => c === 200).length, 1, '上限を超えて同時に通った: ' + codes);
  assert.strictEqual(codes.filter(c => c === 402).length, 9);
  assert.strictEqual(upstreamCalls.length, 1, 'APIを呼んだ回数が上限を超えている');
});
await t('API が失敗した（課金されない）場合は予約を取り消し、上限枠を消費しない', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  upstreamReply = { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
  const r = await post(env, '/v1/extract', extractBody([item('R1')]), token);
  assert.strictEqual(r.status, 502); assert.strictEqual((await r.json()).error, 'upstream_auth');
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(st.spentUsd, 0); assert.strictEqual(st.reservedUsd, 0);
});
await t('Anthropic 側の残高不足・月の上限は upstream_billing で返し、上限枠を消費しない', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  const cases = [
    { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } } },
    { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.' } } },
    { status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your API usage limits', details: { error_code: 'enforced_spend_limit_reached' } } } },
    { status: 402, body: { type: 'error', error: { type: 'billing_error', message: 'billing issue' } } },
  ];
  for (const c of cases) {
    upstreamReply = c;
    const r = await post(env, '/v1/extract', extractBody([item('R1')]), token);
    assert.strictEqual(r.status, 402, JSON.stringify(c.body)); assert.strictEqual((await r.json()).error, 'upstream_billing');
  }
  upstreamReply = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Could not process image' } } };
  const r2 = await post(env, '/v1/extract', extractBody([item('R1')]), token);
  assert.strictEqual((await r2.json()).error, 'upstream_bad_request', '画像の問題は課金の停止と区別する');
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(st.spentUsd, 0); assert.strictEqual(st.reservedUsd, 0);
});
await t('設定が欠けていれば使えない（安全側に倒す）', async () => {
  for (const over of [{ GUARD: undefined }, { MONTHLY_BUDGET_USD: '' }, { MODEL: 'unknown-model' }, { ANTHROPIC_API_KEY: '' }, { SETUP_CODE: '' }]) {
    const r = await post(makeEnv(over), '/v1/extract', extractBody([item('R1')]), 'x');
    assert.strictEqual(r.status, 503, JSON.stringify(over));
  }
  assert.strictEqual(upstreamCalls.length, 0);
});
await t('不正な入力（形式・枚数）を拒否する', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  assert.strictEqual((await post(env, '/v1/extract', extractBody([item('R1', 'text/html')]), token)).status, 400);
  assert.strictEqual((await post(env, '/v1/extract', extractBody([1, 2, 3, 4, 5, 6].map(i => item('R' + i))), token)).status, 400);
  assert.strictEqual(upstreamCalls.length, 0);
});

server.close();
console.log('\n' + n + ' worker tests passed');
