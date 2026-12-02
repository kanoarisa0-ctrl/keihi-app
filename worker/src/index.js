/* AI読み取り用の中継サーバー（Cloudflare Workers）
   目的: Claude API の APIキーを「ブラウザにも公開GitHubにも置かない」ため。キーは Cloudflare の暗号化シークレットにだけ保存する。

   安全装置（すべてサーバー側で強制。設定が欠けている場合は「使えない」側に倒す＝fail closed）:
   - アクセストークン（APP_TOKEN）: アプリからの要求であることの確認。APIキーとは別物で、漏れても無効化・再発行できる
   - 送信元の制限（ALLOWED_ORIGINS）: 公開アプリのURL以外のWebページからは呼べない
   - 月の利用上限（MONTHLY_BUDGET_USD）: 実際の使用量（usage）から費用を計算して KV に記録し、上限を超える要求は拒否
   - 1日の枚数上限（DAILY_MAX_RECEIPTS）、1回あたりの枚数・サイズ上限
   - 料金表にないモデルは使わない（費用を計算できないため）
   エンドポイント:
     GET  /v1/status   … 接続確認・今月の利用額・上限
     POST /v1/extract  … 領収書画像（最大5枚）を読み取り、共通形式（js/ai-prompt.js）で返す */
import Anthropic from '@anthropic-ai/sdk';
import AiPrompt from '../../js/ai-prompt.js';

const MAX_ITEMS = 5;
const MAX_ITEM_B64 = 5 * 1024 * 1024 * 4 / 3;   // 1枚あたり約5MB（base64）
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);
const MAX_OUTPUT_TOKENS = 6000;
const WORST_INPUT_TOKENS_PER_ITEM = 6000;        // 事前の上限チェック用（実際の請求は usage から計算）

const json = (obj, status, headers) => new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, headers || {}) });

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || 'https://kanoarisa0-ctrl.github.io').split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return null;
  return { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600', vary: 'origin' };
}

function sameToken(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* 日本時間の年月・年月日（利用上限は日本時間の暦月で数える） */
function jstKeys(now) {
  const d = new Date((now || Date.now()) + 9 * 3600 * 1000).toISOString();
  return { month: d.slice(0, 7), day: d.slice(0, 10) };
}

function priceOf(model) { return AiPrompt.PRICES[model] || null; }
const costUsd = (p, inTok, outTok) => (inTok * p.in + outTok * p.out) / 1e6;

async function readUsage(env, keys) {
  const [m, d] = await Promise.all([env.USAGE.get('spend:' + keys.month, 'json'), env.USAGE.get('count:' + keys.day, 'json')]);
  return { spentUsd: (m && m.usd) || 0, monthReceipts: (m && m.n) || 0, todayReceipts: (d && d.n) || 0 };
}

function config(env) {
  const model = env.MODEL || 'claude-haiku-5-5';
  const budget = Number(env.MONTHLY_BUDGET_USD);
  const dailyMax = Number(env.DAILY_MAX_RECEIPTS || 200);
  const problems = [];
  if (!env.ANTHROPIC_API_KEY) problems.push('APIキー（ANTHROPIC_API_KEY）が未設定です');
  if (!env.APP_TOKEN) problems.push('アクセストークン（APP_TOKEN）が未設定です');
  if (!env.USAGE) problems.push('利用額の記録先（KV: USAGE）が未設定です');
  if (!(budget > 0)) problems.push('月の利用上限（MONTHLY_BUDGET_USD）が未設定または0です');
  if (!priceOf(model)) problems.push('料金表にないモデルです: ' + model);
  return { model, budget: budget > 0 ? budget : 0, dailyMax, problems };
}

async function handleStatus(env, cfg) {
  const keys = jstKeys();
  const u = env.USAGE ? await readUsage(env, keys) : { spentUsd: 0, monthReceipts: 0, todayReceipts: 0 };
  return json({ ok: cfg.problems.length === 0, problems: cfg.problems, model: cfg.model, modelName: (priceOf(cfg.model) || {}).name || cfg.model,
    month: keys.month, budgetUsd: cfg.budget, spentUsd: Math.round(u.spentUsd * 10000) / 10000, monthReceipts: u.monthReceipts, todayReceipts: u.todayReceipts, dailyMax: cfg.dailyMax,
    estimate: AiPrompt.estimate(cfg.model) });
}

function validateItems(body) {
  const items = Array.isArray(body && body.items) ? body.items : null;
  if (!items || !items.length) return '画像がありません';
  if (items.length > MAX_ITEMS) return '一度に送れるのは ' + MAX_ITEMS + ' 枚までです';
  for (const it of items) {
    if (!it || typeof it.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(it.data.slice(0, 200))) return '画像データの形式が正しくありません';
    if (!ALLOWED_MIME.has(it.mime)) return '対応していないファイル形式です: ' + it.mime;
    if (it.data.length > MAX_ITEM_B64) return '画像が大きすぎます（1枚5MBまで）';
    if (!AiPrompt.normLabel(it.label)) return '画像の番号（label）がありません';
  }
  return null;
}

async function handleExtract(request, env, cfg, deps) {
  if (cfg.problems.length) return json({ error: 'not_configured', message: '中継サーバーの設定が完了していません: ' + cfg.problems.join(' / ') }, 503);
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request', message: 'JSONではありません' }, 400); }
  const bad = validateItems(body);
  if (bad) return json({ error: 'bad_request', message: bad }, 400);
  const items = body.items, ctx = body.context || {};
  const price = priceOf(cfg.model);

  // 事前チェック: 最悪の場合の費用を足しても上限を超えないか・1日の枚数上限
  const keys = jstKeys();
  const usage = await readUsage(env, keys);
  const worst = costUsd(price, WORST_INPUT_TOKENS_PER_ITEM * items.length + 3000, MAX_OUTPUT_TOKENS);
  if (usage.spentUsd + worst > cfg.budget) {
    return json({ error: 'budget_exceeded', message: '今月の利用上限（' + cfg.budget + 'ドル）に達するため読み取りを止めました。画像は端末に保存されています。', spentUsd: usage.spentUsd, budgetUsd: cfg.budget }, 402);
  }
  if (usage.todayReceipts + items.length > cfg.dailyMax) return json({ error: 'daily_limit', message: '1日の読み取り枚数の上限（' + cfg.dailyMax + '枚）に達しました' }, 429);

  const content = [];
  for (const it of items) {
    content.push({ type: 'text', text: AiPrompt.normLabel(it.label) });
    if (it.mime === 'application/pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: it.data } });
    else content.push({ type: 'image', source: { type: 'base64', media_type: it.mime, data: it.data } });
  }
  content.push({ type: 'text', text: AiPrompt.apiPrompt({ categories: ctx.categories, methods: ctx.methods, currencies: ctx.currencies, count: items.length }) });

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1, timeout: 90 * 1000, fetch: deps && deps.fetch });
  let msg;
  try {
    msg = await client.messages.create({
      model: cfg.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AiPrompt.RESULT_SCHEMA } },
      messages: [{ role: 'user', content }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return json({ error: 'upstream_auth', message: 'Claude API のキーが無効か、権限がありません（中継サーバーの ANTHROPIC_API_KEY を確認）' }, 502);
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'upstream_rate_limit', message: 'Claude API が混み合っています。しばらくしてから再度お試しください' }, 503);
    if (e instanceof Anthropic.BadRequestError) return json({ error: 'upstream_bad_request', message: 'Claude API が要求を受け付けませんでした: ' + String(e.message || '').slice(0, 200) }, 502);
    if (e instanceof Anthropic.APIConnectionError) return json({ error: 'upstream_unreachable', message: 'Claude API に接続できませんでした' }, 503);
    if (e instanceof Anthropic.APIError) return json({ error: 'upstream_error', message: 'Claude API でエラーが発生しました（' + e.status + '）' }, 502);
    return json({ error: 'internal', message: '読み取り中にエラーが発生しました' }, 500);
  }

  // 実際の使用量から費用を記録（失敗した読み取りでも、課金された分は必ず記録する）
  const inTok = (msg.usage && (msg.usage.input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0)) || 0;
  const outTok = (msg.usage && msg.usage.output_tokens) || 0;
  const spent = costUsd(price, inTok, outTok);
  const after = await readUsage(env, keys);
  await Promise.all([
    env.USAGE.put('spend:' + keys.month, JSON.stringify({ usd: after.spentUsd + spent, n: after.monthReceipts + items.length }), { expirationTtl: 400 * 86400 }),
    env.USAGE.put('count:' + keys.day, JSON.stringify({ n: after.todayReceipts + items.length }), { expirationTtl: 3 * 86400 }),
  ]);
  const meta = { model: msg.model || cfg.model, costUsd: Math.round(spent * 1e6) / 1e6, spentUsd: Math.round((after.spentUsd + spent) * 10000) / 10000, budgetUsd: cfg.budget, usage: { input: inTok, output: outTok } };

  if (msg.stop_reason === 'refusal') return json(Object.assign({ error: 'refused', message: 'AIがこの画像の読み取りを断りました' }, meta), 422);
  if (msg.stop_reason === 'max_tokens') return json(Object.assign({ error: 'truncated', message: '読み取り結果が長すぎて途中で切れました。枚数を減らして再度お試しください' }, meta), 422);
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { /* 下でエラーにする */ }
  if (!parsed || !Array.isArray(parsed.receipts)) return json(Object.assign({ error: 'bad_output', message: 'AIの回答を解釈できませんでした' }, meta), 502);
  // 生の回答をそのまま返す（検証・正規化はアプリ側で AiPrompt.parseResult を使って行う。サーバーとアプリで同じ規則）
  return json(Object.assign({ receipts: parsed.receipts }, meta));
}

export async function handle(request, env, deps) {
  const url = new URL(request.url);
  const cors = corsHeaders(request, env);
  if (!cors) return json({ error: 'forbidden_origin', message: 'このアプリ以外からは利用できません' }, 403);
  const withCors = r => { for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.APP_TOKEN || !sameToken(token, env.APP_TOKEN)) return withCors(json({ error: 'unauthorized', message: 'アクセストークンが正しくありません' }, 401));
  const cfg = config(env);
  if (request.method === 'GET' && url.pathname === '/v1/status') return withCors(await handleStatus(env, cfg));
  if (request.method === 'POST' && url.pathname === '/v1/extract') return withCors(await handleExtract(request, env, cfg, deps));
  return withCors(json({ error: 'not_found' }, 404));
}

export default { fetch: (request, env) => handle(request, env) };
