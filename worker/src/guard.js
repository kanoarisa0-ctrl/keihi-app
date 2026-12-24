/* Guard — 本人認証と利用上限を一か所で管理する Durable Object（Cloudflare）。
   すべての要求がこの1つのインスタンスで「順番に」処理されるため、同時に複数の読み取りが来ても月の上限を超えない。

   本人認証の方針（2026-12 再点検）
   - パスキー（Face ID / Touch ID）が正。登録コード（SETUP_CODE）は「最初の端末の登録」と「パスキーが使えない場合の予備」のためだけに使う
   - 登録コードは使い捨て: 端末を1台登録すると、そのコードでは登録も予備ログインもできなくなる（漏えい・再利用対策）。
     もう1台登録したい・予備ログインを使いたい場合は、コードを新しい値に変える（wrangler secret put SETUP_CODE）か、
     ALLOW_CODE_LOGIN="true" を設定する
   - コードを変えると、古いコードで発行されたセッションはすべて無効になる
   - 登録コードの失敗とパスキーの失敗は別々に数える（第三者がコードを総当たりしても、本人の Face ID ログインはロックされない）
   - 端末の一覧・個別の失効（その端末のセッションも無効化）、全端末ログアウト
   - 利用額の「予約 → 確定」: API を呼ぶ前に最悪の場合の費用を予約し、上限を超えるなら拒否。呼んだ後に実費で確定
     （確定されないまま期限切れになった予約は、安全側に最悪の費用で計上する）
   状態はすべてこのオブジェクトのストレージにだけ保存する（APIキーは保存しない。セッションはハッシュで保存）。 */
import { verifyRegistration, verifyAssertion, randomB64u, hashToken } from './webauthn.js';

const DAY = 86400000;
const SESSION_MS = 30 * DAY, CHALLENGE_MS = 5 * 60000, RESERVE_MS = 3 * 60000;
const CODE_MAX_FAILS = 5, PASSKEY_MAX_FAILS = 20, LOCK_MS = 3600000;
const RATE_PER_MIN = 20, AUTH_RATE_PER_MIN = 30, MAX_CHALLENGES = 20, DEFAULT_MAX_DEVICES = 5;
// 同期（sync.js）の要求の上限。Cloudflare の無料枠（Workers・Durable Objects とも1日10万回。超えるとエラーになり課金はされない）を
// 同期だけで使い切らないよう、1日の回数を抑える。1分あたりは最初の画像の一括送信でも止まらない程度
const SYNC_RATE_PER_MIN = 240, DEFAULT_SYNC_DAILY_MAX = 20000;

function jst(now) { const d = new Date(now + 9 * 3600000).toISOString(); return { month: d.slice(0, 7), day: d.slice(0, 10) }; }
function sameSecret(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
class Fail extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

export class GuardCore {
  /* storage: { get(key), put(key, value) }（Durable Object のストレージ、テストではメモリ）、env: 設定、now: 時刻関数 */
  constructor(storage, env, now) {
    this.storage = storage; this.env = env; this.now = now || (() => Date.now());
    this.s = null;
  }
  async load() {
    if (this.s) return this.s;
    const s = (await this.storage.get('state')) || {};
    this.s = Object.assign({ creds: [], sessions: {}, challenges: {}, usage: { month: '', usd: 0, n: 0, day: '', dayN: 0 }, reservations: {},
      locks: { code: { fails: 0, until: 0 }, passkey: { fails: 0, until: 0 } }, rate: { start: 0, n: 0 }, authRate: { start: 0, n: 0 }, syncRate: { start: 0, n: 0 }, syncDay: { day: '', n: 0 }, usedCodes: [] }, s);
    return this.s;
  }
  save() { return this.storage.put('state', this.s); }

  /* 期限切れの掃除と月・日の切り替え（同期処理） */
  async tidy() {
    const s = this.s, t = this.now(), k = jst(t);
    for (const [c, v] of Object.entries(s.challenges)) if (v.expires < t) delete s.challenges[c];
    const codeFp = await this.codeFp();
    for (const [h, v] of Object.entries(s.sessions)) {
      if (v.expires < t) delete s.sessions[h];
      else if (v.via === 'code' && v.codeFp !== codeFp) delete s.sessions[h];                  // コードを変えたら予備ログインのセッションは無効
      else if (v.via === 'passkey' && !s.creds.some(c => c.id === v.credId)) delete s.sessions[h]; // 失効した端末のセッションは無効
    }
    if (s.usage.month !== k.month) s.usage = Object.assign(s.usage, { month: k.month, usd: 0, n: 0 });
    if (s.usage.day !== k.day) s.usage = Object.assign(s.usage, { day: k.day, dayN: 0 });
    for (const [id, r] of Object.entries(s.reservations)) {
      if (r.expires < t) { if (r.month === s.usage.month) { s.usage.usd += r.usd; s.usage.n += r.items; } delete s.reservations[id]; }
    }
  }
  reservedUsd() { return Object.values(this.s.reservations).reduce((a, r) => a + r.usd, 0); }
  reservedItems() { return Object.values(this.s.reservations).reduce((a, r) => a + r.items, 0); }
  async codeFp() { return this.env.SETUP_CODE ? (await hashToken('setup:' + this.env.SETUP_CODE)).slice(0, 22) : ''; }

  checkLock(kind) { if (this.s.locks[kind].until > this.now()) throw new Fail(429, 'locked', '失敗が続いたため一時的にロックしています。1時間後にもう一度お試しください'); }
  failed(kind) {
    const l = this.s.locks[kind], max = kind === 'code' ? CODE_MAX_FAILS : PASSKEY_MAX_FAILS;
    l.fails = (l.fails || 0) + 1;
    if (l.fails >= max) { l.until = this.now() + LOCK_MS; l.fails = 0; }
  }
  rateLimit(key, perMin) {
    const r = this.s[key], t = this.now();
    if (t - r.start > 60000) { r.start = t; r.n = 0; }
    if (++r.n > perMin) throw new Fail(429, 'rate_limited', '短時間に要求が多すぎます。少し待ってからお試しください');
  }
  newChallenge(type) {
    const keys = Object.keys(this.s.challenges);
    if (keys.length >= MAX_CHALLENGES) keys.sort((a, b) => this.s.challenges[a].expires - this.s.challenges[b].expires).slice(0, keys.length - MAX_CHALLENGES + 1).forEach(k => delete this.s.challenges[k]);
    const c = randomB64u(32); this.s.challenges[c] = { type, expires: this.now() + CHALLENGE_MS }; return c;
  }
  takeChallenge(credential, type) {
    let cd;
    try { const v = String(credential.response.clientDataJSON); cd = JSON.parse(atob(v.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - v.length % 4) % 4))); }
    catch (e) { throw new Fail(400, 'bad_request', '認証データの形式が正しくありません'); }
    const ch = this.s.challenges[cd.challenge];
    if (!ch || ch.type !== type) throw new Fail(400, 'challenge_expired', '確認の有効期限が切れました。もう一度お試しください');
    delete this.s.challenges[cd.challenge]; // 一度しか使えない（リプレイ防止）
    return cd.challenge;
  }
  async session(token) {
    const h = token ? await hashToken(token) : '';
    const v = h && this.s.sessions[h];
    if (!v || v.expires < this.now()) throw new Fail(401, 'login_required', 'Face ID / Touch ID での本人確認が必要です');
    v.lastUsed = this.now();
    return v;
  }
  /* 登録コードが今使えるか（使い捨て・総当たりロック・照合） */
  async useCode(code, purpose) {
    this.checkLock('code');
    if (!this.env.SETUP_CODE || !sameSecret(code, this.env.SETUP_CODE)) { this.failed('code'); await this.save(); throw new Fail(401, 'bad_setup_code', '登録コードが正しくありません'); }
    const fp = await this.codeFp();
    const allowReuse = String(this.env.ALLOW_CODE_LOGIN || '') === 'true';
    if (!allowReuse && this.s.usedCodes.includes(fp)) throw new Fail(403, 'code_used', 'この登録コードは使用済みです（端末の登録に使われました）。新しい端末の登録や予備ログインには、中継サーバーの登録コードを新しい値に変更してください');
    if (purpose === 'register' && this.s.creds.length >= (Number(this.env.MAX_DEVICES) || DEFAULT_MAX_DEVICES)) throw new Fail(400, 'too_many', '登録できる端末の上限に達しています。不要な端末を削除してください');
    return fp;
  }
  async issue(via, credId, codeFp) {
    const token = randomB64u(32);
    this.s.sessions[await hashToken(token)] = { created: this.now(), expires: this.now() + SESSION_MS, via, credId: credId || null, codeFp: codeFp || null };
    return { token, expires: this.now() + SESSION_MS };
  }
  rp() { return { rpId: this.env.RP_ID || 'kanoarisa0-ctrl.github.io', origins: String(this.env.ALLOWED_ORIGINS || 'https://kanoarisa0-ctrl.github.io').split(',').map(x => x.trim()).filter(Boolean) }; }
  devices() { return this.s.creds.map(c => ({ id: c.id.slice(0, 12), name: c.name, createdAt: c.createdAt, lastUsed: c.lastUsed || null })); }

  async op(name, a) {
    await this.load();
    await this.tidy();
    const s = this.s;
    if (['regOptions', 'regVerify', 'loginOptions', 'loginVerify', 'codeLogin'].includes(name)) this.rateLimit('authRate', AUTH_RATE_PER_MIN);
    switch (name) {
      case 'regOptions': {
        await this.useCode(a.setupCode, 'register');
        const challenge = this.newChallenge('reg'); await this.save();
        return { challenge, rpId: this.rp().rpId, userId: s.userId || (s.userId = randomB64u(16)), exclude: s.creds.map(c => c.id) };
      }
      case 'regVerify': {
        const fp = await this.useCode(a.setupCode, 'register');
        const challenge = this.takeChallenge(a.credential, 'reg');
        let cred;
        try { cred = await verifyRegistration(Object.assign({ credential: a.credential, challenge }, this.rp())); }
        catch (e) { this.failed('passkey'); await this.save(); throw new Fail(400, 'verify_failed', '登録を確認できませんでした: ' + e.message); }
        s.creds = s.creds.filter(c => c.id !== cred.id).concat([Object.assign(cred, { name: String(a.name || '端末').slice(0, 40), createdAt: this.now() })]);
        if (!s.usedCodes.includes(fp)) s.usedCodes = s.usedCodes.concat([fp]).slice(-20); // このコードは使用済み
        s.locks.code.fails = 0;
        const r = await this.issue('passkey', cred.id);
        await this.save();
        return r;
      }
      case 'loginOptions': {
        this.checkLock('passkey');
        if (!s.creds.length) throw new Fail(400, 'not_registered', 'まだ端末が登録されていません。設定画面で登録してください');
        const challenge = this.newChallenge('login'); await this.save();
        return { challenge, rpId: this.rp().rpId, allow: s.creds.map(c => c.id) };
      }
      case 'loginVerify': {
        this.checkLock('passkey');
        const challenge = this.takeChallenge(a.credential, 'login');
        const stored = s.creds.find(c => c.id === a.credential.id);
        if (!stored) { this.failed('passkey'); await this.save(); throw new Fail(401, 'unknown_credential', '登録されていない（または削除された）認証情報です'); }
        try { const r = await verifyAssertion(Object.assign({ credential: a.credential, challenge, stored }, this.rp())); stored.signCount = r.signCount; }
        catch (e) { this.failed('passkey'); await this.save(); throw new Fail(401, 'verify_failed', '本人確認に失敗しました: ' + e.message); }
        s.locks.passkey.fails = 0; stored.lastUsed = this.now();
        const r = await this.issue('passkey', stored.id);
        await this.save();
        return r;
      }
      case 'codeLogin': {
        // パスキーが使えない環境向けの予備のログイン。登録コードが使用済みなら使えない（ALLOW_CODE_LOGIN="true" を除く）
        const fp = await this.useCode(a.setupCode, 'login');
        s.locks.code.fails = 0;
        const r = await this.issue('code', null, fp);
        await this.save();
        return r;
      }
      case 'devices': {
        await this.session(a.token); await this.save();
        return { devices: this.devices() };
      }
      case 'revokeDevice': {
        await this.session(a.token);
        const before = s.creds.length;
        s.creds = s.creds.filter(c => c.id.slice(0, 12) !== String(a.deviceId || ''));
        if (s.creds.length === before) throw new Fail(404, 'not_found', '指定した端末が見つかりません');
        await this.tidy(); // 失効した端末のセッションも消す
        await this.save();
        return { devices: this.devices() };
      }
      case 'logoutAll': {
        await this.session(a.token);
        s.sessions = {}; await this.save();
        return { ok: true };
      }
      case 'status': {
        await this.session(a.token); await this.save();
        return { month: s.usage.month, spentUsd: s.usage.usd, reservedUsd: this.reservedUsd(), monthReceipts: s.usage.n, todayReceipts: s.usage.dayN, devices: this.devices(), sessions: Object.keys(s.sessions).length, codeLoginAllowed: String(this.env.ALLOW_CODE_LOGIN || '') === 'true' || !s.usedCodes.includes(await this.codeFp()) };
      }
      case 'reserve': {
        await this.session(a.token);
        this.rateLimit('rate', RATE_PER_MIN);
        const budget = Number(a.budgetUsd) || 0, worst = Number(a.worstUsd) || 0, items = Number(a.items) || 0;
        // ここから確定まで await を挟まない（同時要求でも上限を超えないため）
        if (s.usage.usd + this.reservedUsd() + worst > budget) { await this.save(); throw new Fail(402, 'budget_exceeded', '今月の利用上限（' + budget + 'ドル）に達するため読み取りを止めました。画像は端末に保存されています。'); }
        if (s.usage.dayN + this.reservedItems() + items > (Number(a.dailyMax) || 200)) { await this.save(); throw new Fail(429, 'daily_limit', '1日の読み取り枚数の上限に達しました'); }
        const id = randomB64u(12);
        s.reservations[id] = { usd: worst, items, month: s.usage.month, expires: this.now() + RESERVE_MS };
        await this.save();
        return { reservation: id };
      }
      case 'settle': {
        const r = s.reservations[a.reservation];
        if (!r) return { ok: false };
        delete s.reservations[a.reservation];
        const usd = Math.max(0, Number(a.actualUsd) || 0);
        if (r.month === s.usage.month) { s.usage.usd += usd; s.usage.n += r.items; }
        s.usage.dayN += r.items;
        await this.save();
        return { ok: true, spentUsd: s.usage.usd };
      }
      case 'syncAuth': {
        // 同期の要求ごとの本人確認。利用者ID（ログインした本人のID）を返す。保存（書き込み）は回数の記録だけ
        const v = await this.session(a.token);
        // 外部に渡す設定の変更（link.js）は、30日有効のログインだけでは足りず、直前の本人確認を求める
        if (a.freshMs && this.now() - v.created > a.freshMs) throw new Fail(403, 'reauth_required', 'もう一度 Face ID / Touch ID で本人確認をしてください');
        this.rateLimit('syncRate', SYNC_RATE_PER_MIN);
        const day = jst(this.now()).day;
        if (s.syncDay.day !== day) s.syncDay = { day, n: 0 };
        const max = Number(this.env.SYNC_DAILY_MAX) || DEFAULT_SYNC_DAILY_MAX;
        if (++s.syncDay.n > max) { await this.save(); throw new Fail(429, 'sync_daily_limit', '今日の同期の回数の上限に達しました。明日、自動で再開します（無料枠を超えないための上限です。データは端末に残っています）'); }
        if (!s.userId) s.userId = randomB64u(16);
        await this.save();
        return { uid: s.userId };
      }
      default: throw new Fail(404, 'not_found', '不明な操作です');
    }
  }
}

/* Cloudflare Durable Object の本体（GuardCore を包むだけ）。要求は1つずつ順番に処理される */
export class Guard {
  constructor(state, env) { this.core = new GuardCore(state.storage, env); }
  async fetch(request) {
    const { op, args } = await request.json();
    try { return Response.json(await this.core.op(op, args || {})); }
    catch (e) { return Response.json({ error: e.code || 'internal', message: e.status ? e.message : '内部エラー' }, { status: e.status || 500 }); }
  }
}
