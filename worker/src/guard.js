/* Guard — 本人認証と利用上限を一か所で管理する Durable Object（Cloudflare）。
   すべての要求がこの1つのインスタンスで「順番に」処理されるため、同時に複数の読み取りが来ても月の上限を超えない。
   - パスキー（Face ID / Touch ID）の登録・認証、セッション（30日）の発行・失効
   - 利用額の「予約 → 確定」: API を呼ぶ前に最悪の場合の費用を予約し、上限を超えるなら拒否。呼んだ後に実費で確定
     （確定されないまま期限切れになった予約は、安全側に最悪の費用で計上する）
   - 登録コードの総当たり防止（失敗5回で1時間ロック）、1分あたりの要求数の制限
   状態はすべてこのオブジェクトのストレージにだけ保存する（APIキーは保存しない）。 */
import { verifyRegistration, verifyAssertion, randomB64u, hashToken } from './webauthn.js';

const DAY = 86400000;
const SESSION_MS = 30 * DAY, CHALLENGE_MS = 5 * 60000, RESERVE_MS = 3 * 60000;
const MAX_FAILS = 5, LOCK_MS = 3600000, RATE_PER_MIN = 20, MAX_CREDS = 10;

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
    this.s = Object.assign({ creds: [], sessions: {}, challenges: {}, usage: { month: '', usd: 0, n: 0, day: '', dayN: 0 }, reservations: {}, lock: { fails: 0, until: 0 }, rate: { start: 0, n: 0 } }, s);
    return this.s;
  }
  save() { return this.storage.put('state', this.s); }

  /* 期限切れの掃除と月・日の切り替え（同期処理） */
  tidy() {
    const s = this.s, t = this.now(), k = jst(t);
    for (const [c, v] of Object.entries(s.challenges)) if (v.expires < t) delete s.challenges[c];
    for (const [h, v] of Object.entries(s.sessions)) if (v.expires < t) delete s.sessions[h];
    if (s.usage.month !== k.month) s.usage = Object.assign(s.usage, { month: k.month, usd: 0, n: 0 });
    if (s.usage.day !== k.day) s.usage = Object.assign(s.usage, { day: k.day, dayN: 0 });
    for (const [id, r] of Object.entries(s.reservations)) {
      if (r.expires < t) { if (r.month === s.usage.month) { s.usage.usd += r.usd; s.usage.n += r.items; } delete s.reservations[id]; }
    }
  }
  reservedUsd() { return Object.values(this.s.reservations).reduce((a, r) => a + r.usd, 0); }
  reservedItems() { return Object.values(this.s.reservations).reduce((a, r) => a + r.items, 0); }

  checkLock() { if (this.s.lock.until > this.now()) throw new Fail(429, 'locked', '失敗が続いたため一時的にロックしています。1時間後にもう一度お試しください'); }
  failed() {
    const l = this.s.lock; l.fails = (l.fails || 0) + 1;
    if (l.fails >= MAX_FAILS) { l.until = this.now() + LOCK_MS; l.fails = 0; }
  }
  newChallenge(type) { const c = randomB64u(32); this.s.challenges[c] = { type, expires: this.now() + CHALLENGE_MS }; return c; }
  takeChallenge(credential, type) {
    let cd;
    try { cd = JSON.parse(atob(String(credential.response.clientDataJSON).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - String(credential.response.clientDataJSON).length % 4) % 4))); } catch (e) { throw new Fail(400, 'bad_request', '認証データの形式が正しくありません'); }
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
  rateLimit() {
    const r = this.s.rate, t = this.now();
    if (t - r.start > 60000) { r.start = t; r.n = 0; }
    if (++r.n > RATE_PER_MIN) throw new Fail(429, 'rate_limited', '短時間に要求が多すぎます。少し待ってからお試しください');
  }
  rp() { return { rpId: this.env.RP_ID || 'kanoarisa0-ctrl.github.io', origins: String(this.env.ALLOWED_ORIGINS || 'https://kanoarisa0-ctrl.github.io').split(',').map(x => x.trim()).filter(Boolean) }; }

  async op(name, a) {
    await this.load();
    this.tidy();
    const s = this.s;
    switch (name) {
      case 'regOptions': {
        this.checkLock();
        if (!this.env.SETUP_CODE || !sameSecret(a.setupCode, this.env.SETUP_CODE)) { this.failed(); await this.save(); throw new Fail(401, 'bad_setup_code', '登録コードが正しくありません'); }
        if (s.creds.length >= MAX_CREDS) throw new Fail(400, 'too_many', '登録できる端末の上限に達しています');
        const challenge = this.newChallenge('reg'); await this.save();
        return { challenge, rpId: this.rp().rpId, userId: s.userId || (s.userId = randomB64u(16)), exclude: s.creds.map(c => c.id) };
      }
      case 'regVerify': {
        this.checkLock();
        if (!this.env.SETUP_CODE || !sameSecret(a.setupCode, this.env.SETUP_CODE)) { this.failed(); await this.save(); throw new Fail(401, 'bad_setup_code', '登録コードが正しくありません'); }
        const challenge = this.takeChallenge(a.credential, 'reg');
        let cred;
        try { cred = await verifyRegistration(Object.assign({ credential: a.credential, challenge }, this.rp())); }
        catch (e) { this.failed(); await this.save(); throw new Fail(400, 'verify_failed', '登録を確認できませんでした: ' + e.message); }
        s.creds = s.creds.filter(c => c.id !== cred.id).concat([Object.assign(cred, { name: String(a.name || '端末').slice(0, 40), createdAt: this.now() })]);
        s.lock.fails = 0;
        const token = randomB64u(32);
        s.sessions[await hashToken(token)] = { created: this.now(), expires: this.now() + SESSION_MS, credId: cred.id };
        await this.save();
        return { token, expires: this.now() + SESSION_MS };
      }
      case 'loginOptions': {
        this.checkLock();
        if (!s.creds.length) throw new Fail(400, 'not_registered', 'まだ端末が登録されていません。設定画面で登録してください');
        const challenge = this.newChallenge('login'); await this.save();
        return { challenge, rpId: this.rp().rpId, allow: s.creds.map(c => c.id) };
      }
      case 'loginVerify': {
        this.checkLock();
        const challenge = this.takeChallenge(a.credential, 'login');
        const stored = s.creds.find(c => c.id === a.credential.id);
        if (!stored) { this.failed(); await this.save(); throw new Fail(401, 'unknown_credential', '登録されていない認証情報です'); }
        try { const r = await verifyAssertion(Object.assign({ credential: a.credential, challenge, stored }, this.rp())); stored.signCount = r.signCount; }
        catch (e) { this.failed(); await this.save(); throw new Fail(401, 'verify_failed', '本人確認に失敗しました: ' + e.message); }
        s.lock.fails = 0;
        const token = randomB64u(32);
        s.sessions[await hashToken(token)] = { created: this.now(), expires: this.now() + SESSION_MS, credId: stored.id };
        await this.save();
        return { token, expires: this.now() + SESSION_MS };
      }
      case 'codeLogin': {
        // パスキーが使えない環境（ホーム画面アプリでの不具合等）向けの予備のログイン。登録コード（長い乱数）が必要で、失敗5回で1時間ロック
        this.checkLock();
        if (!this.env.SETUP_CODE || !sameSecret(a.setupCode, this.env.SETUP_CODE)) { this.failed(); await this.save(); throw new Fail(401, 'bad_setup_code', '登録コードが正しくありません'); }
        s.lock.fails = 0;
        const token = randomB64u(32);
        s.sessions[await hashToken(token)] = { created: this.now(), expires: this.now() + SESSION_MS, credId: 'setup-code' };
        await this.save();
        return { token, expires: this.now() + SESSION_MS };
      }
      case 'logoutAll': {
        await this.session(a.token);
        s.sessions = {}; await this.save();
        return { ok: true };
      }
      case 'status': {
        await this.session(a.token); await this.save();
        return { month: s.usage.month, spentUsd: s.usage.usd, reservedUsd: this.reservedUsd(), monthReceipts: s.usage.n, todayReceipts: s.usage.dayN, devices: s.creds.map(c => ({ name: c.name, createdAt: c.createdAt })), sessions: Object.keys(s.sessions).length };
      }
      case 'reserve': {
        await this.session(a.token);
        this.rateLimit();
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
