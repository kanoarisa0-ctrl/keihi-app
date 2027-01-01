/* SyncStore — iPhone と Mac の同期のサーバー側（Cloudflare Durable Object の SQLite。無料プランで使える）。
   アプリ側は js/cloud.js（Cloudflare 用の通信）。Supabase 版（docs/supabase/schema.sql の records と sync_push）と同じ規則にしてある：
   - records：アプリの全データ（取引 tx・領収書 rc・その他 misc）を1行1件。本体は data（JSON の文字列）
   - rev：行が追加・更新されるたびに付く、単調に増える番号。各端末は「前回どこまで受け取ったか」を rev で覚える
   - 送信（push）は「前回受け取った rev（base_rev）」付き。サーバーの rev と一致する場合だけ書き込み、違えば書き込まずに競合と現在の行を返す
   - 削除は論理削除だけ（deleted・data.del）。行や画像を消す操作そのものを用意しない（誤操作・不具合で消えないように）
   - 画像・PDF は blobs に 1MB ずつ分けて保存（1行の上限 8MB より十分小さくする）。
     無料プランは「1オブジェクト 1GB」との記載もあるため、画像の本体は8つのオブジェクト（blob-0〜7）に分けて置く。
     容量の合計の確認と記録は records と同じオブジェクト（owner）で行う（reserveBlob → 各オブジェクトの storeBlob）
   - すべての要求はこの1つのオブジェクトで順番に処理される（同時の送信でも rev の順番が崩れない・取りこぼしが無い）
   - 容量の上限（既定 4GB。無料プランの Durable Objects の保存は全体で 5GB）を超える画像は受け付けない（エラーで止まり、課金されない）
   本人確認は index.js が Guard（guard.js）のセッションで行ってから、ここを呼ぶ */

import { LinkCore, studioOpen } from './link.js';

const KINDS = new Set(['tx', 'rc', 'misc']);
export const PART = 1024 * 1024;
export const MAX_ITEMS = 100;
export const MAX_PAGE = 200;
export const MAX_FILE = 25 * 1024 * 1024;
export const SHARDS = 8;
const SHARD_LIMIT = 900 * 1024 * 1024; // 1つのオブジェクトに置く画像の上限（1GB の手前）
/* 画像の置き場所（0〜7）。パスから決まる（後から変えない） */
export function shardOf(path) { let h = 2166136261; for (let i = 0; i < path.length; i++) { h ^= path.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h % SHARDS; }
const DEFAULT_LIMIT_MB = 4096;
const ID_RE = /^[\w.:@+-]{1,200}$/;            // アプリが作る ID（英数字・記号の一部）
const PATH_RE = /^[\w-]{1,64}\/[\w.%:@+-]{1,300}$/; // <利用者ID>/<領収書ID>（ID は encodeURIComponent 済み）

class Fail extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

export class SyncCore {
  /* sql: { exec(query, ...bindings) → { toArray() } }（Durable Object の ctx.storage.sql と同じ形。テストでは node:sqlite の代役） */
  constructor(sql, env, tx) {
    this.sql = sql; this.env = env || {};
    this.tx = tx || (f => f()); // 1回の送信・保存を「全部書くか、何も書かないか」にする（Durable Object の transactionSync）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      device_id TEXT, client_updated TEXT, rev INTEGER NOT NULL, server_updated INTEGER NOT NULL, PRIMARY KEY (kind, id))`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS records_rev ON records (rev)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS blobs (path TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, part))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS blob_meta (path TEXT PRIMARY KEY, mime TEXT, size INTEGER NOT NULL, parts INTEGER NOT NULL, updated INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS blob_acct (path TEXT PRIMARY KEY, size INTEGER NOT NULL, updated INTEGER NOT NULL)');
  }
  rows(q, ...b) { return this.sql.exec(q, ...b).toArray(); }
  one(q, ...b) { return this.rows(q, ...b)[0] || null; }
  get(k) { const r = this.one('SELECT v FROM meta WHERE k = ?', k); return r ? Number(r.v) : 0; }
  set(k, v) { this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); }
  nextRev() { const n = this.get('rev') + 1; this.set('rev', n); return n; }
  /* 画像は上限より少し手前（上限の10%、最大256MB）で止め、残りを取引などの内容のために空けておく（画像でいっぱいになっても内容の同期は続く） */
  reserveBytes() { return Math.min(256 * 1024 * 1024, Math.floor(this.limitBytes() * 0.1)); }
  limitBytes() { const mb = Number(this.env.SYNC_STORAGE_LIMIT_MB); return (mb > 0 ? mb : DEFAULT_LIMIT_MB) * 1024 * 1024; }
  /* 使用量は件数・バイト数を meta に足し引きして持つ（毎回すべての行を数えると、無料枠の「読み取り行数」を使い切るため） */
  usage() {
    const rb = this.get('rbytes'), fb = this.get('fbytes');
    return { records: this.get('rcount'), recordBytes: rb, files: this.get('fcount'), fileBytes: fb, totalBytes: rb + fb, limitBytes: this.limitBytes() };
  }
  static pub(r) {
    let data = {}; try { data = JSON.parse(r.data); } catch (e) { /* 壊れた行は空として返す（消さない） */ }
    return { kind: r.kind, id: r.id, data, deleted: !!r.deleted, rev: Number(r.rev), device_id: r.device_id, client_updated: r.client_updated };
  }

  /* 受信：after より新しい行を rev の順に */
  pull(after, limit) {
    const a = Math.max(0, Math.floor(Number(after) || 0));
    const n = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(limit) || MAX_PAGE)));
    return { rows: this.rows('SELECT kind, id, data, deleted, rev, device_id, client_updated FROM records WHERE rev > ? ORDER BY rev ASC LIMIT ?', a, n).map(SyncCore.pub) };
  }

  /* 送信：Supabase 版の sync_push と同じ。戻り値は items と同じ順番の [{kind, id, rev, conflict, row}] */
  push(items) { return this.tx(() => this.pushTx(items)); }
  pushTx(items) {
    if (!Array.isArray(items) || items.length > MAX_ITEMS) throw new Fail(400, 'bad_request', '一度に送れるのは ' + MAX_ITEMS + ' 件までです');
    for (const it of items) {
      if (!it || !KINDS.has(it.kind) || typeof it.id !== 'string' || !ID_RE.test(it.id) || !it.data || typeof it.data !== 'object' || Array.isArray(it.data)) throw new Fail(400, 'bad_request', '送信内容の形式が正しくありません');
    }
    // 容量の上限：データの行だけでも上限を超える場合は止める（画像は putBlob で別に確認）
    const u = this.usage();
    const add = items.reduce((a, it) => a + JSON.stringify(it.data).length, 0);
    if (u.totalBytes + add > u.limitBytes) throw new Fail(413, 'quota_exceeded', '同期サーバーの保存容量の上限（quota）に達しました');
    const out = [];
    const now = Date.now();
    for (const it of items) {
      const base = it.base_rev == null || it.base_rev === '' ? null : Number(it.base_rev);
      const cur = this.one('SELECT kind, id, data, deleted, rev, device_id, client_updated FROM records WHERE kind = ? AND id = ?', it.kind, it.id);
      const deleted = it.deleted ? 1 : 0, dev = it.device_id == null ? null : String(it.device_id).slice(0, 80), cu = it.client_updated == null ? null : String(it.client_updated).slice(0, 40);
      if (!cur) {
        const rev = this.nextRev(), txt = JSON.stringify(it.data);
        this.set('rcount', this.get('rcount') + 1); this.set('rbytes', this.get('rbytes') + txt.length);
        this.sql.exec('INSERT INTO records (kind, id, data, deleted, device_id, client_updated, rev, server_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', it.kind, it.id, txt, deleted, dev, cu, rev, now);
        out.push({ kind: it.kind, id: it.id, rev, conflict: false });
      } else if (base == null || !Number.isFinite(base) || Number(cur.rev) !== base) {
        out.push({ kind: it.kind, id: it.id, conflict: true, row: SyncCore.pub(cur) });
      } else {
        let data = it.data;
        if (it.merge) { let old = {}; try { old = JSON.parse(cur.data); } catch (e) { /* 空として重ねる */ } data = Object.assign({}, old, it.data); }
        const rev = this.nextRev(), txt = JSON.stringify(data);
        this.set('rbytes', this.get('rbytes') + txt.length - String(cur.data).length);
        this.sql.exec('UPDATE records SET data = ?, deleted = ?, device_id = ?, client_updated = ?, rev = ?, server_updated = ? WHERE kind = ? AND id = ?', txt, deleted, dev, cu, rev, now, it.kind, it.id);
        out.push({ kind: it.kind, id: it.id, rev, conflict: false });
      }
    }
    return { results: out };
  }

  checkPath(uid, path) { if (!PATH_RE.test(path) || path.split('/')[0] !== uid) throw new Fail(403, 'forbidden', 'この場所には保存・取得できません'); }
  /* owner：画像を置く前に、合計の容量を確認して記録する（同じ場所への送り直しは二重に数えない） */
  reserveBlob(uid, path, size) { return this.tx(() => this.reserveBlobTx(uid, path, size)); }
  reserveBlobTx(uid, path, size) {
    this.checkPath(uid, path);
    size = Number(size);
    if (!(size >= 0)) throw new Fail(400, 'bad_request', 'ファイルの大きさが不明です');
    if (size > MAX_FILE) throw new Fail(413, 'too_large', 'ファイルが大きすぎます（payload too large、1ファイル ' + (MAX_FILE / 1048576) + 'MB まで）');
    const old = this.one('SELECT size FROM blob_acct WHERE path = ?', path);
    const u = this.usage();
    if (u.totalBytes - (old ? Number(old.size) : 0) + size > u.limitBytes - this.reserveBytes()) throw new Fail(413, 'quota_exceeded', '同期サーバーの保存容量の上限（quota）に達しました');
    this.set('fbytes', this.get('fbytes') + size - (old ? Number(old.size) : 0));
    if (!old) this.set('fcount', this.get('fcount') + 1);
    this.sql.exec('INSERT INTO blob_acct (path, size, updated) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size, updated = excluded.updated', path, size, Date.now());
    return { ok: true };
  }
  /* blob-N：画像の本体を保存（同じ場所への保存は上書き＝送り直し） */
  storeBlob(uid, path, bytes, mime) { return this.tx(() => this.storeBlobTx(uid, path, bytes, mime)); }
  storeBlobTx(uid, path, bytes, mime) {
    this.checkPath(uid, path);
    const size = bytes.byteLength;
    if (size > MAX_FILE) throw new Fail(413, 'too_large', 'ファイルが大きすぎます（payload too large）');
    const old = this.one('SELECT size FROM blob_meta WHERE path = ?', path);
    const here = this.get('sbytes') - (old ? Number(old.size) : 0) + size;
    if (here > SHARD_LIMIT) throw new Fail(413, 'quota_exceeded', '同期サーバーの保存容量の上限（quota）に達しました（保存先の1つがいっぱいです）');
    const parts = Math.max(1, Math.ceil(size / PART));
    this.sql.exec('DELETE FROM blobs WHERE path = ? AND part >= ?', path, parts); // 送り直しで小さくなった場合の余りだけ（同じ画像の古い断片）
    for (let i = 0; i < parts; i++) {
      this.sql.exec('INSERT INTO blobs (path, part, data) VALUES (?, ?, ?) ON CONFLICT(path, part) DO UPDATE SET data = excluded.data', path, i, bytes.slice(i * PART, Math.min(size, (i + 1) * PART)));
    }
    this.set('sbytes', here);
    this.sql.exec('INSERT INTO blob_meta (path, mime, size, parts, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET mime = excluded.mime, size = excluded.size, parts = excluded.parts, updated = excluded.updated',
      path, String(mime || 'application/octet-stream').slice(0, 100), size, parts, Date.now());
    return { path, size };
  }
  getBlob(uid, path) {
    this.checkPath(uid, path);
    const m = this.one('SELECT mime, size, parts FROM blob_meta WHERE path = ?', path);
    if (!m) throw new Fail(404, 'not_found', '画像が見つかりません');
    const out = new Uint8Array(Number(m.size));
    let off = 0;
    for (const r of this.rows('SELECT part, data FROM blobs WHERE path = ? ORDER BY part ASC', path)) {
      const b = new Uint8Array(r.data instanceof ArrayBuffer ? r.data : r.data.buffer ? r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength) : r.data);
      out.set(b, off); off += b.byteLength;
    }
    if (off !== out.byteLength) throw new Fail(500, 'broken', '画像の一部が欠けています');
    return { bytes: out, mime: m.mime || 'application/octet-stream' };
  }
}

/* Cloudflare Durable Object の本体（SyncCore を包むだけ） */
export class SyncStore {
  constructor(state, env) { this.sql = state.storage.sql; this.env = env || {}; this.core = new SyncCore(this.sql, env, f => state.storage.transactionSync(f)); }
  get link() { return this.linkCore || (this.linkCore = new LinkCore(this.sql)); } // 使うときまで表も作らない
  async fetch(request) {
    const url = new URL(request.url), op = url.pathname.slice(1), uid = request.headers.get('x-uid') || '';
    try {
      if (!uid) throw new Fail(401, 'login_required', '本人確認が必要です');
      if (op === 'pull') {
        const r = this.core.pull(url.searchParams.get('after'), url.searchParams.get('limit'));
        const link = studioOpen(this.env) ? this.link.hint() : null;
        return Response.json(link ? Object.assign(r, { link }) : r);
      }
      if (op === 'link') { const b = await request.json(); return Response.json(await this.link.op(b.op, b.a || {}, this.core.get('rev'))); }
      if (op === 'push') return Response.json(this.core.push((await request.json()).items));
      if (op === 'usage') return Response.json(this.core.usage());
      if (op === 'reserve') return Response.json(this.core.reserveBlob(uid, url.searchParams.get('path') || '', url.searchParams.get('size')));
      if (op === 'put') return Response.json(this.core.storeBlob(uid, url.searchParams.get('path') || '', new Uint8Array(await request.arrayBuffer()), request.headers.get('content-type')));
      if (op === 'get') { const b = this.core.getBlob(uid, url.searchParams.get('path') || ''); return new Response(b.bytes, { headers: { 'content-type': b.mime } }); }
      throw new Fail(404, 'not_found', '不明な操作です');
    } catch (e) {
      return Response.json({ error: e.code || 'internal', message: e.status ? e.message : '内部エラー' }, { status: e.status || 500 });
    }
  }
}
