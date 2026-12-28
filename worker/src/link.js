/* link — ほかのアプリとのつながり（2026-12-24、K-47。設定が無い間は、すべて閉じている）
   1. 渡す側：PRIVATE STUDIO が、本人がアプリで「渡す」と決めた遠征と費用だけを読む（GET /studio-export/v1）
      - 返すのは、アプリが作って置いた「写し」だけ。同期の取引・領収書（records・blobs）は一切読まない。書き込めるのは受け取りの記録だけ
      - 鍵は PRIVATE STUDIO のサーバーが作って持つ。ここには照合用の値（鍵の文字列の SHA-256）だけを、本人確認の直後の本人が登録する
      - 一度読まれた費用が写しから無くなったら、消さずに同じ ID の 0円の行にして渡し続ける（取り込み先に古い金額を残さない）
   2. 受け取る側：MY FENCING の大会の一覧を読む（POST /v1/link/fencing/read）
      - 鍵はここで作り、LINK_SECRET で暗号化して保存する。鍵そのものは、応答にも記録にも出さない。読みに行く先は FENCING_URL に固定
   LinkCore は同期と同じ Durable Object の中で動くが、link_ で始まる表だけを使う */

export const MAX_ROWS = 5000, MAX_BYTES = 5 * 1024 * 1024;
const PART = 400000, MAX_YEN = 100000000, YEAR = 365 * 86400000, SWITCH = 86400000, SKEW = 5 * 60000, FRESH_MS = 10 * 60000;
const FORMAT = 'private-studio-common/1';
class Fail extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

const enc = s => new TextEncoder().encode(s);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc(s)));
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isId = s => typeof s === 'string' && s.length > 0 && s.length <= 200 && s === s.trim() && !/[\u0000-\u001f]/.test(s) && !s.startsWith('#');
const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/* 長さは秘密ではない（どちらも 64 文字）。途中で打ち切らずに最後まで比べる */
function sameHash(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

/* ---- 写し（渡してよい項目だけを、名前を決めて取り出す。知らない項目は捨てる） ---- */
const bad = m => new Fail(400, 'bad_copy', '写しの形式が正しくありません（' + m + '）');
const stampOf = o => { const t = typeof o.updated_at === 'string' ? Date.parse(o.updated_at) : NaN; return isNaN(t) ? {} : { updated_at: new Date(t).toISOString() }; };
const bare = o => { const { updated_at: _, ...r } = o; return r; };
/* 行の変更日時を決める。取り込み先は行ごとに新しいかを比べるので、内容が変わったのに日時が進まない・戻ることがないようにする。
   端末の時計は 5分まで信じる。日時の分からない行（完全に消した費用など）は、サーバーが初めて気づいた時刻にして、その後は変えない */
function dated(row, prev, now) {
  let t = Date.parse(row.updated_at); if (!(t <= now + SKEW)) t = isNaN(t) ? NaN : now;
  const p = prev ? Date.parse(prev.updated_at) : NaN, eq = !!prev && JSON.stringify(bare(prev)) === JSON.stringify(bare(row));
  if (eq) t = isNaN(t) ? p : Math.max(t, isNaN(p) ? t : p); else if (isNaN(t) || t <= p) t = Math.max(now, isNaN(p) ? 0 : p + 1);
  return Object.assign(bare(row), { updated_at: new Date(isNaN(t) ? now : t).toISOString() });
}
function cleanEvent(e) {
  if (!e || !isId(e.id) || !text(e.title, 200) || !isDate(e.starts_on)) throw bad('遠征');
  const o = { id: e.id, kind: ['competition', 'camp'].includes(e.kind) ? e.kind : 'other', title: text(e.title, 200), starts_on: e.starts_on };
  if (isDate(e.ends_on) && e.ends_on >= e.starts_on) o.ends_on = e.ends_on;
  if (text(e.place, 120)) o.place = text(e.place, 120);
  return Object.assign(o, stampOf(e));
}
function cleanCost(c) {
  if (!c || !isId(c.id) || !isId(c.event_id) || !isDate(c.spent_on) || !Number.isInteger(c.amount_yen) || c.amount_yen < 0 || c.amount_yen > MAX_YEN) throw bad('費用');
  return Object.assign({ id: c.id, event_id: c.event_id, spent_on: c.spent_on, category: text(c.category, 40) || 'その他', amount_yen: c.amount_yen }, stampOf(c));
}
const uniq = (list, f) => { if (!Array.isArray(list)) throw bad('一覧'); const m = new Map(); for (const x of list) { const o = f(x); if (m.has(o.id)) throw bad('ID の重複'); m.set(o.id, o); } return m; };
/* 両方の端末で違う内容に直され、本人の選択を待っているもの。何が保留中かだけを渡し、名前・金額は入れない。行は前に渡した内容のまま（1件も渡していなければ行は無い） */
function cleanHold(x, now) {
  if (!x || !['event', 'cost'].includes(x.kind) || !isId(x.id)) throw bad('保留');
  const t = Date.parse(x.since); return { kind: x.kind, id: x.id, since: new Date(t <= now + SKEW ? t : now).toISOString() };
}
const REASONS = ['rate_missing', 'bad_value', 'trip_no_start'];
/* アプリが送ってきた内容 a と、最後に読まれた写し base（無ければ null）から、次に渡す内容を作る。
   （行には updated_at＝アプリで最後に保存した日時が付く）
   a: {events, costs, ended: {ID: 対象から外れた日時}, hold: [今は金額を決められない費用 {id, last?}], live: [今ある遠征の ID], merged: [{id, into}＝MY FENCING の大会にまとめた遠征],
      gone: [ファイルで渡した後に無くなった・まとめた遠征の ID], skipped,
      on_hold: [{kind:'event'|'cost', id, since}＝本人の選択を待っているもの]} */
export function merge(a, base, prev, nowIso) {
  const now = Date.parse(nowIso), before = k => new Map(((prev || base || {})[k] || []).map(x => [x.id, x])), oldCosts = before('costs'), oldEvents = before('events'), fixed = new Set(), ended = a.ended || {};
  const costs = uniq(a.costs, cleanCost), events = uniq(a.events, cleanEvent), hold = new Map((a.hold || []).map(h => [h && h.id, h])), live = new Set(a.live || []);
  const waiting = uniq((a.on_hold || []).map(x => Object.assign({}, x)), x => cleanHold(x, now)), waits = (kind, id) => waiting.has(id) && waiting.get(id).kind === kind;
  const merged = new Map((a.merged || []).filter(m => m && isId(m.id) && isId(m.into)).map(m => [m.id, m.into]));
  for (const b of (base && base.costs) || []) if (!costs.has(b.id)) {
    if (hold.has(b.id)) { costs.set(b.id, b); fixed.add(b.id); } else costs.set(b.id, Object.assign(bare(b), { amount_yen: 0 }, stampOf({ updated_at: ended[b.id] })));
  }
  for (const [id, h] of hold) if (!costs.has(id) && h && h.last) costs.set(id, cleanCost(Object.assign({}, h.last, { id })));
  const refs = new Set([...costs.values()].filter(c => fixed.has(c.id)).map(c => c.event_id)); // 前の内容のまま渡す費用の結び付け先を、先に無くさない
  const at = new Map(((prev && prev.removed) || []).map(r => [r.id, r])), removed = new Map(((base && base.removed) || []).map(r => [r.id, r]));
  const drop = id => {
    const into = merged.get(id), same = r => r && (into ? r.merged_into === into : !merged.has(id)), old = [removed.get(id), at.get(id)].find(same);
    removed.set(id, old || Object.assign({ id, reason: into ? 'merged' : 'deleted' }, into ? { merged_into: into } : {}, { at: nowIso }));
  };
  for (const b of (base && base.events) || []) if (!events.has(b.id)) { if (live.has(b.id) || waits('event', b.id) || refs.has(b.id)) { events.set(b.id, b); fixed.add(b.id); } else drop(b.id); }
  for (const id of a.gone || []) if (isId(id) && !events.has(id) && !live.has(id)) drop(id);
  for (const id of [...removed.keys()]) if (merged.has(id)) drop(id); // まとめた先を変えた
  for (const id of [...removed.keys()]) if (events.has(id) || live.has(id) || waits('event', id)) removed.delete(id); // ごみ箱から戻した
  const reasons = {}; let count = 0;
  for (const k of REASONS) { const n = Math.floor(Number(a.skipped && a.skipped[k]) || 0); if (n > 0) { reasons[k] = n; count += n; } }
  const out = (m, old) => [...m.values()].map(x => (fixed.has(x.id) && x.updated_at ? x : dated(x, old.get(x.id), now))).sort(byId);
  return { events: out(events, oldEvents), costs: out(costs, oldCosts), removed: [...removed.values()].sort(byId), on_hold: [...waiting.values()].sort(byId), not_exported: { count, reasons } };
}
export const countsOf = c => ({ events: c.events.length, trips: 0, costs: c.costs.length, costs_total_yen: c.costs.reduce((s, x) => s + x.amount_yen, 0), removed: c.removed.length });

/* 受け取りの記録：決まった項目の数字だけ（名前・金額が送られてきても捨てる） */
const NUMS = ['received', 'added', 'updated', 'same', 'stale', 'to_check', 'rejected'];
function cleanReceipt(b, nowIso) {
  if (!b || typeof b.snapshot_id !== 'string' || !['ok', 'partial', 'failed'].includes(b.status)) throw new Fail(400, 'bad_receipt', '受け取りの記録の形式が正しくありません');
  const o = { snapshot_id: b.snapshot_id, at: nowIso, status: b.status };
  if (typeof b.error === 'string' && /^[\w-]{1,40}$/.test(b.error)) o.error = b.error;
  for (const k of ['events', 'trips', 'costs']) { o[k] = {}; for (const n of NUMS) { const v = Number(b[k] && b[k][n]); o[k][n] = Number.isInteger(v) && v >= 0 && v <= 100000 ? v : 0; } }
  return o;
}

/* ---- 保存と判定（Durable Object の中で、順番に1つずつ動く） ---- */
export class LinkCore {
  constructor(sql, now) {
    this.sql = sql; this.now = now || (() => Date.now()); this.rate = { start: 0, n: 0 }; this.gen = 0;
    sql.exec('CREATE TABLE IF NOT EXISTS link_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS link_doc (k TEXT NOT NULL, part INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (k, part))');
  }
  iso() { return new Date(this.now()).toISOString(); }
  get(k) { const r = this.sql.exec('SELECT v FROM link_kv WHERE k = ?', k).toArray()[0]; return r ? JSON.parse(r.v) : null; }
  set(k, v) { this.gen++; this.sql.exec('INSERT INTO link_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)); }
  doc(k) { const r = this.sql.exec('SELECT v FROM link_doc WHERE k = ? ORDER BY part ASC', k).toArray(); return r.length ? JSON.parse(r.map(x => x.v).join('')) : null; }
  setDoc(k, v) {
    this.sql.exec('DELETE FROM link_doc WHERE k = ?', k);
    if (v == null) return;
    const s = JSON.stringify(v);
    for (let i = 0; i * PART < s.length; i++) this.sql.exec('INSERT INTO link_doc (k, part, v) VALUES (?, ?, ?)', k, i, s.slice(i * PART, (i + 1) * PART));
  }

  /* --- 渡す側 --- */
  keys() { return ((this.get('studio') || {}).keys) || []; }
  active() { const t = this.now(); return this.keys().some(k => k.exp > t && (!k.until || k.until > t)); }
  /* 同期の受信の応答に付ける目印。登録が無い間は何も付けない（アプリは写しを作らない・送らない） */
  hint() { const c = this.get('copy'); return this.active() ? { studio: true, rev: c ? c.rev : -1, ver: c ? c.ver : '' } : null; }
  register(hash) {
    const h = String(hash || '').trim().toLowerCase(), t = this.now();
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Fail(400, 'bad_hash', '照合用の値は、0〜9 と a〜f の64文字です。PRIVATE STUDIO の画面からもう一度コピーしてください');
    const s = this.get('studio') || { keys: [], used: [] }, live = s.keys.filter(k => k.exp > t && (!k.until || k.until > t));
    if (s.used.includes(h)) throw new Fail(409, 'hash_used', 'この値は登録したことがあります。PRIVATE STUDIO で新しい鍵を作ってから、新しい値を貼ってください');
    // 前の鍵は、新しい鍵が初めて使われたとき、または1日後の早い方で止まる（入れ替えの間に読み取りが止まらないように）
    this.set('studio', { keys: [...live.slice(-1).map(k => Object.assign(k, { until: t + SWITCH })), { hash: h, at: t, exp: t + YEAR }], used: s.used.concat([h]).slice(-50) });
  }
  off() { const s = this.get('studio') || { used: [] }; this.set('studio', { keys: [], used: s.used }); this.set('copy', null); this.setDoc('copy', null); }
  auth(hash) {
    const t = this.now(), keys = this.keys(); let hit = null;
    for (const k of keys) if (sameHash(k.hash, String(hash || ''))) hit = k;
    if (!hit || (hit.until && hit.until <= t)) throw new Fail(401, 'key_invalid', '鍵が違います');
    if (hit.exp <= t) throw new Fail(401, 'key_expired', '鍵の期限が切れています');
    if (t - this.rate.start > 60000) this.rate = { start: t, n: 0 };
    if (++this.rate.n > 30) throw new Fail(429, 'rate_limited', '短時間に要求が多すぎます'); // 鍵の合った要求だけを数える（他人が数を使い切れないように）
    if (keys.length > 1 && hit === keys[keys.length - 1]) this.set('studio', Object.assign(this.get('studio'), { keys: [hit] }));
  }
  async put(a, serverRev) {
    for (;;) {
      if (!this.active()) throw new Fail(409, 'link_off', 'つながりが登録されていません');
      const cur = this.get('copy'), t = this.now(), nowIso = this.iso(), gen = this.gen;
      // 同期の内容がすべて届いた端末の写しだけを受け取る（片方の端末の古い内容で、新しい写しを戻さない）
      if (!a || a.rev !== serverRev || (cur && cur.rev > a.rev)) throw new Fail(409, 'stale', '先に同期が必要です');
      const c = merge(a, this.doc('served'), this.doc('copy'), nowIso), counts = countsOf(c);
      const meta = { rev: a.rev, ver: text(a.ver, 20), at: nowIso, counts };
      if (counts.events + counts.costs + counts.removed > MAX_ROWS || enc(JSON.stringify(c)).length > MAX_BYTES - 2000) meta.blocked = 'too_many';
      meta.snapshot_id = (await sha256(JSON.stringify([c.events.map(bare), c.costs.map(bare), c.removed, c.on_hold, c.not_exported]))).slice(0, 32);
      if (gen !== this.gen) continue; // 計算の間に読まれた・別の写しが届いた・つながりが切れた → 新しい状態で作り直す
      // 書き出し日時は「この中身の写しを作った時刻」。読まれた時刻にすると、後で作った予備のファイルより古い内容が新しいと判定されてしまう
      const same = cur && !cur.blocked && cur.snapshot_id === meta.snapshot_id;
      const after = Math.min((Date.parse(a.after) || 0) + 1, t + SKEW);
      meta.exported_at = same ? cur.exported_at : new Date(Math.max(t, after, cur ? Date.parse(cur.exported_at) : 0)).toISOString();
      if (!meta.blocked) this.setDoc('copy', c); // 番号が同じでも、行の変更日時は進んでいることがある
      this.set('copy', meta);
      return { ok: true, blocked: meta.blocked || null, counts };
    }
  }
  read(hash) {
    this.auth(hash);
    const m = this.get('copy');
    if (m && m.blocked) throw new Fail(422, m.blocked, '渡せる量（5,000行・5MB）を超えているため、渡していません');
    const c = m && this.doc('copy');
    if (!c) throw new Fail(503, 'no_copy', 'まだ写しがありません。MY FINANCE を開いて同期すると作られます');
    const log = this.get('served') || [];
    this.setDoc('served', c);
    this.set('served', log.filter(x => x.id !== m.snapshot_id).concat([{ id: m.snapshot_id, counts: m.counts, at: this.iso() }]).slice(-20));
    return Object.assign({ format: FORMAT, source: 'my_finance', exported_at: m.exported_at, snapshot_id: m.snapshot_id, data_as_of: m.at, counts: m.counts }, c);
  }
  receipt(hash, body) {
    this.auth(hash);
    const r = cleanReceipt(body, this.iso()), s = (this.get('served') || []).find(x => x.id === r.snapshot_id);
    if (!s) throw new Fail(409, 'unknown_snapshot', '渡した記録のない番号です');
    this.set('receipts', (this.get('receipts') || []).concat([Object.assign(r, { counts: s.counts })]).slice(-30));
    if (r.status !== 'failed') this.set('received_at', r.at); // 失敗が続いて上の記録から押し出されても、最後に取り込めた日時は残す
    return { ok: true };
  }
  studioStatus() {
    const t = this.now(), ks = this.keys(), k = ks[ks.length - 1], c = this.get('copy'), s = this.get('served') || [], rc = this.get('receipts') || [];
    return { on: this.active(), registeredAt: k ? k.at : null, expiresAt: k ? k.exp : null, switching: ks.length > 1 && ks[0].until > t, copy: c ? { at: c.at, counts: c.counts, blocked: c.blocked || null } : null,
      read: s.length ? s[s.length - 1] : null, receipt: rc.length ? rc[rc.length - 1] : null, receivedAt: this.get('received_at') || null };
  }

  /* --- 受け取る側（MY FENCING）。鍵は暗号化した文字列だけを保存する --- */
  fencingKey(e) { const f = this.get('fencing') || {}; this.set('fencing', Object.assign(f, { next: { box: e.box, hash: e.hash, at: this.now() } })); return this.fencingStatus(); }
  fencingBoxes() { const f = this.get('fencing') || {}; return [f.next, f.cur].filter(Boolean).map(k => ({ box: k.box, hash: k.hash })); }
  fencingOff() { this.set('fencing', null); this.setDoc('fencing', null); }
  fencingSave({ hash, list, error }) {
    const f = this.get('fencing') || {}, now = this.iso();
    if (![f.next, f.cur].some(k => k && k.hash === hash) && hash) throw new Fail(409, 'link_off', 'つながりが変わりました');
    if (error) { f.error = error; f.errorAt = now; }
    else {
      if (f.next && f.next.hash === hash) { f.cur = f.next; delete f.next; }
      const old = this.doc('fencing');
      // 中身が同じなら前の一覧のまま（書き出し日時が変わらないので、iPhone と Mac で作った遠征がまったく同じ内容になる）
      if (!old || old.snapshot_id !== list.snapshot_id) this.setDoc('fencing', list);
      f.readAt = now; f.error = null; f.errorAt = null;
    }
    this.set('fencing', f);
    return this.fencingStatus(true);
  }
  fencingStatus(withList) {
    const f = this.get('fencing') || {}, k = f.next || f.cur;
    const o = { on: !!f.cur, hash: k ? k.hash : null, keyAt: k ? k.at : null, waiting: !!f.next, readAt: f.readAt || null, error: f.error || null, errorAt: f.errorAt || null };
    if (withList) o.list = this.doc('fencing');
    return o;
  }

  async op(name, a, serverRev) {
    if (name === 'status') return { studio: this.studioStatus(), fencing: this.fencingStatus() };
    if (name === 'register') { this.register(a.hash); return this.studioStatus(); }
    if (name === 'off') { this.off(); return this.studioStatus(); }
    if (name === 'put') return this.put(a, serverRev);
    if (name === 'read') return this.read(a.hash);
    if (name === 'receipt') return this.receipt(a.hash, a.body);
    if (name === 'fencing') return this.fencingStatus(true);
    if (name === 'fencing-key') return this.fencingKey(a);
    if (name === 'fencing-boxes') return { boxes: this.fencingBoxes() };
    if (name === 'fencing-save') return this.fencingSave(a);
    if (name === 'fencing-off') { this.fencingOff(); return this.fencingStatus(); }
    throw new Fail(404, 'not_found', '不明な操作です');
  }
}

/* ---- 鍵の暗号化（Worker の側。Durable Object には暗号化した文字列だけを渡す） ---- */
const b64 = u => btoa(String.fromCharCode(...u)), unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const aes = async env => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc('link-key/1:' + env.LINK_SECRET)), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function seal(env, s) { const iv = crypto.getRandomValues(new Uint8Array(12)); return b64(iv) + '.' + b64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(env), enc(s)))); }
async function unseal(env, box) { const [iv, d] = String(box).split('.').map(unb64); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await aes(env), d)); }

/* ---- 受け口が開いているか（設定が1つでも足りなければ閉じる） ---- */
export const studioOpen = env => env.STUDIO_EXPORT === 'on' && !!env.SYNC;
function fencingUrl(env) {
  if (!env.SYNC || String(env.LINK_SECRET || '').length < 32) return null;
  let u; try { u = new URL(env.FENCING_URL); } catch (e) { return null; }
  return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) ? u.href : null;
}
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
async function link(env, op, a) {
  const res = await env.SYNC.get(env.SYNC.idFromName('owner')).fetch('https://sync/link', { method: 'POST', headers: { 'x-uid': 'link', 'content-type': 'application/json' }, body: JSON.stringify({ op, a: a || {} }) });
  const j = await res.json();
  if (!res.ok) throw new Fail(res.status, j.error, j.message);
  return j;
}
async function bodyOf(request, max) {
  const buf = Number(request.headers.get('content-length') || 0) > max ? null : await request.arrayBuffer();
  if (!buf || buf.byteLength > max) throw new Fail(413, 'too_large', '内容が大きすぎます');
  try { return JSON.parse(new TextDecoder().decode(buf)); } catch (e) { throw new Fail(400, 'bad_request', 'JSON ではありません'); }
}

/* ---- PRIVATE STUDIO のサーバーからの呼び出し（鍵が必要。ブラウザからは使えない） ---- */
export async function handleExport(request, env) {
  try {
    if (!studioOpen(env)) return json({ error: 'not_found' }, 404);
    if (request.headers.get('origin')) return json({ error: 'forbidden_origin' }, 403);
    const p = new URL(request.url).pathname, m = request.method;
    const key = /^Bearer ([\w.~+/=-]{32,200})$/.exec(request.headers.get('authorization') || '');
    if (!key) throw new Fail(401, 'key_invalid', '鍵が違います');
    const hash = await sha256(key[1]);
    if (p === '/studio-export/v1') return m === 'GET' ? json(await link(env, 'read', { hash })) : json({ error: 'read_only' }, 405);
    if (p === '/studio-export/v1/receipt') return m === 'POST' ? json(await link(env, 'receipt', { hash, body: await bodyOf(request, 20000) })) : json({ error: 'method_not_allowed' }, 405);
    return json({ error: 'not_found' }, 404);
  } catch (e) { return e.status ? json({ error: e.code, message: e.message }, e.status) : json({ error: 'internal' }, 500); }
}

/* ---- MY FENCING の大会の一覧を読む ---- */
function cleanList(j) {
  const no = c => new Fail(502, c, '');
  if (!j || j.format !== FORMAT || j.source !== 'my_fencing' || !Array.isArray(j.events) || !Array.isArray(j.removed) || typeof j.snapshot_id !== 'string') throw no('format');
  if (!j.counts || j.counts.events !== j.events.length || j.counts.removed !== j.removed.length || new Set(j.events.map(e => e && e.id)).size !== j.events.length) throw no('counts');
  if (j.events.length > MAX_ROWS || isNaN(Date.parse(j.exported_at))) throw no('format');
  const pick = (o, ks) => { const r = {}; for (const k of ks) if (o && typeof o[k] === 'string') r[k] = o[k].slice(0, 200); return r; };
  // 結果・順位などが混ざっていても、ここで捨てる。on_hold は、MY FENCING で本人がまだ日程などを選んでいない大会（行は前の内容のまま届く）
  return { format: FORMAT, source: 'my_fencing', exported_at: j.exported_at, snapshot_id: j.snapshot_id.slice(0, 100), data_as_of: text(j.data_as_of, 40),
    events: j.events.map(e => pick(e, ['id', 'kind', 'title', 'starts_on', 'ends_on', 'place', 'scope', 'entry'])), removed: j.removed.map(r => pick(r, ['id', 'reason', 'at'])).filter(r => r.id),
    on_hold: (Array.isArray(j.on_hold) ? j.on_hold : []).filter(x => x && x.kind === 'event').slice(0, MAX_ROWS).map(x => pick(x, ['kind', 'id', 'since'])).filter(x => x.id) };
}
async function fetchList(url, key, deps) {
  const f = (deps && deps.linkFetch) || fetch, wait = (deps && deps.wait) || (ms => new Promise(r => setTimeout(r, ms)));
  for (let i = 0; ; i++) {
    let res = null, body = '';
    // 転送には従わない（決めた住所のほかに鍵を送らない）
    try { res = await f(url, { headers: { authorization: 'Bearer ' + key, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15000) }); body = await res.text(); } catch (e) { res = null; }
    if (res && res.status === 503 && /"not_enabled"/.test(body)) throw new Fail(502, 'closed', ''); // 受け口を始めていない。試し直しても同じ
    if (!res || res.status >= 500 || res.status === 429) { if (i < 1) { await wait(2000); continue; } throw new Fail(502, 'network', ''); }
    if (res.status === 401 || res.status === 403) throw new Fail(502, (/"(key_expired|key_replaced)"/.exec(body) || [0, 'key'])[1], '');
    if (res.status !== 200) throw new Fail(502, 'closed', '');
    if (enc(body).length > MAX_BYTES) throw new Fail(502, 'format', '');
    let j; try { j = JSON.parse(body); } catch (e) { throw new Fail(502, 'format', ''); }
    return cleanList(j);
  }
}
async function readFencing(env, url, deps) {
  const { boxes } = await link(env, 'fencing-boxes');
  if (!boxes.length) throw new Fail(409, 'link_off', '先に、つなぐ準備をしてください');
  let error = 'network';
  for (const b of boxes) { // 新しい鍵が MY FENCING にまだ登録されていない間は、前の鍵で読む
    let key; try { key = await unseal(env, b.box); } catch (e) { error = 'secret'; continue; }
    try { return await link(env, 'fencing-save', { hash: b.hash, list: await fetchList(url, key, deps) }); }
    catch (e) { if (!e.status || e.status === 409) throw e; error = e.code; if (!/^key/.test(e.code)) break; }
  }
  return link(env, 'fencing-save', { error });
}

/* ---- 本人のアプリからの呼び出し。h.owner(fresh) で本人確認（fresh＝直前の本人確認が必要な操作） ---- */
export async function handleLink(request, env, url, h) {
  const p = url.pathname, m = request.method, so = studioOpen(env), fu = fencingUrl(env);
  if (!so && !fu) return json({ error: 'not_found' }, 404);
  const post = m === 'POST';
  if (m === 'GET' && p === '/v1/link/status') { await h.owner(); const s = await link(env, 'status'); return json({ studio: so ? s.studio : null, fencing: fu ? s.fencing : null }); }
  if (so && post && p === '/v1/link/studio/copy') { await h.owner(); return json(await link(env, 'put', await bodyOf(request, 8 * 1024 * 1024))); }
  if (so && post && p === '/v1/link/studio/register') { await h.owner(true); return json(await link(env, 'register', { hash: (await bodyOf(request, 1000)).hash })); }
  if (so && post && p === '/v1/link/studio/off') { await h.owner(); return json(await link(env, 'off')); }
  if (fu && m === 'GET' && p === '/v1/link/fencing') { await h.owner(); return json(await link(env, 'fencing')); }
  if (fu && post && p === '/v1/link/fencing/key') {
    await h.owner(true);
    const key = b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return json(await link(env, 'fencing-key', { box: await seal(env, key), hash: await sha256(key) }));
  }
  if (fu && post && p === '/v1/link/fencing/read') { await h.owner(); return json(await readFencing(env, fu, h.deps)); }
  if (fu && post && p === '/v1/link/fencing/off') { await h.owner(); return json(await link(env, 'fencing-off')); }
  return json({ error: 'not_found' }, 404);
}
export const FRESH = FRESH_MS;
