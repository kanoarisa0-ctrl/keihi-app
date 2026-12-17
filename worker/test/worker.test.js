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

server.close();
console.log('\n' + n + ' worker tests passed');
