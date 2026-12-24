/* テスト用：Cloudflare Durable Object の SQLite ストレージ（ctx.storage.sql と transactionSync）の代役を node:sqlite で作る。
   本番と同じ SyncStore クラスをそのまま動かすためのもの（worker/test と test/cfsync-e2e.js が使う） */
import { DatabaseSync } from 'node:sqlite';
import { SyncStore } from '../src/sync.js';

export function sqliteStorage(file) {
  const db = new DatabaseSync(file || ':memory:');
  const sql = { exec: (q, ...b) => { const rows = db.prepare(q).all(...b); return { toArray: () => rows }; } };
  return {
    db,
    storage: {
      sql,
      transactionSync(f) { db.exec('BEGIN'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    },
  };
}
/* env.SYNC の代わり（idFromName / get → fetch）。名前ごとに別のオブジェクト（別の SQLite）を作る＝本番と同じ */
export function syncNs(env) {
  const objs = new Map(), dbs = new Map();
  const of = name => { if (!objs.has(name)) { const { storage, db } = sqliteStorage(); objs.set(name, new SyncStore({ storage }, env)); dbs.set(name, db); } return objs.get(name); };
  const owner = of('owner');
  return { owner, db: dbs.get('owner'), dbs, idFromName: n => n, get: name => { const o = of(name); return { fetch: (url, init) => o.fetch(new Request(url, init)) }; } };
}
