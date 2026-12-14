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
/* env.SYNC の代わり（idFromName / get → fetch） */
export function syncNs(env, file) {
  const { storage, db } = sqliteStorage(file);
  const obj = new SyncStore({ storage }, env);
  return { db, idFromName: n => n, get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }) };
}
