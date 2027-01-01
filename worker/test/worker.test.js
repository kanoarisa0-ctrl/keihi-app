/* 中継サーバーのテスト。本物の Claude API には接続しない（ローカルの偽サーバーで応答を再現）。費用は発生しない。
   パスキーはテスト内のソフトウェア認証器（本物の P-256 鍵と署名）で検証する。
   実行: cd worker && npm test */
import assert from 'node:assert';
import http from 'node:http';
import { webcrypto as crypto } from 'node:crypto';
import { handle } from '../src/index.js';
import { Guard } from '../src/guard.js';
import { b64u } from '../src/webauthn.js';
import { syncNs, sqliteStorage } from './sqlite-do.js';
import { SyncCore } from '../src/sync.js';
import { LinkCore, sha256 } from '../src/link.js';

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
await t('カード利用明細（画像1ページ・テキスト）を読み取る。費用を予約・確定し、不正な入力は Claude API を呼ばずに拒否する', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  const lines = [{ date: '2026-11-05', post_date: null, payee: 'HOTEL PARIS OPERA', amount_jpy: 24512, fee_jpy: null, foreign_amount: 150, currency: 'EUR', refund: false, card_last4: null }];
  upstreamReply = { status: 200, body: { id: 'msg_s', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ card_last4: '1234', lines }) }], usage: { input_tokens: 4000, output_tokens: 800 } } };
  const r = await post(env, '/v1/extract-statement', { items: [item('P1')], context: { card: '楽天カード' } }, token);
  const j = await r.json();
  assert.strictEqual(r.status, 200, JSON.stringify(j));
  assert.strictEqual(j.statement.kind, 'card_statement'); assert.strictEqual(j.statement.card_last4, '1234'); assert.strictEqual(j.statement.lines[0].amount_jpy, 24512);
  assert.ok(j.costUsd > 0 && j.spentUsd > 0);
  const sent = upstreamCalls[0].body;
  assert.ok(sent.messages[0].content.some(c => c.type === 'image'));
  assert.strictEqual(sent.output_config.format.schema.properties.lines.type, 'array');
  assert.ok(/楽天カード/.test(sent.messages[0].content.at(-1).text));
  // テキストだけ
  const r2 = await post(env, '/v1/extract-statement', { text: '11/05  HOTEL PARIS OPERA  24,512' }, token);
  assert.strictEqual(r2.status, 200);
  assert.ok(/HOTEL PARIS OPERA/.test(upstreamCalls[1].body.messages[0].content.at(-1).text));
  // 不正な入力（空・3ページ・PDF のまま・長すぎるテキスト）は呼ばない
  const n0 = upstreamCalls.length;
  for (const b of [{}, { items: [item('P1'), item('P2'), item('P3')] }, { items: [item('P1', 'application/pdf')] }, { text: 'x'.repeat(40001) }])
    assert.strictEqual((await post(env, '/v1/extract-statement', b, token)).status, 400, JSON.stringify(Object.keys(b)));
  assert.strictEqual(upstreamCalls.length, n0);
  // ログインなし・残高不足
  assert.strictEqual((await post(env, '/v1/extract-statement', { text: 'x' }, '')).status, 401);
  upstreamReply = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } } };
  const r3 = await post(env, '/v1/extract-statement', { text: 'x' }, token);
  assert.strictEqual(r3.status, 402); assert.strictEqual((await r3.json()).error, 'upstream_billing');
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(st.reservedUsd, 0, '予約が残っている');
});
await t('スクリーンショット・領収書の混在（1枚）を読み取る。種類の判別と複数の決済の形式を強制し、2枚以上・ログインなしは Claude API を呼ばない', async () => {
  const env = makeEnv();
  const { token } = await registerAndLogin(env);
  const images = [{ label: 'R1', doc_type: 'payment_history', service: 'alipay', card_last4: null, entries: [
    { date: '2026-11-05', date_certain: true, time: '12:35', payee: '星巴克', payee_alt: ['Starbucks'], amount: 38, currency: 'CNY', amount_jpy: null, fee_jpy: null, card_last4: null, payment_method: 'emoney', service: 'alipay', order_no: null, refund: false, category: null, description: null },
    { date: '2026-11-05', date_certain: true, time: '18:02', payee: '海底捞', payee_alt: [], amount: 256.5, currency: 'CNY', amount_jpy: null, fee_jpy: null, card_last4: null, payment_method: 'emoney', service: 'alipay', order_no: null, refund: false, category: null, description: null }] }];
  upstreamReply = { status: 200, body: { id: 'msg_m', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ batch: null, images }) }], usage: { input_tokens: 5000, output_tokens: 900 } } };
  const n0 = upstreamCalls.length;
  const r = await post(env, '/v1/extract-shots', { items: [item('R1')], context: { categories: ['食費'] } }, token);
  const j = await r.json();
  assert.strictEqual(r.status, 200, JSON.stringify(j));
  assert.strictEqual(j.shots.kind, 'shots'); assert.strictEqual(j.shots.images[0].entries.length, 2);
  assert.ok(j.costUsd > 0 && j.spentUsd > 0);
  const sent = upstreamCalls[n0].body;
  assert.deepStrictEqual(sent.output_config.format.schema.properties.images.items.properties.doc_type.enum, ['paper_receipt', 'e_receipt', 'payment_history', 'card_statement', 'other']);
  assert.ok(/Alipay/.test(sent.messages[0].content.at(-1).text) && /食費/.test(sent.messages[0].content.at(-1).text));
  const n1 = upstreamCalls.length;
  assert.strictEqual((await post(env, '/v1/extract-shots', { items: [item('R1'), item('R2')] }, token)).status, 400);
  assert.strictEqual((await post(env, '/v1/extract-shots', { items: [] }, token)).status, 400);
  assert.strictEqual((await post(env, '/v1/extract-shots', { items: [item('R1')] }, '')).status, 401);
  assert.strictEqual(upstreamCalls.length, n1);
  const st = await (await call(env, '/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(st.reservedUsd, 0, '予約が残っている');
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

/* ---------- iPhone と Mac の同期（src/sync.js、2026-12-14） ---------- */
const getj = async (env, path, token) => { const r = await call(env, path, { method: 'GET', headers: token ? { authorization: 'Bearer ' + token } : {} }); return { status: r.status, j: await r.json().catch(() => null) }; };
const pushIt = async (env, token, items) => { const r = await post(env, '/v1/sync/push', { items }, token); return { status: r.status, j: await r.json() }; };
const putBlob = (env, token, path, bytes, type) => call(env, '/v1/sync/blob/' + path, { method: 'PUT', body: bytes, headers: { authorization: 'Bearer ' + token, 'content-type': type || 'image/jpeg' } });
const syncEnv = over => { const env = makeEnv(over); env.SYNC = syncNs(env); return env; };

await t('同期: 本人確認が無いと読めない・書けない。別のサイトからは呼べない。APIキーが無くても同期は使える', async () => {
  const env = syncEnv({ ANTHROPIC_API_KEY: '' });
  assert.strictEqual((await getj(env, '/v1/sync/pull?after=0')).status, 401);
  assert.strictEqual((await pushIt(env, 'bad-token', [{ kind: 'tx', id: 't1', data: { id: 't1' } }])).status, 401);
  const { token } = await registerAndLogin(env);
  const me = await getj(env, '/v1/sync/me', token);
  assert.strictEqual(me.status, 200); assert.ok(/^[\w-]{10,}$/.test(me.j.uid));
  const other = await handle(new Request('https://proxy.example/v1/sync/pull?after=0', { headers: { origin: 'https://evil.example', authorization: 'Bearer ' + token } }), env);
  assert.strictEqual(other.status, 403);
  // AI 読み取りは API キーが無いので使えない（同期だけが使える）
  assert.strictEqual((await post(env, '/v1/extract', extractBody([item('R1')]), token)).status, 503);
});
await t('同期: rev の順に受信・古い rev では上書きしない・base rev 無しは競合・完全削除の印は内容を残す・行を消す API は無い', async () => {
  const env = syncEnv();
  const { token } = await registerAndLogin(env);
  let r = await pushIt(env, token, [{ kind: 'tx', id: 't1', data: { id: 't1', amount: 1000 }, device_id: 'iphone' }, { kind: 'rc', id: 'r1', data: { id: 'r1' } }]);
  assert.strictEqual(r.status, 200, JSON.stringify(r.j));
  const r1 = r.j.results[0].rev; assert.ok(r1 > 0 && r.j.results[1].rev > r1);
  r = await pushIt(env, token, [{ kind: 'tx', id: 't1', data: { id: 't1', amount: 1200 }, base_rev: r1 }]);
  const r2 = r.j.results[0].rev; assert.ok(!r.j.results[0].conflict && r2 > r1);
  r = await pushIt(env, token, [{ kind: 'tx', id: 't1', data: { id: 't1', amount: 9 }, base_rev: r1 }]);
  assert.ok(r.j.results[0].conflict && r.j.results[0].row.data.amount === 1200, '古い base rev で上書きされた');
  r = await pushIt(env, token, [{ kind: 'tx', id: 't1', data: { id: 't1', amount: 5 } }]);
  assert.ok(r.j.results[0].conflict, 'base rev 無しで既存の行を上書きした');
  r = await pushIt(env, token, [{ kind: 'tx', id: 't1', data: { id: 't1', del: 'x', purged: 'x' }, deleted: true, merge: true, base_rev: r2 }]);
  assert.ok(!r.j.results[0].conflict);
  let p = await getj(env, '/v1/sync/pull?after=0', token);
  const t1 = p.j.rows.find(x => x.id === 't1');
  assert.ok(t1.deleted && t1.data.amount === 1200 && t1.data.purged, '完全削除の印で内容が消えた');
  assert.deepStrictEqual(p.j.rows.map(x => x.rev), [...p.j.rows.map(x => x.rev)].sort((a, b) => a - b));
  p = await getj(env, '/v1/sync/pull?after=' + t1.rev, token); assert.strictEqual(p.j.rows.length, 0);
  // 不正な入力
  assert.strictEqual((await pushIt(env, token, [{ kind: 'zz', id: 'a', data: {} }])).status, 400);
  assert.strictEqual((await pushIt(env, token, [{ kind: 'tx', id: 'a b/../c', data: {} }])).status, 400);
  assert.strictEqual((await pushIt(env, token, Array.from({ length: 101 }, (_, i) => ({ kind: 'tx', id: 'n' + i, data: {} })))).status, 400);
  for (const m of ['DELETE', 'PATCH']) assert.ok((await call(env, '/v1/sync/push', { method: m, headers: { authorization: 'Bearer ' + token } })).status >= 400);
});
await t('同期: 1回の送信は全部書くか何も書かない（途中で失敗しても半端に残らない）', async () => {
  const env = syncEnv();
  const { token } = await registerAndLogin(env);
  const before = (await getj(env, '/v1/sync/pull?after=0', token)).j.rows.length;
  const r = await pushIt(env, token, [{ kind: 'tx', id: 'ok1', data: { id: 'ok1' } }, { kind: 'tx', id: 'ok2', data: { id: 'ok2', big: 'x'.repeat(10) } }, null]);
  assert.strictEqual(r.status, 400);
  assert.strictEqual((await getj(env, '/v1/sync/pull?after=0', token)).j.rows.length, before, '失敗した送信の一部が書き込まれた');
});
await t('同期: 書き込みの途中でストレージの失敗が起きても、その回の送信はすべて取り消される（rev も進まない）', async () => {
  const { storage } = sqliteStorage();
  let inserts = 0, failAt = 0;
  const sql = { exec: (q, ...b) => { if (/^INSERT INTO records/.test(q) && failAt && ++inserts === failAt) throw new Error('disk error (test)'); return storage.sql.exec(q, ...b); } };
  const core = new SyncCore(sql, {}, f => storage.transactionSync(f));
  core.push([{ kind: 'tx', id: 'a', data: { id: 'a' } }]);
  failAt = 2; inserts = 0;
  assert.throws(() => core.push([{ kind: 'tx', id: 'b', data: { id: 'b' } }, { kind: 'tx', id: 'c', data: { id: 'c' } }]));
  assert.deepStrictEqual(core.pull(0).rows.map(r => r.id), ['a'], '途中まで書き込まれた');
  assert.strictEqual(core.get('rev'), 1); assert.strictEqual(core.usage().records, 1);
});
await t('同期: 画像は本人のフォルダだけ。1MB ずつに分けて保存し、同じ内容で取り出せる。容量の上限を超えると止まる', async () => {
  const env = syncEnv({ SYNC_STORAGE_LIMIT_MB: '3' });
  const { token } = await registerAndLogin(env);
  const uid = (await getj(env, '/v1/sync/me', token)).j.uid;
  const big = crypto.getRandomValues(new Uint8Array(65536));
  const img = new Uint8Array(2.5 * 1024 * 1024); for (let i = 0; i < img.length; i += 65536) img.set(big.subarray(0, Math.min(65536, img.length - i)), i);
  let r = await putBlob(env, token, uid + '/rc-1', img);
  assert.strictEqual(r.status, 200, await r.text());
  const g = await call(env, '/v1/sync/blob/' + uid + '/rc-1', { method: 'GET', headers: { authorization: 'Bearer ' + token } });
  const back = new Uint8Array(await g.arrayBuffer());
  assert.strictEqual(g.headers.get('content-type'), 'image/jpeg');
  assert.ok(back.length === img.length && back.every((v, i) => v === img[i]), '取り出した画像が違う');
  assert.strictEqual((await putBlob(env, token, 'someone-else/rc-1', new Uint8Array(10))).status, 403);
  assert.strictEqual((await putBlob(env, token, 'rc-1', new Uint8Array(10))).status, 403);
  assert.strictEqual((await call(env, '/v1/sync/blob/someone-else/rc-1', { method: 'GET', headers: { authorization: 'Bearer ' + token } })).status, 403);
  // 送り直し（同じ場所）は上書きで、容量は二重に数えない
  assert.strictEqual((await putBlob(env, token, uid + '/rc-1', img)).status, 200);
  r = await putBlob(env, token, uid + '/rc-2', new Uint8Array(1024 * 1024));
  assert.strictEqual(r.status, 413); assert.ok(/quota/.test((await r.json()).message));
  const u = (await getj(env, '/v1/sync/me', token)).j.usage;
  assert.strictEqual(u.files, 1); assert.strictEqual(u.fileBytes, img.length);
  assert.strictEqual((await putBlob(env, token, uid + '/rc-3', new Uint8Array(26 * 1024 * 1024))).status, 413);
});
await t('同期: 無料枠を守る1日の回数の上限（超えたら止まる）・ログアウトすると使えない', async () => {
  const env = syncEnv({ SYNC_DAILY_MAX: '3' });
  const { token } = await registerAndLogin(env);
  for (let i = 0; i < 3; i++) assert.strictEqual((await getj(env, '/v1/sync/pull?after=0', token)).status, 200);
  const r = await getj(env, '/v1/sync/pull?after=0', token);
  assert.strictEqual(r.status, 429); assert.strictEqual(r.j.error, 'sync_daily_limit');
  const env2 = syncEnv();
  const l = await registerAndLogin(env2);
  await post(env2, '/v1/auth/logout-all', {}, l.token);
  assert.strictEqual((await getj(env2, '/v1/sync/pull?after=0', l.token)).status, 401);
});

/* ---- ほかのアプリとのつながり（src/link.js、K-47）。データ・鍵はすべて架空 ---- */
const LSEC = 'link-secret-for-test-0123456789abcdef', FURL = 'https://my-fencing.example/finance-export/v1';
const linkEnv = over => syncEnv(Object.assign({ STUDIO_EXPORT: 'on', LINK_SECRET: LSEC, FENCING_URL: FURL }, over || {}));
const studioKey = n => 'studio-test-key-' + String(n).padStart(32, '0');
const ext = async (env, path, o) => { o = o || {}; const r = await handle(new Request('https://proxy.example/studio-export/v1' + (path || ''), { method: o.method || 'GET', body: o.body && JSON.stringify(o.body), headers: Object.assign(o.key ? { authorization: 'Bearer ' + o.key } : {}, o.headers || {}) }), env); return { status: r.status, h: r.headers, j: await r.json().catch(() => null) }; };
const postj = async (env, path, body, token) => { const r = await post(env, path, body, token); return { status: r.status, j: await r.json().catch(() => null) }; };
const cost = (id, event_id, amount_yen, o) => Object.assign({ id, event_id, spent_on: '2027-02-03', category: '交通費', amount_yen }, o || {});
const trip = (id, title) => ({ id, kind: 'camp', title: title || '架空合宿', starts_on: '2027-01-20', ends_on: '2027-01-22', place: '架空市B' });
const noAt = ({ updated_at: _, ...r }) => r;
const revOf = env => env.SYNC.db.prepare("SELECT v FROM meta WHERE k = 'rev'").get()?.v ?? 0;
const putCopy = (env, token, o) => postj(env, '/v1/link/studio/copy', Object.assign({ rev: revOf(env), ver: '9.9.9', events: [], costs: [], hold: [], live: [], merged: [], gone: [], skipped: {}, after: '' }, o), token);
/* 時計を進める（鍵の期限・入れ替え・本人確認のやり直し） */
const at = async (ms, f) => { const real = Date.now; Date.now = () => real() + ms; try { return await f(); } finally { Date.now = real; } };
async function linked(over) { const env = linkEnv(over), { token } = await registerAndLogin(env); assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash: await sha256(studioKey(1)) }, token)).status, 200); return { env, token }; }

await t('つながり: 設定が無ければ受け口もアプリ用の入口も閉じていて、同期の応答も変わらない（写しは作られない）', async () => {
  const env = syncEnv(), { token } = await registerAndLogin(env);
  assert.strictEqual((await ext(env, '', { key: studioKey(1) })).status, 404);
  assert.strictEqual((await getj(env, '/v1/link/status', token)).status, 404);
  assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash: 'a'.repeat(64) }, token)).status, 404);
  assert.deepStrictEqual(Object.keys((await getj(env, '/v1/sync/pull?after=0', token)).j), ['rows']);
  assert.ok(!env.SYNC.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'link_%'").all().length, '表が作られた');
  // MY FENCING 側は、暗号化用の秘密が短い・住所が https でないときも閉じたまま
  { const e = linkEnv({ STUDIO_EXPORT: 'off', FENCING_URL: '' }); assert.strictEqual((await ext(e, '', { key: studioKey(1) })).status, 404); } // wrangler.toml の初めの値
  for (const o of [{ LINK_SECRET: 'short' }, { FENCING_URL: 'http://my-fencing.example/x' }, { FENCING_URL: '' }]) { const e = linkEnv(Object.assign({ STUDIO_EXPORT: '' }, o)), l = await registerAndLogin(e); assert.strictEqual((await postj(e, '/v1/link/fencing/key', {}, l.token)).status, 404); }
  // 受け口は開いているが、照合用の値の登録がまだ → 誰も読めず、写しも受け付けない
  const e2 = linkEnv(), l2 = await registerAndLogin(e2);
  assert.strictEqual((await ext(e2, '', { key: studioKey(1) })).status, 401);
  assert.strictEqual((await putCopy(e2, l2.token, {})).status, 409);
  assert.ok(!('link' in (await getj(e2, '/v1/sync/pull?after=0', l2.token)).j));
});
await t('つながり: 照合用の値を登録できるのは、直前に本人確認をした本人だけ', async () => {
  const env = linkEnv(), hash = await sha256(studioKey(1));
  assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash })).status, 401, 'ログインなしで登録できた');
  assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash }, 'x'.repeat(43))).status, 401);
  const { token, a } = await registerAndLogin(env);
  // PRIVATE STUDIO の鍵では、アプリ用の入口（登録・切る・同期）を使えない
  await postj(env, '/v1/link/studio/register', { hash }, token);
  for (const p of ['/v1/link/studio/register', '/v1/link/studio/off', '/v1/link/studio/copy']) assert.strictEqual((await postj(env, p, { hash: 'b'.repeat(64) }, studioKey(1))).status, 401);
  assert.strictEqual((await getj(env, '/v1/sync/pull?after=0', studioKey(1))).status, 401);
  // 10分を過ぎたログインでは、もう一度本人確認を求める。やり直せば登録できる
  await at(11 * 60000, async () => {
    const r = await postj(env, '/v1/link/studio/register', { hash: await sha256(studioKey(2)) }, token);
    assert.strictEqual(r.status, 403); assert.strictEqual(r.j.error, 'reauth_required');
    assert.strictEqual((await getj(env, '/v1/sync/pull?after=0', token)).status, 200, '同期まで止まった');
    const o = await (await post(env, '/v1/auth/login/options', {})).json(), l = await (await post(env, '/v1/auth/login/verify', { credential: await a.get(o.challenge) })).json();
    assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash: await sha256(studioKey(2)) }, l.token)).status, 200);
  });
  for (const h of ['', 'abc', 'g'.repeat(64), studioKey(1)]) assert.strictEqual((await postj(env, '/v1/link/studio/register', { hash: h }, token)).status, 400);
});
await t('つながり: 鍵なし・別の鍵・書き込み・ブラウザからの呼び出しは断る。許可（CORS）も付けない', async () => {
  const { env, token } = await linked();
  await putCopy(env, token, { events: [trip('t1')], costs: [cost('c1', 't1', 5000)], live: ['t1'] });
  const ok = await ext(env, '', { key: studioKey(1) }); assert.strictEqual(ok.status, 200, JSON.stringify(ok.j)); assert.strictEqual(ok.h.get('access-control-allow-origin'), null); assert.strictEqual(ok.h.get('cache-control'), 'no-store');
  for (const key of [null, studioKey(9), 'short', token, await sha256(studioKey(1))]) { const r = await ext(env, '', { key }); assert.strictEqual(r.status, 401); assert.ok(!JSON.stringify(r.j).includes('5000')); }
  assert.strictEqual((await ext(env, '', { key: studioKey(1), headers: { origin: ORIGIN } })).status, 403);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.strictEqual((await ext(env, '', { key: studioKey(1), method, body: { costs: [] } })).status, 405);
  for (const p of ['/costs', '/../sync/pull', '/receipt/x']) assert.ok([401, 403, 404].includes((await ext(env, p, { key: studioKey(1) })).status));
});
await t('つながり: 鍵の入れ替え。新しい鍵が初めて使われるか1日たつと前の鍵は使えない。切ると両方すぐ止まる。使い回しと期限切れも断る', async () => {
  const { env, token } = await linked(), get = n => ext(env, '', { key: studioKey(n) }).then(r => (r.status === 200 ? 'ok' : r.j.error)), reg = async n => (await postj(env, '/v1/link/studio/register', { hash: await sha256(studioKey(n)) }, token)).status;
  await putCopy(env, token, { events: [trip('t1')], costs: [cost('c1', 't1', 5000)], live: ['t1'] });
  assert.strictEqual(await reg(2), 200);
  assert.strictEqual(await get(1), 'ok', '入れ替えの間に読み取りが止まった');
  assert.strictEqual((await getj(env, '/v1/link/status', token)).j.studio.switching, true);
  assert.strictEqual(await get(2), 'ok'); assert.strictEqual(await get(1), 'key_invalid', '新しい鍵を使った後も前の鍵が使えた');
  assert.strictEqual(await reg(1), 409, '前に使った鍵を登録できた');
  assert.strictEqual(await reg(3), 200);
  await at(25 * 3600000, async () => { assert.strictEqual(await get(2), 'key_invalid', '1日たっても前の鍵が使えた'); assert.strictEqual(await get(3), 'ok'); });
  assert.strictEqual(await reg(4), 200);
  assert.strictEqual((await postj(env, '/v1/link/studio/off', {}, token)).status, 200);
  assert.strictEqual(await get(3), 'key_invalid'); assert.strictEqual(await get(4), 'key_invalid');
  assert.strictEqual(await reg(5), 200); assert.strictEqual(await get(5), 'no_copy');
  await at(366 * 86400000, async () => assert.strictEqual(await get(5), 'key_expired'));
  assert.ok(!env.SYNC.db.prepare('SELECT v FROM link_kv').all().some(r => r.v.includes('studio-test-key')), '鍵そのものが保存された');
});
await t('つながり: 渡すのは決めた項目だけ。件数・合計・中身の番号。同じ内容なら番号も書き出し日時も同じ', async () => {
  const { env, token } = await linked();
  await postj(env, '/v1/sync/push', { items: [{ kind: 'tx', id: 'secret-tx', data: { id: 'secret-tx', payee: '架空商店', memo: 'ひみつのメモ', amount: 999 }, base_rev: null }] }, token);
  assert.strictEqual((await putCopy(env, token, { rev: 0, costs: [] })).status, 409, '同期が済んでいない端末の写しを受け付けた');
  const body = { events: [Object.assign(trip('t1'), { memo: 'ひみつのメモ' })], costs: [cost('c2', 'f1', 0), cost('c1', 't1', 5000, { payee: '架空商店', card: '1234' })], live: ['t1'], skipped: { rate_missing: 2, x: '架空商店' }, income: 1 };
  assert.strictEqual((await putCopy(env, token, body)).status, 200);
  const a = (await ext(env, '', { key: studioKey(1) })).j;
  assert.ok(!/架空商店|ひみつ|1234|secret-tx|income/.test(JSON.stringify(a).replace(/"[0-9a-f]{32}"|"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '""')), JSON.stringify(a));
  assert.deepStrictEqual(Object.keys(a).sort(), ['costs', 'counts', 'data_as_of', 'events', 'exported_at', 'format', 'not_exported', 'on_hold', 'removed', 'snapshot_id', 'source']); assert.deepStrictEqual(a.on_hold, []);
  assert.deepStrictEqual(a.counts, { events: 1, trips: 0, costs: 2, costs_total_yen: 5000, removed: 0 });
  assert.deepStrictEqual(noAt(a.costs[0]), cost('c1', 't1', 5000)); assert.ok([...a.costs, ...a.events].every(x => !isNaN(Date.parse(x.updated_at))), '変更日時の無い行がある'); assert.deepStrictEqual(a.not_exported, { count: 2, reasons: { rate_missing: 2 } });
  await at(3600000, async () => {
    await putCopy(env, token, Object.assign({}, body, { costs: [...body.costs].reverse() }));
    const b = (await ext(env, '', { key: studioKey(1) })).j;
    assert.strictEqual(b.snapshot_id, a.snapshot_id); assert.strictEqual(b.exported_at, a.exported_at, '読まれた時刻になっている'); assert.ok(b.data_as_of > a.data_as_of);
  });
  // 形の違う写しは、全体を断って前の内容を残す
  for (const c of [cost('c1', 't1', -1), cost('c1', 't1', 1.5), cost('c1', '#free', 1), cost('c1', 't1', 1, { spent_on: '2027/2/3' })]) assert.strictEqual((await putCopy(env, token, { costs: [c] })).status, 400);
  assert.strictEqual((await putCopy(env, token, { costs: [cost('c1', 't1', 1), cost('c1', 't1', 2)] })).status, 400);
  assert.strictEqual((await ext(env, '', { key: studioKey(1) })).j.counts.costs_total_yen, 5000);
});
await t('つながり: 一度読まれた費用が無くなれば0円で渡し続ける。未確定に戻った費用は前の金額のまま。まとめた遠征は merged', async () => {
  const { env, token } = await linked(), get = async () => (await ext(env, '', { key: studioKey(1) })).j, amt = j => Object.fromEntries(j.costs.map(c => [c.id, c.event_id + ':' + c.amount_yen]));
  // 読まれる前に消えた費用（x）は、取り込み先が知らないので渡さない
  await putCopy(env, token, { events: [trip('t1')], costs: [cost('x', 't1', 1)], live: ['t1'] });
  await putCopy(env, token, { events: [trip('t1'), trip('t2')], costs: [cost('a', 't1', 100), cost('b', 't1', 200), cost('c', 't2', 300)], live: ['t1', 't2'], hold: [{ id: 'n' }, { id: 'led', last: { event_id: 't1', spent_on: '2026-12-01', category: '宿泊費', amount_yen: 70 } }] });
  let j = await get(); assert.deepStrictEqual(amt(j), { a: 't1:100', b: 't1:200', c: 't2:300', led: 't1:70' }); const first = j.exported_at;
  // a は削除・b は円換算が未確定に戻った・t2 は大会 f2 にまとめた（費用は同じ ID で大会へ）
  const next = { events: [trip('t1')], costs: [cost('c', 'f2', 300)], live: ['t1'], merged: [{ id: 't2', into: 'f2' }], hold: [{ id: 'b' }, { id: 'led' }] };
  await at(60000, () => putCopy(env, token, next)); j = await get();
  assert.deepStrictEqual(amt(j), { a: 't1:0', b: 't1:200', c: 'f2:300', led: 't1:70' }); assert.ok(j.exported_at > first);
  assert.deepStrictEqual(j.removed.map(({ at: _, ...r }) => r), [{ id: 't2', reason: 'merged', merged_into: 'f2' }]); assert.deepStrictEqual(j.events.map(e => e.id), ['t1']);
  const snap = j.snapshot_id;
  await at(120000, () => putCopy(env, token, next)); j = await get(); assert.strictEqual(j.snapshot_id, snap, '0円の行が消えた・取り消しの日時が変わった');
  // 遠征 t1 を削除 → removed は deleted。費用は0円。戻せば元に戻る
  await at(180000, () => putCopy(env, token, { costs: [cost('c', 'f2', 300)], merged: next.merged })); j = await get();
  assert.deepStrictEqual(amt(j), { a: 't1:0', b: 't1:0', c: 'f2:300', led: 't1:0' }); assert.deepStrictEqual(j.removed.map(r => r.id + ':' + r.reason), ['t1:deleted', 't2:merged']);
  await at(240000, () => putCopy(env, token, { events: [trip('t1')], costs: [cost('a', 't1', 100), cost('c', 'f3', 300)], live: ['t1'], merged: [{ id: 't2', into: 'f3' }] })); j = await get();
  assert.strictEqual(amt(j).a, 't1:100'); assert.deepStrictEqual(j.removed.map(r => r.id + ':' + r.merged_into), ['t2:f3']);
  // 費用がすべて外れただけの遠征は「取り消し」にしない
  await at(300000, () => putCopy(env, token, { costs: [cost('c', 'f3', 300)], live: ['t1'], merged: [{ id: 't2', into: 'f3' }] })); j = await get();
  assert.ok(j.events.some(e => e.id === 't1') && !j.removed.some(r => r.id === 't1'));
  // つなぎ直しても、前に渡した費用の0円は忘れない
  await postj(env, '/v1/link/studio/off', {}, token); await postj(env, '/v1/link/studio/register', { hash: await sha256(studioKey(2)) }, token);
  await at(360000, () => putCopy(env, token, { live: ['t1'] }));
  assert.strictEqual(amt((await ext(env, '', { key: studioKey(2) })).j).c, 'f3:0');
});
await t('つながり: 予備のファイルの方が新しければ、写しの書き出し日時はそれより後にならない・次の写しは必ず後になる', async () => {
  const { env, token } = await linked(), t0 = Date.now();
  await putCopy(env, token, { costs: [cost('a', 'f1', 100)] });
  const old = (await ext(env, '', { key: studioKey(1) })).j.exported_at, file = new Date(t0 + 60000).toISOString();
  await at(3600000, async () => assert.ok((await ext(env, '', { key: studioKey(1) })).j.exported_at === old && old < file));
  await putCopy(env, token, { costs: [cost('a', 'f1', 200)], after: file }); assert.ok((await ext(env, '', { key: studioKey(1) })).j.exported_at > file);
  await putCopy(env, token, { costs: [cost('a', 'f1', 300)], after: '2099-01-01T00:00:00Z' }); assert.ok((await ext(env, '', { key: studioKey(1) })).j.exported_at < new Date(Date.now() + 6 * 60000).toISOString(), '遠い未来の日時を付けた');
});
await t('つながり: 行ごとの変更日時。最後に保存した日時をそのまま使い、内容が変われば必ず進み、戻らない。時計のずれは5分まで', async () => {
  const { storage } = sqliteStorage(), T0 = Date.parse('2027-01-01T00:00:00Z'), iso = m => new Date(T0 + m * 60000).toISOString(); let now = T0, rev = 0;
  const core = new LinkCore(storage.sql, () => now), hash = await sha256(studioKey(1)); core.register(hash);
  const go = async (m, o) => { now = T0 + m * 60000; rev++; await core.put(Object.assign({ rev, events: [], costs: [] }, o), rev); return Object.fromEntries(core.read(hash).costs.map(c => [c.id, c.amount_yen + '@' + (Date.parse(c.updated_at) - T0) / 60000])); }, c = (id, y, m) => cost(id, 'f1', y, m == null ? {} : { updated_at: iso(m) });
  assert.deepStrictEqual(await go(10, { costs: [c('a', 1, 3), c('b', 1, 14), c('x', 1, 60), c('n', 1)] }), { a: '1@3', b: '1@14', x: '1@10', n: '1@10' }, '読まれた・届いた時刻になっている');
  const snap = core.get('copy').snapshot_id, exp = core.get('copy').exported_at;
  // メモだけの保存は日時だけ進み、番号と書き出し日時は同じ。日時の無い行は最初に見た時刻のまま
  assert.deepStrictEqual(await go(20, { costs: [c('a', 1, 18), c('b', 1, 14), c('x', 1, 60), c('n', 1)] }), { a: '1@18', b: '1@14', x: '1@20', n: '1@10' });
  assert.deepStrictEqual([core.get('copy').snapshot_id, core.get('copy').exported_at], [snap, exp]);
  // 時計の遅れた端末で直した（日時が前より古い）→ 前より後にする。未確定に戻った b は金額も日時も前のまま。削除した a は削除の日時、完全に消した n は気づいた時刻
  const o = { costs: [c('x', 2, 5)], hold: [{ id: 'b' }], ended: { a: iso(25) } };
  assert.deepStrictEqual(await go(30, o), { a: '0@25', b: '1@14', x: '2@30', n: '0@30' });
  assert.deepStrictEqual(await go(40, o), { a: '0@25', b: '1@14', x: '2@30', n: '0@30' }, '同じ内容なのに日時が変わった');
});
await t('つながり: 5,000行を超えたら途中で切らずに失敗にする。減れば元に戻る', async () => {
  const { env, token } = await linked(), many = n => Array.from({ length: n }, (_, i) => cost('c' + i, 'f1', 1));
  await putCopy(env, token, { costs: many(5000) }); assert.strictEqual((await ext(env, '', { key: studioKey(1) })).j.costs.length, 5000);
  assert.strictEqual((await putCopy(env, token, { costs: many(5001) })).j.blocked, 'too_many');
  const r = await ext(env, '', { key: studioKey(1) }); assert.strictEqual(r.status, 422); assert.strictEqual(r.j.error, 'too_many');
  await putCopy(env, token, { costs: many(4990) }); assert.strictEqual((await ext(env, '', { key: studioKey(1) })).status, 200);
});
await t('つながり: 受け取りの記録は件数だけを残し、最後に読まれた日時・件数・合計が本人に見える。費用は変えられない', async () => {
  const { env, token } = await linked(), st = async () => (await getj(env, '/v1/link/status', token)).j.studio;
  await putCopy(env, token, { events: [trip('t1')], costs: [cost('a', 't1', 100), cost('b', 't1', 200)], live: ['t1'] });
  assert.strictEqual((await st()).read, null);
  const j = (await ext(env, '', { key: studioKey(1) })).j; let s = await st();
  assert.deepStrictEqual(s.read.counts, j.counts); assert.strictEqual(s.receipt, null);
  const rec = o => ext(env, '/receipt', { method: 'POST', key: studioKey(1), body: Object.assign({ snapshot_id: j.snapshot_id, status: 'ok', costs: { received: 2, added: 1, stale: 1, amount: 300 }, note: '架空商店' }, o || {}) });
  assert.strictEqual((await rec()).status, 200); s = await st();
  assert.strictEqual(s.receipt.costs.stale, 1); assert.ok(s.receivedAt); assert.ok(!/架空商店|amount"/.test(JSON.stringify(s.receipt)));
  assert.strictEqual((await rec({ snapshot_id: 'unknown' })).status, 409); assert.strictEqual((await rec({ status: 'x' })).status, 400);
  assert.strictEqual((await ext(env, '/receipt', { method: 'POST', body: {} })).status, 401);
  // PRIVATE STUDIO が返す形（合計が違うとき。件数は付かない）。知らない理由も受け付ける。失敗が何回続いても、最後に取り込めた日時は残る
  const ok = s.receivedAt, sent = o => ext(env, '/receipt', { method: 'POST', key: studioKey(1), body: Object.assign({ snapshot_id: j.snapshot_id, received_at: '2027-01-26T21:07:12.345Z', status: 'failed' }, o) });
  for (const error of ['count_mismatch', 'bad_format', 'too_large', 'link_off', 'db_error', 'error', 'some_new_reason']) { assert.strictEqual((await sent({ error })).status, 200); s = await st(); assert.deepStrictEqual([s.receipt.status, s.receipt.error, s.receivedAt], ['failed', error, ok]); }
  env.SYNC.owner.link.rate.n = 0; for (let i = 0; i < 29; i++) await sent({ error: 'count_mismatch' });
  s = await st(); assert.strictEqual(s.receivedAt, ok); assert.notStrictEqual(s.receipt.at, '2027-01-26T21:07:12.345Z', '相手の時計を使った');
  env.SYNC.owner.link.rate.n = 0; await sent({ error: '架空商店 300円' }); s = await st(); assert.strictEqual(s.receipt.error, undefined);
  env.SYNC.owner.link.rate.n = 0;
  assert.strictEqual((await ext(env, '', { key: studioKey(1) })).j.snapshot_id, j.snapshot_id);
});
await t('つながり: 受け口の処理は、同期の取引・画像の表に一切触れない', async () => {
  const { sqliteStorage: mk } = await import('./sqlite-do.js'), { storage } = mk(), log = [];
  const core = new LinkCore({ exec: (q, ...b) => { log.push(q); return storage.sql.exec(q, ...b); } });
  core.register(await sha256(studioKey(1))); const hash = await sha256(studioKey(1));
  await core.put({ rev: 0, ver: '1', events: [], costs: [cost('a', 'f1', 1)] }, 0); core.read(hash); core.receipt(hash, { snapshot_id: core.get('copy').snapshot_id, status: 'ok' }); core.studioStatus(); core.off(); core.fencingStatus(true);
  for (const q of log) assert.ok(/\blink_(kv|doc)\b/.test(q) && !/\b(records|blobs|blob_meta|blob_acct|meta)\b/.test(q), q);
});
await t('つながり: 選択を待っている費用・遠征は、前に渡した行と日時のまま on_hold に入れる。渡したことのないものは行を出さない。選んだ後は新しい値（K-46）', async () => {
  const { env, token } = await linked(), get = async () => (await ext(env, '', { key: studioKey(1) })).j, amt = j => Object.fromEntries(j.costs.map(c => [c.id, c.event_id + ':' + c.amount_yen])), w = (kind, id) => ({ kind, id, since: '2026-12-20T00:00:00.000Z' });
  const old = { updated_at: '2026-12-19T00:00:00.000Z' };
  await putCopy(env, token, { events: [Object.assign(trip('t1'), old), Object.assign(trip('t2', '前の名前'), old)], costs: [cost('a', 't1', 100, old), cost('b', 't2', 200, old)], live: ['t1', 't2'] }); const j0 = await get(); assert.deepStrictEqual(j0.on_hold, []);
  // a は金額が食い違い、t2 は名前が食い違い（b も保留）、n は渡したことがない
  const held = { events: [trip('t1')], live: ['t1', 't2'], hold: [{ id: 'a' }, { id: 'b' }, { id: 'n' }], on_hold: [Object.assign(w('cost', 'a'), { payee: 'ひみつ', amount_yen: 9 }), w('cost', 'b'), w('cost', 'n'), w('event', 't2')] };
  assert.strictEqual((await putCopy(env, token, held)).status, 200); let j = await get();
  assert.deepStrictEqual(j.costs, j0.costs); assert.deepStrictEqual(j.events.find(e => e.id === 't2'), j0.events.find(e => e.id === 't2')); assert.deepStrictEqual(j.removed, []);
  assert.deepStrictEqual(j.on_hold, [w('cost', 'a'), w('cost', 'b'), w('cost', 'n'), w('event', 't2')]); assert.notStrictEqual(j.snapshot_id, j0.snapshot_id); assert.strictEqual(j.not_exported.count, 0);
  const snap = j.snapshot_id; await putCopy(env, token, held); assert.strictEqual((await get()).snapshot_id, snap);
  // 保留の間に、費用の前の結び付け先（t1）だけが消えても、行の結び付け先を先に無くさない
  await putCopy(env, token, { live: [], hold: [{ id: 'a' }], costs: [cost('b', 't2', 0)], on_hold: [w('cost', 'a')] }); j = await get();
  assert.ok(j.costs.every(c => c.amount_yen === 0 || j.events.some(e => e.id === c.event_id))); assert.deepStrictEqual(j.removed.map(r => r.id), ['t2']);
  // 選んだ後：選んだ値と、選んだ日時
  await putCopy(env, token, { events: [trip('t1'), trip('t2', '選んだ名前')], live: ['t1', 't2'], costs: [cost('a', 't1', 150, { updated_at: '2026-12-21T00:00:00.000Z' }), cost('b', 't2', 200), cost('n', 't1', 5)] }); j = await get();
  assert.deepStrictEqual(amt(j), { a: 't1:150', b: 't2:200', n: 't1:5' }); assert.deepStrictEqual([j.on_hold, j.removed], [[], []]); assert.strictEqual(j.events.find(e => e.id === 't2').title, '選んだ名前'); assert.ok(j.costs[0].updated_at > j0.costs[0].updated_at);
  for (const x of [{ kind: 'x', id: 'a' }, { kind: 'cost', id: '' }, null]) assert.strictEqual((await putCopy(env, token, { on_hold: [x] })).status, 400);
});
await t('つながり: 写しの計算の間に読まれても、読まれた費用を0円にし忘れない', async () => {
  const { storage } = sqliteStorage(), core = new LinkCore(storage.sql), hash = await sha256(studioKey(1));
  core.register(hash); await core.put({ rev: 1, events: [], costs: [cost('a', 'f1', 1)] }, 1);
  const p = core.put({ rev: 2, events: [], costs: [] }, 2); core.read(hash); await p;
  assert.deepStrictEqual(core.read(hash).costs.map(noAt), [cost('a', 'f1', 0)]);
});
const fjson = (o, status) => new Response(JSON.stringify(o), { status: status || 200 });
const flist = o => { const j = Object.assign({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: '2027-02-09T21:15:00+09:00', snapshot_id: 's1', data_as_of: '2027-02-09T21:14:00+09:00', events: [{ id: 'f1', kind: 'competition', title: '架空杯', starts_on: '2027-02-05', ends_on: '2027-02-07', place: '架空市A, 架空国', scope: 'international', entry: 'individual' }], removed: [] }, o || {}); return Object.assign({ counts: { events: j.events.length, removed: j.removed.length } }, j); };
/* MY FENCING の代役。登録された照合用の値と、届いた鍵の文字列の SHA-256 を比べる */
function fakeFencing() {
  const F = { hashes: [], reply: () => fjson(flist()), calls: [] };
  F.deps = { wait: async () => {}, linkFetch: async (url, o) => { F.calls.push({ url, o }); const k = o.headers.authorization.replace(/^Bearer /, ''); F.key = k; if (!F.hashes.includes(await sha256(k))) return fjson({ error: F.err || 'key_invalid' }, 401); return F.reply(); } };
  F.post = async (env, path, token) => { const r = await handle(new Request('https://proxy.example' + path, { method: 'POST', body: '{}', headers: { origin: ORIGIN, 'content-type': 'application/json', authorization: 'Bearer ' + token } }), env, F.deps); return { status: r.status, j: await r.json() }; };
  return F;
}
await t('つながり: MY FENCING の鍵はサーバーが作り、暗号化して保存。どの応答にも出ない。大会の一覧だけを読む', async () => {
  const env = linkEnv(), { token } = await registerAndLogin(env), F = fakeFencing();
  assert.strictEqual((await F.post(env, '/v1/link/fencing/read', token)).status, 409);
  const k = (await F.post(env, '/v1/link/fencing/key', token)).j; assert.match(k.hash, /^[0-9a-f]{64}$/); assert.strictEqual(k.on, false);
  let r = await F.post(env, '/v1/link/fencing/read', token); assert.strictEqual(r.j.error, 'key'); assert.strictEqual(F.calls.length, 1, '鍵の誤りでやり直した');
  F.hashes = [k.hash]; F.reply = () => fjson(flist({ events: [Object.assign(flist().events[0], { result: '12位', memo: 'ひみつ' })] }));
  r = await F.post(env, '/v1/link/fencing/read', token); assert.strictEqual(r.j.on, true); assert.strictEqual(r.j.error, null); assert.strictEqual(r.j.list.events[0].title, '架空杯');
  assert.ok(!/12位|ひみつ/.test(JSON.stringify(r.j))); assert.strictEqual(F.calls[1].url, FURL); assert.strictEqual(F.calls[1].o.redirect, 'manual');
  const all = JSON.stringify([k, r.j, (await getj(env, '/v1/link/status', token)).j, (await getj(env, '/v1/link/fencing', token)).j, env.SYNC.db.prepare('SELECT * FROM link_kv').all(), env.SYNC.db.prepare('SELECT * FROM link_doc').all()]);
  assert.ok(F.key.length >= 43 && !all.includes(F.key), '鍵が応答か保存に出た');
  // 本人確認が古ければ鍵は作れない
  await at(11 * 60000, async () => assert.strictEqual((await F.post(env, '/v1/link/fencing/key', token)).status, 403));
  // 鍵の入れ替え：新しい値を貼るまでは前の鍵で読め、貼った後は新しい鍵だけになる
  const k2 = (await F.post(env, '/v1/link/fencing/key', token)).j; assert.notStrictEqual(k2.hash, k.hash);
  r = await F.post(env, '/v1/link/fencing/read', token); assert.strictEqual(r.j.error, null); assert.strictEqual(r.j.waiting, true);
  F.hashes = [k2.hash]; r = await F.post(env, '/v1/link/fencing/read', token); assert.strictEqual(r.j.waiting, false);
  F.err = 'key_expired'; F.hashes = []; assert.strictEqual((await F.post(env, '/v1/link/fencing/read', token)).j.error, 'key_expired');
  F.err = 'key_replaced'; assert.strictEqual((await F.post(env, '/v1/link/fencing/read', token)).j.error, 'key_replaced');
  assert.strictEqual((await F.post(env, '/v1/link/fencing/off', token)).j.hash, null); assert.strictEqual((await F.post(env, '/v1/link/fencing/read', token)).status, 409);
});
await t('つながり: MY FENCING が止まっている・件数が合わない・途中で切れたときは、前の一覧を残して理由を出す', async () => {
  const env = linkEnv(), { token } = await registerAndLogin(env), F = fakeFencing(), read = () => F.post(env, '/v1/link/fencing/read', token);
  F.hashes = [(await F.post(env, '/v1/link/fencing/key', token)).j.hash]; await read();
  const bads = [[() => fjson({}, 503), 'network', 2], [() => { throw new Error('down'); }, 'network', 2], [() => fjson({ error: 'not_enabled' }, 503), 'closed', 1], [() => fjson(Object.assign(flist(), { counts: { events: 2, removed: 0 } })), 'counts', 1], [() => new Response(JSON.stringify(flist()).slice(0, 80)), 'format', 1],
    [() => fjson(flist({ source: 'my_finance' })), 'format', 1], [() => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }), 'closed', 1], [() => fjson({}, 404), 'closed', 1]];
  for (const [f, code, n] of bads) { F.calls = []; F.reply = f; const r = await read(); assert.strictEqual(r.status, 200); assert.strictEqual(r.j.error, code); assert.strictEqual(F.calls.length, n, code); assert.strictEqual(r.j.list.events.length, 1, '前の一覧が消えた'); assert.ok(r.j.readAt); }
  // 中身が同じなら、書き出し日時も前のまま（2台で同じ遠征を作っても競合しない）
  F.reply = () => fjson(flist({ exported_at: '2027-03-01T00:00:00+09:00' })); assert.strictEqual((await read()).j.list.exported_at, '2027-02-09T21:15:00+09:00');
  // MY FENCING で本人がまだ選んでいない大会は、種類・ID・日時だけを受け取る
  F.reply = () => fjson(flist({ snapshot_id: 's1h', on_hold: [{ kind: 'event', id: 'f1', since: '2027-02-09T12:00:00Z', memo: 'ひみつ' }, { kind: 'ranking', id: 'r1' }, null] })); assert.deepStrictEqual((await read()).j.list.on_hold, [{ kind: 'event', id: 'f1', since: '2027-02-09T12:00:00Z' }]);
  F.reply = () => fjson(flist({ snapshot_id: 's2', events: [], removed: [{ id: 'f1', reason: 'cancelled', at: '2027-02-01T09:00:00+09:00' }] })); const r = await read(); assert.strictEqual(r.j.error, null); assert.strictEqual(r.j.list.removed[0].id, 'f1');
});

server.close();
console.log('\n' + n + ' worker tests passed');
