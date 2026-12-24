/* AI読み取り用の中継サーバー（Cloudflare Workers）
   目的: Claude API の APIキーを「ブラウザにも公開GitHubにも置かない」ため。キーは Cloudflare の暗号化シークレットにだけ保存する。

   安全装置（すべてサーバー側で強制。設定が欠けている場合は「使えない」側に倒す＝fail closed）:
   - 本人認証: パスキー（Face ID / Touch ID）。初回のみ登録コード（SETUP_CODE）で端末を登録し、以後は顔認証でログイン（30日有効）。
     アプリの通常利用・オフライン利用にはログイン不要。AI読み取りを使うときだけ必要
   - 送信元の制限（ALLOWED_ORIGINS）: 公開アプリのURL以外のWebページからは呼べない
   - 月の利用上限（MONTHLY_BUDGET_USD）: 呼び出し前に最悪の場合の費用を予約し、超えるなら拒否。同時要求でも超えない（Guard が順番に処理）
   - 1日の枚数上限・1分あたりの要求数・登録コードの総当たり防止
   - 料金表にないモデルは使わない（費用を計算できないため）
   エンドポイント:
     POST /v1/auth/register/options, /v1/auth/register/verify … 端末の登録（登録コードが必要）
     POST /v1/auth/login/options, /v1/auth/login/verify       … Face ID / Touch ID でログイン
     POST /v1/auth/code-login                                  … 予備のログイン（登録コード。パスキーが使えない場合）
     GET  /v1/auth/devices, POST /v1/auth/revoke                … 登録端末の一覧・個別の失効
     POST /v1/auth/logout-all                                  … すべての端末をログアウト
     GET  /v1/status                                           … 今月の利用額・上限・登録端末
     POST /v1/extract                                          … 領収書画像（最大5枚）を読み取る
     POST /v1/extract-statement                                … カード利用明細（画像1〜2ページ または 明細のテキスト）を読み取る（2026-12-16〜）
     iPhone と Mac の同期（sync.js。同じ本人確認のセッションを使う。2026-12-14〜）:
     GET  /v1/sync/me                                          … 利用者ID・使用量
     GET  /v1/sync/pull?after=N&limit=M                        … 受信（rev の順）
     POST /v1/sync/push                                        … 送信（base rev 付きの条件付き書き込み）
     PUT  /v1/sync/blob/<利用者ID>/<領収書ID>                    … 画像・PDF の保存（本文がファイル）
     GET  /v1/sync/blob/<利用者ID>/<領収書ID>                    … 画像・PDF の取得
   同期は Claude API の設定（APIキー・上限）が無くても使える。逆に同期の設定（SYNC）が無くても AI 読み取りは使える */
import Anthropic from '@anthropic-ai/sdk';
import AiPrompt from '../../js/ai-prompt.js';
export { Guard } from './guard.js';
export { SyncStore } from './sync.js';
import { shardOf } from './sync.js';
import { handleLink, handleExport, FRESH } from './link.js';

const MAX_ITEMS = 5;
const MAX_ITEM_B64 = 5 * 1024 * 1024 * 4 / 3;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);
const MAX_OUTPUT_TOKENS = 6000;
const WORST_INPUT_TOKENS_PER_ITEM = 6000;

const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const origins = env => String(env.ALLOWED_ORIGINS || 'https://kanoarisa0-ctrl.github.io').split(',').map(s => s.trim()).filter(Boolean);

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  if (!origins(env).includes(origin)) return null;
  return { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600', vary: 'origin' };
}

/* 課金側の理由で止まったか（公式資料 2026-12: 残高不足・支払い情報の問題＝402 billing_error、本人が設定した上限＝400「You have reached your specified … API usage limits」、
   利用段階の月上限＝429 error_code enforced_spend_limit_reached、残高不足＝400「credit balance is too low」） */
function isBillingStop(e) {
  if (!(e instanceof Anthropic.APIError) || !e.status) return false;
  if (e.status === 402) return true;
  if (e.errorCode === 'enforced_spend_limit_reached') return true;
  if (e.status === 400) return /credit balance|specified (workspace )?API usage limits/i.test(String(e.apiMessage || e.message || ''));
  return false;
}

function priceOf(model) { return AiPrompt.PRICES[model] || null; }
const costUsd = (p, inTok, outTok) => (inTok * p.in + outTok * p.out) / 1e6;

function config(env) {
  const model = env.MODEL || 'claude-haiku-5-5';
  const budget = Number(env.MONTHLY_BUDGET_USD);
  // 本人確認に必要なもの（同期と AI 読み取りの両方で必要）と、AI 読み取りだけに必要なものを分ける
  const authProblems = [];
  if (!env.SETUP_CODE) authProblems.push('登録コード（SETUP_CODE）が未設定です');
  if (!env.GUARD) authProblems.push('認証・利用上限の管理（Durable Object: GUARD）が未設定です');
  const aiProblems = [];
  if (!env.ANTHROPIC_API_KEY) aiProblems.push('APIキー（ANTHROPIC_API_KEY）が未設定です');
  if (!(budget > 0)) aiProblems.push('月の利用上限（MONTHLY_BUDGET_USD）が未設定または0です');
  if (!priceOf(model)) aiProblems.push('料金表にないモデルです: ' + model);
  return { model, budget: budget > 0 ? budget : 0, dailyMax: Number(env.DAILY_MAX_RECEIPTS || 200), authProblems, aiProblems, problems: authProblems.concat(aiProblems) };
}

/* Guard（Durable Object、1インスタンス）への問い合わせ */
async function guard(env, op, args) {
  const stub = env.GUARD.get(env.GUARD.idFromName('owner'));
  const res = await stub.fetch('https://guard/op', { method: 'POST', body: JSON.stringify({ op, args }) });
  const j = await res.json();
  if (!res.ok) { const e = new Error(j.message || 'error'); e.status = res.status; e.code = j.error; throw e; }
  return j;
}
const bearer = request => (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');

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

/* Claude API のエラーをアプリ向けの理由に変える（領収書・明細で共通） */
function upstreamError(e) {
  // クレジット残高の不足・Console で本人が設定した月の上限・利用段階の月上限：続けて送っても失敗するので、アプリに止めてもらう
  if (isBillingStop(e)) return json({ error: 'upstream_billing', message: 'Anthropic のクレジット残高が不足しているか、Console の月の利用上限に達しました（Console の Billing・Spend limits を確認）。画像は端末に保存されています' }, 402);
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return json({ error: 'upstream_auth', message: 'Claude API のキーが無効か、権限がありません（中継サーバーの ANTHROPIC_API_KEY を確認）' }, 502);
  if (e instanceof Anthropic.RateLimitError) return json({ error: 'upstream_rate_limit', message: 'Claude API が混み合っています。しばらくしてから再度お試しください' }, 503);
  if (e instanceof Anthropic.BadRequestError) return json({ error: 'upstream_bad_request', message: 'Claude API が要求を受け付けませんでした: ' + String(e.message || '').slice(0, 200) }, 502);
  if (e instanceof Anthropic.APIConnectionError) return json({ error: 'upstream_unreachable', message: 'Claude API に接続できませんでした' }, 503);
  if (e instanceof Anthropic.APIError) return json({ error: 'upstream_error', message: 'Claude API でエラーが発生しました（' + e.status + '）' }, 502);
  return json({ error: 'internal', message: '読み取り中にエラーが発生しました' }, 500);
}

async function handleExtract(request, env, cfg, deps) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request', message: 'JSONではありません' }, 400); }
  const bad = validateItems(body);
  if (bad) return json({ error: 'bad_request', message: bad }, 400);
  const items = body.items, ctx = body.context || {};
  const price = priceOf(cfg.model);
  const worst = costUsd(price, WORST_INPUT_TOKENS_PER_ITEM * items.length + 3000, MAX_OUTPUT_TOKENS);
  // 最悪の場合の費用を先に予約（本人確認・上限・枚数・頻度の確認を含む）。超える場合はここで止まり、API は呼ばない
  const { reservation } = await guard(env, 'reserve', { token: bearer(request), worstUsd: worst, items: items.length, budgetUsd: cfg.budget, dailyMax: cfg.dailyMax });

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
    // API が要求を処理しなかった場合（認証・混雑・接続エラー等）は課金されないため、予約を0円で確定する
    await guard(env, 'settle', { reservation, actualUsd: 0 }).catch(() => {});
    return upstreamError(e);
  }

  // 実際の使用量から費用を確定（読み取り結果が使えなくても、課金された分は必ず記録する）
  const u = msg.usage || {};
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const outTok = u.output_tokens || 0;
  const spent = costUsd(price, inTok, outTok);
  const settled = await guard(env, 'settle', { reservation, actualUsd: spent });
  const meta = { model: msg.model || cfg.model, costUsd: Math.round(spent * 1e6) / 1e6, spentUsd: Math.round((settled.spentUsd || 0) * 10000) / 10000, budgetUsd: cfg.budget, usage: { input: inTok, output: outTok } };

  if (msg.stop_reason === 'refusal') return json(Object.assign({ error: 'refused', message: 'AIがこの画像の読み取りを断りました' }, meta), 422);
  if (msg.stop_reason === 'max_tokens') return json(Object.assign({ error: 'truncated', message: '読み取り結果が長すぎて途中で切れました。枚数を減らして再度お試しください' }, meta), 422);
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { /* 下でエラーにする */ }
  if (!parsed || !Array.isArray(parsed.receipts)) return json(Object.assign({ error: 'bad_output', message: 'AIの回答を解釈できませんでした' }, meta), 502);
  // 検証・正規化はアプリ側で AiPrompt.parseResult を使って行う（サーバーとアプリで同じ規則）
  return json(Object.assign({ receipts: parsed.receipts }, meta));
}

/* カード利用明細の読み取り（2026-12-16〜）。画像（PDF はアプリで画像か文字にしてから送る）または明細のテキスト。
   無料プランの CPU 時間の制限があるため、アプリは1ページずつ送る。費用の予約・確定・エラーの扱いは領収書と同じ */
const STMT_MAX_IMAGES = 2, STMT_MAX_TEXT = 40000, STMT_MAX_OUTPUT_TOKENS = 12000;
async function handleStatement(request, env, cfg, deps) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request', message: 'JSONではありません' }, 400); }
  const items = Array.isArray(body && body.items) ? body.items : [], text = typeof (body && body.text) === 'string' ? body.text.trim() : '';
  if (!items.length && !text) return json({ error: 'bad_request', message: '明細の画像かテキストがありません' }, 400);
  if (items.length > STMT_MAX_IMAGES) return json({ error: 'bad_request', message: '一度に送れる明細の画像は ' + STMT_MAX_IMAGES + ' ページまでです' }, 400);
  if (text.length > STMT_MAX_TEXT) return json({ error: 'bad_request', message: '明細のテキストが長すぎます（' + STMT_MAX_TEXT + '文字まで）' }, 400);
  for (const it of items) {
    if (!it || typeof it.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(it.data.slice(0, 200))) return json({ error: 'bad_request', message: '画像データの形式が正しくありません' }, 400);
    if (!ALLOWED_MIME.has(it.mime) || it.mime === 'application/pdf') return json({ error: 'bad_request', message: '対応していないファイル形式です: ' + it.mime }, 400);
    if (it.data.length > MAX_ITEM_B64) return json({ error: 'bad_request', message: '画像が大きすぎます（1枚5MBまで）' }, 400);
  }
  const price = priceOf(cfg.model);
  // テキストは1文字1トークン以上にはならない（日本語でも多めの見積もり）
  const worst = costUsd(price, WORST_INPUT_TOKENS_PER_ITEM * items.length + text.length + 3000, STMT_MAX_OUTPUT_TOKENS);
  const { reservation } = await guard(env, 'reserve', { token: bearer(request), worstUsd: worst, items: Math.max(1, items.length), budgetUsd: cfg.budget, dailyMax: cfg.dailyMax });
  const card = body.context && typeof body.context.card === 'string' ? body.context.card : '';
  const content = items.map(it => ({ type: 'image', source: { type: 'base64', media_type: it.mime, data: it.data } }));
  content.push({ type: 'text', text: AiPrompt.statementApiPrompt({ card, text }) });
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1, timeout: 90 * 1000, fetch: deps && deps.fetch });
  let msg;
  try {
    msg = await client.messages.create({
      model: cfg.model,
      max_tokens: STMT_MAX_OUTPUT_TOKENS,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AiPrompt.STATEMENT_SCHEMA } },
      messages: [{ role: 'user', content }],
    });
  } catch (e) {
    await guard(env, 'settle', { reservation, actualUsd: 0 }).catch(() => {});
    return upstreamError(e);
  }
  const u = msg.usage || {};
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), outTok = u.output_tokens || 0;
  const spent = costUsd(price, inTok, outTok);
  const settled = await guard(env, 'settle', { reservation, actualUsd: spent });
  const meta = { model: msg.model || cfg.model, costUsd: Math.round(spent * 1e6) / 1e6, spentUsd: Math.round((settled.spentUsd || 0) * 10000) / 10000, budgetUsd: cfg.budget, usage: { input: inTok, output: outTok } };
  if (msg.stop_reason === 'refusal') return json(Object.assign({ error: 'refused', message: 'AIがこの明細の読み取りを断りました' }, meta), 422);
  if (msg.stop_reason === 'max_tokens') return json(Object.assign({ error: 'truncated', message: '明細の行が多すぎて途中で切れました。ページを分けて読み取ってください' }, meta), 422);
  let parsed = null;
  try { parsed = JSON.parse((msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('')); } catch (e) { /* 下でエラー */ }
  if (!parsed || !Array.isArray(parsed.lines)) return json(Object.assign({ error: 'bad_output', message: 'AIの回答を解釈できませんでした' }, meta), 502);
  return json(Object.assign({ statement: { kind: 'card_statement', card_last4: parsed.card_last4 || null, lines: parsed.lines } }, meta));
}

/* スクリーンショット・領収書の混在の一括取り込み（2026-12-17〜）。画像の種類の判別と、1枚に写った複数の決済の読み取り。
   無料プランの CPU 時間の制限のため、アプリは1回1枚で送る。費用の予約・確定・エラーの扱いは領収書と同じ */
const SHOTS_MAX_IMAGES = 1, SHOTS_MAX_OUTPUT_TOKENS = 8000;
async function handleShots(request, env, cfg, deps) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request', message: 'JSONではありません' }, 400); }
  const bad = validateItems(body);
  if (bad) return json({ error: 'bad_request', message: bad }, 400);
  const items = body.items, ctx = body.context || {};
  if (items.length > SHOTS_MAX_IMAGES) return json({ error: 'bad_request', message: '一度に送れる画像は ' + SHOTS_MAX_IMAGES + ' 枚までです' }, 400);
  const price = priceOf(cfg.model);
  const worst = costUsd(price, WORST_INPUT_TOKENS_PER_ITEM * items.length + 4000, SHOTS_MAX_OUTPUT_TOKENS);
  const { reservation } = await guard(env, 'reserve', { token: bearer(request), worstUsd: worst, items: items.length, budgetUsd: cfg.budget, dailyMax: cfg.dailyMax });
  const content = [];
  for (const it of items) {
    content.push({ type: 'text', text: AiPrompt.normLabel(it.label) });
    if (it.mime === 'application/pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: it.data } });
    else content.push({ type: 'image', source: { type: 'base64', media_type: it.mime, data: it.data } });
  }
  content.push({ type: 'text', text: AiPrompt.shotsApiPrompt({ categories: ctx.categories, count: items.length }) });
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined, maxRetries: 1, timeout: 90 * 1000, fetch: deps && deps.fetch });
  let msg;
  try {
    msg = await client.messages.create({
      model: cfg.model,
      max_tokens: SHOTS_MAX_OUTPUT_TOKENS,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AiPrompt.SHOTS_SCHEMA } },
      messages: [{ role: 'user', content }],
    });
  } catch (e) {
    await guard(env, 'settle', { reservation, actualUsd: 0 }).catch(() => {});
    return upstreamError(e);
  }
  const u = msg.usage || {};
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), outTok = u.output_tokens || 0;
  const spent = costUsd(price, inTok, outTok);
  const settled = await guard(env, 'settle', { reservation, actualUsd: spent });
  const meta = { model: msg.model || cfg.model, costUsd: Math.round(spent * 1e6) / 1e6, spentUsd: Math.round((settled.spentUsd || 0) * 10000) / 10000, budgetUsd: cfg.budget, usage: { input: inTok, output: outTok } };
  if (msg.stop_reason === 'refusal') return json(Object.assign({ error: 'refused', message: 'AIがこの画像の読み取りを断りました' }, meta), 422);
  if (msg.stop_reason === 'max_tokens') return json(Object.assign({ error: 'truncated', message: '1枚に写っている決済が多すぎて途中で切れました。画像を分けて取り込んでください' }, meta), 422);
  let parsed = null;
  try { parsed = JSON.parse((msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('')); } catch (e) { /* 下でエラー */ }
  if (!parsed || !Array.isArray(parsed.images)) return json(Object.assign({ error: 'bad_output', message: 'AIの回答を解釈できませんでした' }, meta), 502);
  // 検証・正規化はアプリ側で AiPrompt.parseShots を使って行う
  return json(Object.assign({ shots: { kind: 'shots', images: parsed.images } }, meta));
}

/* 同期：Guard でセッションを確認して利用者IDを得てから、SyncStore（1つのインスタンス）に渡す */
const MAX_BLOB_BYTES = 25 * 1024 * 1024;
async function handleSync(request, env, url) {
  if (!env.SYNC) return json({ error: 'sync_not_configured', message: '同期サーバーの設定（Durable Object: SYNC）がありません' }, 503);
  const m = request.method, p = url.pathname;
  const { uid } = await guard(env, 'syncAuth', { token: bearer(request) });
  const stubOf = name => env.SYNC.get(env.SYNC.idFromName(name));
  const stub = stubOf('owner');
  const call = (op, init, qs, st) => (st || stub).fetch('https://sync/' + op + (qs ? '?' + new URLSearchParams(qs) : ''), Object.assign({ headers: { 'x-uid': uid } }, init || {}));
  const pass = async r => { if (r.ok && (r.headers.get('content-type') || '').includes('json')) return json(await r.json()); if (!r.ok) return json(await r.json().catch(() => ({ error: 'internal' })), r.status); return new Response(r.body, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'no-store' } }); };
  if (m === 'GET' && p === '/v1/sync/me') { const u = await (await call('usage')).json(); return json({ uid, usage: u }); }
  if (m === 'GET' && p === '/v1/sync/pull') return pass(await call('pull', null, { after: url.searchParams.get('after') || '0', limit: url.searchParams.get('limit') || '' }));
  if (m === 'POST' && p === '/v1/sync/push') {
    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.items)) return json({ error: 'bad_request', message: '送信内容の形式が正しくありません' }, 400);
    return pass(await call('push', { method: 'POST', headers: { 'x-uid': uid, 'content-type': 'application/json' }, body: JSON.stringify({ items: body.items }) }));
  }
  const bm = /^\/v1\/sync\/blob\/(.+)$/.exec(p);
  if (bm && (m === 'PUT' || m === 'GET')) {
    const path = bm[1];
    const shard = stubOf('blob-' + shardOf(path)); // 画像の本体は8つに分けて置く（sync.js）
    if (m === 'GET') return pass(await call('get', null, { path }, shard));
    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_BLOB_BYTES) return json({ error: 'too_large', message: 'ファイルが大きすぎます（payload too large）' }, 413);
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_BLOB_BYTES) return json({ error: 'too_large', message: 'ファイルが大きすぎます（payload too large）' }, 413);
    const rsv = await call('reserve', { method: 'POST' }, { path, size: String(buf.byteLength) });
    if (!rsv.ok) return pass(rsv);
    return pass(await call('put', { method: 'POST', headers: { 'x-uid': uid, 'content-type': request.headers.get('content-type') || 'application/octet-stream' }, body: buf }, { path }, shard));
  }
  return json({ error: 'not_found' }, 404);
}

async function route(request, env, cfg, deps) {
  const url = new URL(request.url), p = url.pathname, m = request.method;
  if (m === 'GET' && p === '/v1/health') return json({ ok: true, sync: !!env.SYNC });
  if (cfg.authProblems.length) return json({ error: 'not_configured', message: '中継サーバーの設定が完了していません: ' + cfg.authProblems.join(' / ') }, 503);
  if (p.startsWith('/v1/sync/')) return handleSync(request, env, url);
  if (p.startsWith('/v1/link/')) return handleLink(request, env, url, { deps, owner: fresh => guard(env, 'syncAuth', { token: bearer(request), freshMs: fresh ? FRESH : 0 }) });
  const body = m === 'POST' && p.startsWith('/v1/auth/') ? await request.json().catch(() => ({})) : null;
  if (m === 'POST' && p === '/v1/auth/register/options') return json(await guard(env, 'regOptions', { setupCode: body.setupCode }));
  if (m === 'POST' && p === '/v1/auth/register/verify') return json(await guard(env, 'regVerify', { setupCode: body.setupCode, credential: body.credential, name: body.name }));
  if (m === 'POST' && p === '/v1/auth/login/options') return json(await guard(env, 'loginOptions', {}));
  if (m === 'POST' && p === '/v1/auth/login/verify') return json(await guard(env, 'loginVerify', { credential: body.credential }));
  if (m === 'POST' && p === '/v1/auth/code-login') return json(await guard(env, 'codeLogin', { setupCode: body.setupCode }));
  if (m === 'GET' && p === '/v1/auth/devices') return json(await guard(env, 'devices', { token: bearer(request) }));
  if (m === 'POST' && p === '/v1/auth/revoke') return json(await guard(env, 'revokeDevice', { token: bearer(request), deviceId: body.deviceId }));
  if (m === 'POST' && p === '/v1/auth/logout-all') return json(await guard(env, 'logoutAll', { token: bearer(request) }));
  if (cfg.aiProblems.length && (p === '/v1/extract' || p === '/v1/extract-statement' || p === '/v1/extract-shots' || p === '/v1/status')) return json({ error: 'not_configured', message: '中継サーバーの設定が完了していません: ' + cfg.aiProblems.join(' / ') }, 503);
  if (m === 'GET' && p === '/v1/status') {
    const st = await guard(env, 'status', { token: bearer(request) });
    return json(Object.assign({ ok: true, problems: [], model: cfg.model, modelName: (priceOf(cfg.model) || {}).name || cfg.model, budgetUsd: cfg.budget, dailyMax: cfg.dailyMax, estimate: AiPrompt.estimate(cfg.model) }, st, { spentUsd: Math.round(st.spentUsd * 10000) / 10000 }));
  }
  if (m === 'POST' && p === '/v1/extract') return handleExtract(request, env, cfg, deps);
  if (m === 'POST' && p === '/v1/extract-statement') return handleStatement(request, env, cfg, deps);
  if (m === 'POST' && p === '/v1/extract-shots') return handleShots(request, env, cfg, deps);
  return json({ error: 'not_found' }, 404);
}

export async function handle(request, env, deps) {
  // ほかのアプリのサーバーからの読み取り（鍵で確認。link.js）。ブラウザ向けの許可（CORS）は付けない
  if (/^\/studio-export(\/|$)/.test(new URL(request.url).pathname)) return handleExport(request, env);
  const cors = corsHeaders(request, env);
  if (!cors) return json({ error: 'forbidden_origin', message: 'このアプリ以外からは利用できません' }, 403);
  const withCors = r => { for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));
  try {
    return withCors(await route(request, env, config(env), deps));
  } catch (e) {
    if (e.status) return withCors(json({ error: e.code || 'error', message: e.message }, e.status));
    return withCors(json({ error: 'internal', message: '内部エラーが発生しました' }, 500));
  }
}

export default { fetch: (request, env) => handle(request, env) };
