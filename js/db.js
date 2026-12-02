/* db.js — IndexedDB 永続化層（このアプリの唯一の保存先。ブラウザだけで完結し、外部サービス不要）
   オフライン時: IndexedDB のみで完結して動作する
   オンライン時: sync.js が任意で Supabase と同期する（Supabase は補助的な複数端末同期用で必須ではない）
*/
'use strict';
const DB = (() => {
  const DB_NAME = 'keihi-app', DB_VERSION = 3;
  const STORES = {
    misc: { keyPath: 'id' },           // 遠征・プロジェクト・設定・支援者・チケット利用など (_t で種別)
    tx: { keyPath: 'id' },             // 取引（支出・収入）
    rc: { keyPath: 'id' },             // 領収書メタデータ
    images: { keyPath: 'id' },         // 領収書の実画像/PDF（Blobそのもの）
    snaps: { keyPath: 'id' },          // 日次スナップショット（自動バックアップ）
    syncQueue: { keyPath: 'id', autoIncrement: true }, // Supabase 同期用の送信待ちキュー（任意機能）
  };
  let dbInstance = null, dbReady = false, initP = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(req.error || new Error('IndexedDB を開けませんでした'));
      req.onupgradeneeded = e => {
        const db = e.target.result;
        // 旧バージョンで使っていた不要なストアを削除
        for (const old of ['im', 'blobs', 'settings']) if (db.objectStoreNames.contains(old)) db.deleteObjectStore(old);
        for (const [name, opts] of Object.entries(STORES)) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opts);
        }
      };
      req.onblocked = () => console.warn('[DB] 他のタブでアップグレード待ちです。他のタブを閉じてください。');
      req.onsuccess = () => { dbInstance = req.result; dbReady = true; resolve(); };
    });
  }

  function query(storeName, mode, action) {
    return new Promise((res, rej) => {
      if (!dbInstance) return rej(new Error('DB not initialized'));
      try {
        const tx = dbInstance.transaction([storeName], mode);
        const store = tx.objectStore(storeName);
        const req = action(store);
        let result;
        req.onerror = () => rej(req.error || new Error('IndexedDB operation failed'));
        req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => res(result);
        tx.onerror = () => rej(tx.error || new Error('IndexedDB transaction failed'));
      } catch (e) { rej(e); }
    });
  }

  return {
    async init() { if (!dbReady) { if (!initP) initP = openDB(); await initP; } },
    isReady: () => dbReady,
    async get(store, key) { return query(store, 'readonly', s => s.get(key)); },
    async put(store, obj) { return query(store, 'readwrite', s => s.put(obj)); },
    async delete(store, key) { return query(store, 'readwrite', s => s.delete(key)); },
    async clear(store) { return query(store, 'readwrite', s => s.clear()); },
    async getAll(store) { return query(store, 'readonly', s => s.getAll()); },
    async getAllKeys(store) { return query(store, 'readonly', s => s.getAllKeys()); },
  };
})();

if (typeof module !== 'undefined') module.exports = { DB };
