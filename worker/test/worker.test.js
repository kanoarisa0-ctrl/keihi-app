/* 中継サーバーのテスト。本物の Claude API には接続しない（ローカルの偽サーバーで応答を再現）。費用は発生しない。
   実行: cd worker && npm test */
import assert from 'node:assert';
import http from 'node:http';
import { handle } from '../src/index.js';

const ORIGIN = 'https://kanoarisa0-ctrl.github.io';
let upstreamCalls = [], upstreamReply = null;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    upstreamCalls.push({ path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    const r = upstreamReply || { status: 200, body: {} };
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });
});
await new Promise(r => server.listen(0, r));
const BASE = 'http://127.0.0.1:' + server.address().port;

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } };
}
const env = over => Object.assign({ ANTHROPIC_API_KEY: 'sk-test-not-real', APP_TOKEN: 'tok-123456', USAGE: kv(), MONTHLY_BUDGET_USD: '1', MODEL: 'claude-haiku-5-5', ALLOWED_ORIGINS: ORIGIN, ANTHROPIC_BASE_URL: BASE }, over || {});
const req = (path, opt) => new Request('https://proxy.example' + path, Object.assign({ headers: Object.assign({ origin: ORIGIN, authorization: 'Bearer tok-123456', 'content-type': 'application/json' }, (opt && opt.headers) || {}) }, opt || {}, { headers: Object.assign({ origin: ORIGIN, authorization: 'Bearer tok-123456', 'content-type': 'application/json' }, (opt && opt.headers) || {}) }));
const item = (label, mime) => ({ label, mime: mime || 'image/jpeg', data: Buffer.from('fake-image-' + label).toString('base64') });
const extractBody = items => JSON.stringify({ items, context: { categories: ['食費', '交通費'], methods: ['現金'], currencies: ['JPY', 'USD'] } });
const okMessage = receipts => ({ status: 200, body: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify({ batch: null, receipts }) }], stop_reason: 'end_turn', usage: { input_tokens: 7000, output_tokens: 1500 } } });

let n = 0;
const t = async (name, f) => { upstreamCalls = []; upstreamReply = null; await f(); n++; console.log('ok  ' + name); };

await t('他のWebページ（許可されていない送信元）からは使えない', async () => {
  const r = await handle(req('/v1/status', { headers: { origin: 'https://evil.example' } }), env());
  assert.strictEqual(r.status, 403);
});
await t('アクセストークンが違えば拒否する（APIを呼ばない）', async () => {
  const r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1')]), headers: { authorization: 'Bearer wrong' } }), env());
  assert.strictEqual(r.status, 401); assert.strictEqual(upstreamCalls.length, 0);
});
await t('CORS の事前確認に応答する', async () => {
  const r = await handle(req('/v1/extract', { method: 'OPTIONS' }), env());
  assert.strictEqual(r.status, 204); assert.strictEqual(r.headers.get('access-control-allow-origin'), ORIGIN);
});
await t('状態確認: 上限・利用額・費用の目安を返し、APIキーそのものは返さない', async () => {
  const r = await handle(req('/v1/status'), env());
  const j = await r.json();
  assert.strictEqual(j.ok, true); assert.strictEqual(j.budgetUsd, 1); assert.strictEqual(j.model, 'claude-haiku-5-5');
  assert.ok(j.estimate && j.estimate.monthly.length === 3);
  assert.ok(!JSON.stringify(j).includes('sk-test-not-real'), 'APIキーが応答に含まれている');
});
await t('読み取り: 構造化出力（JSON Schema）で要求し、結果と費用を返し、利用額を記録する', async () => {
  const e = env();
  upstreamReply = okMessage([{ label: 'R1', is_receipt: true, date: '2026-11-30', date_certain: true, total: 980, currency: 'JPY', tax: 89, payee: '見本カフェ', payment_method: 'card', category: '食費', description: 'ランチ', receipt_number: null, invoice_reg_no: null, notes: null }]);
  const r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1'), item('R2', 'application/pdf')]) }), e);
  const j = await r.json();
  assert.strictEqual(r.status, 200, JSON.stringify(j));
  assert.strictEqual(j.receipts[0].total, 980);
  const sent = upstreamCalls[0];
  assert.strictEqual(sent.path, '/v1/messages');
  assert.ok(sent.headers['authorization'] === 'Bearer sk-test-not-real' || sent.headers['x-api-key'] === 'sk-test-not-real', 'APIキーが中継サーバーから送られていない');
  assert.strictEqual(sent.body.model, 'claude-haiku-5-5');
  assert.strictEqual(sent.body.output_config.format.type, 'json_schema');
  const types = sent.body.messages[0].content.map(c => c.type);
  assert.deepStrictEqual(types, ['text', 'image', 'text', 'document', 'text']);
  assert.ok(/撮影日や今日の日付で補完しない/.test(sent.body.messages[0].content[4].text));
  assert.ok(j.costUsd > 0 && j.costUsd < 0.01);
  const rec = [...e.USAGE.m.entries()].find(([k]) => k.startsWith('spend:'));
  assert.ok(rec && JSON.parse(rec[1]).usd > 0, '利用額が記録されていない');
  assert.strictEqual(JSON.parse(rec[1]).n, 2);
});
await t('月の利用上限に達しそうなら、APIを呼ばずに拒否する', async () => {
  const e = env({ MONTHLY_BUDGET_USD: '0.01' });
  const keys = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  await e.USAGE.put('spend:' + keys.slice(0, 7), JSON.stringify({ usd: 0.0099, n: 10 }));
  const r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1')]) }), e);
  assert.strictEqual(r.status, 402); assert.strictEqual(upstreamCalls.length, 0);
});
await t('利用額の記録先や上限が未設定なら使えない（安全側に倒す）', async () => {
  for (const over of [{ USAGE: undefined }, { MONTHLY_BUDGET_USD: '' }, { MODEL: 'unknown-model' }, { ANTHROPIC_API_KEY: '' }]) {
    const r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1')]) }), env(over));
    assert.strictEqual(r.status, 503, JSON.stringify(over));
  }
  assert.strictEqual(upstreamCalls.length, 0);
});
await t('不正な入力（形式・枚数）を拒否する', async () => {
  let r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1', 'text/html')]) }), env());
  assert.strictEqual(r.status, 400);
  r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([1, 2, 3, 4, 5, 6].map(i => item('R' + i))) }), env());
  assert.strictEqual(r.status, 400);
  assert.strictEqual(upstreamCalls.length, 0);
});
await t('Claude API 側のエラー（キー無効）を分かりやすく返す', async () => {
  upstreamReply = { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
  const r = await handle(req('/v1/extract', { method: 'POST', body: extractBody([item('R1')]) }), env());
  assert.strictEqual(r.status, 502); assert.strictEqual((await r.json()).error, 'upstream_auth');
});

server.close();
console.log('\n' + n + ' worker tests passed');
