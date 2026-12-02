/* db.js — IndexedDB + Supabase 統合データ層
   ローカルファースト: IndexedDB を主流、Supabase は同期用
   オフライン時: IndexedDB のみで動作
   オンライン時: 同期キューで自動同期
*/
'use strict';
const DB = (() => {
  const DB_NAME = 'keihi-app', DB_VERSION = 2;
  const STORES = {
    misc: {}, tx: { keyPath: 'id' }, rc: { keyPath: 'id' },
    im: { keyPath: 'id' }, settings: { keyPath: 'key' },
    syncQueue: { keyPath: 'id', autoIncrement: true },
    images: { keyPath: 'assetId' },
  };
  let dbInstance = null, dbReady = false;

  async function initDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(new Error('DB open failed: ' + req.error));
      req.onupgradeneeded = e => {
        const db = e.target.result;
        for (const [name, opts] of Object.entries(STORES)) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opts);
        }
      };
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
        req.onerror = () => rej(new Error(req.error));
        req.onsuccess = () => res(req.result);
        tx.onerror = () => rej(new Error(tx.error));
      } catch (e) { rej(e); }
    });
  }

  return {
    async init() { if (!dbReady) await initDB(); },
    async get(store, key) { return query(store, 'readonly', s => s.get(key)); },
    async put(store, obj) { return query(store, 'readwrite', s => s.put(obj)); },
    async delete(store, key) { return query(store, 'readwrite', s => s.delete(key)); },
    async clear(store) { return query(store, 'readwrite', s => s.clear()); },
    async getAll(store) { return query(store, 'readonly', s => s.getAll()); },
    async getAllKeys(store) { return query(store, 'readonly', s => s.getAllKeys()); },
    async keys(store) { return query(store, 'readonly', s => s.getAll()); },
  };
})();

/* 認証・同期フロー (Supabase対応)
   - ローカルでの一意ID生成
   - 同期キュー管理
   - 競合解決（ローカル優先）
*/
const Sync = (() => {
  let supClient = null, userId = null, syncEnabled = false;
  const Q = []; // メモリキュー（IndexedDB に永続）

  async function initSupabase(url, anonKey) {
    if (!window.supabase) throw new Error('Supabase SDK not loaded');
    supClient = window.supabase.createClient(url, anonKey);
    return supClient;
  }

  async function auth(email, password, isSignUp) {
    if (!supClient) throw new Error('Supabase not initialized');
    const method = isSignUp ? 'signUp' : 'signInWithPassword';
    const { data, error } = await supClient.auth[method]({ email, password });
    if (error) throw error;
    userId = data.user.id;
    return data.user;
  }

  async function queueOp(kind, table, op, data) {
    const item = { kind, table, op, data, ts: Date.now(), status: 'pending' };
    await DB.put('syncQueue', item);
    return item;
  }

  async function flushQueue() {
    if (!syncEnabled || !supClient) return;
    const queue = await DB.getAll('syncQueue');
    for (const q of queue) {
      if (q.status !== 'pending') continue;
      try {
        let res;
        if (q.op === 'insert' || q.op === 'upsert') res = await supClient.from(q.table).upsert(q.data);
        else if (q.op === 'update') res = await supClient.from(q.table).update(q.data).eq('id', q.data.id);
        else if (q.op === 'delete') res = await supClient.from(q.table).delete().eq('id', q.data.id);
        if (res.error) throw res.error;
        await DB.put('syncQueue', { ...q, status: 'synced' });
      } catch (e) {
        console.error('Sync error', q, e);
      }
    }
  }

  return {
    async initSupabase(url, anonKey) { return initSupabase(url, anonKey); },
    async auth(email, password, isSignUp) { return auth(email, password, isSignUp); },
    async queueOp(kind, table, op, data) { return queueOp(kind, table, op, data); },
    async flushQueue() { return flushQueue(); },
    isEnabled() { return syncEnabled; },
    setEnabled(v) { syncEnabled = v; },
    getUserId() { return userId; },
  };
})();

if (typeof module !== 'undefined') module.exports = { DB, Sync };
