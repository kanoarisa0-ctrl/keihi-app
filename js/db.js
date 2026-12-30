/* db.js — IndexedDB 永続化層（このアプリの唯一の保存先。ブラウザだけで完結し、外部サービス不要）
   オフライン時: IndexedDB のみで完結して動作する
   オンライン時: cloud.js が任意で Supabase と同期する（iPhone と Mac の同期用。必須ではない）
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
    syncQueue: { keyPath: 'id', autoIncrement: true }, // 同期の送信待ち（cloud.js。キー = '種類:ID'）
  };
  let dbInstance = null, dbReady = false, initP = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(req.error || new Error('IndexedDB を開けませんでした'));
      req.onupgradeneeded = e => {
        const db = e.target.result, from = e.oldVersion || 0;
        /* 版ごとの移行（上から順に適用）。新しい版を追加するときは DB_VERSION を上げ、ここに「既存データを残す」移行を追記する。
           既存ストア・既存データを削除する移行は書かないこと（CLAUDE.md「データを失わないための絶対ルール」） */
        if (from < 3) {
          /* 最初期の v2 では misc にキーの指定が無く、images のキーが assetId だった。形が違うと v3 の保存が失敗するため、
             中身をすべて読み出してから同じ名前で作り直し、id を付けて書き戻す（データは消さない）。
             v2 の im / blobs / settings ストアは中身が残っている可能性があるため削除せず残す */
          const t = e.target.transaction;
          const rebuild = (name, toRow) => {
            if (!db.objectStoreNames.contains(name)) return;
            const old = t.objectStore(name);
            if (old.keyPath === STORES[name].keyPath && !old.autoIncrement) return;
            const rows = [];
            old.openCursor().onsuccess = ev => {
              const c = ev.target.result;
              if (c) { const r = toRow(c.value, c.key); if (r) rows.push(r); c.continue(); return; }
              db.deleteObjectStore(name);
              const ns = db.createObjectStore(name, STORES[name]);
              for (const r of rows) ns.put(r);
            };
          };
          const withId = (v, id) => (v && typeof v === 'object' && !(v instanceof Blob)) ? Object.assign({}, v, { id: v.id != null ? String(v.id) : String(id) }) : { id: String(id), blob: v };
          rebuild('misc', (v, k) => withId(v, k));
          rebuild('images', (v, k) => withId(v, v && v.assetId != null ? v.assetId : k));
        }
        for (const [name, opts] of Object.entries(STORES)) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opts);
        }
      };
      req.onblocked = () => console.warn('[DB] 他のタブでアップグレード待ちです。他のタブを閉じてください。');
      req.onsuccess = () => {
        dbInstance = req.result; dbReady = true;
        // 新しい版のアプリが別タブで DB を更新しようとしたら接続を閉じて譲る（更新が止まらないように）。次の操作で開き直す
        dbInstance.onversionchange = () => { try { dbInstance.close(); } catch (e) { /* ignore */ } dbInstance = null; initP = null; };
        dbInstance.onclose = () => { dbInstance = null; initP = null; };
        resolve();
      };
    });
  }

  /* iOS Safari ではバックグラウンド復帰時などに IndexedDB の接続が切れることがある（"Connection to Indexed Database server lost"）。
     接続が切れていたら1回だけ開き直して再試行する */
  const isLost = e => !!e && (e.name === 'InvalidStateError' || /connection|closing|lost/i.test(e.message || ''));
  let query = async function (storeName, mode, action) {
    try {
      if (!dbInstance) { if (!initP) initP = openDB(); await initP; }
      return await query1(storeName, mode, action);
    } catch (e) {
      if (!isLost(e)) throw e;
      dbInstance = null; initP = openDB(); await initP;
      return query1(storeName, mode, action);
    }
  }
  function query1(storeName, mode, action) {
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
        // 書き込みの確定の段階での失敗（容量不足など）は error ではなく abort だけが届く。受けないと、失敗したことが分からないまま待ち続ける（2026-12-22）
        tx.onabort = () => rej(tx.error || new Error('IndexedDB transaction aborted'));
      } catch (e) { rej(e); }
    });
  }

  /* 複数の保存を1つの処理で確定する（全部保存されるか、何も保存されないか）。取引などの本体と、同期の送信待ちの記録に使う。
     別々に保存すると、間でアプリが終了したときに本体だけが残り、もう一方の端末に送られず、後で相手の古い内容で上書きされる（2026-12-30） */
  async function putAll(list) {
    if (mem) { for (const [s, o] of list) await query(s, 'readwrite', x => x.put(o)); return; }
    const once = () => new Promise((res, rej) => {
      if (!dbInstance) return rej(new Error('DB not initialized'));
      try {
        const tx = dbInstance.transaction([...new Set(list.map(x => x[0]))], 'readwrite');
        tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error || new Error('IndexedDB transaction failed')); tx.onabort = () => rej(tx.error || new Error('IndexedDB transaction aborted'));
        try { for (const [s, o] of list) tx.objectStore(s).put(o); } catch (e) { try { tx.abort(); } catch (e2) { /* 終了済み */ } throw e; }
      } catch (e) { rej(e); }
    });
    try { if (!dbInstance) { if (!initP) initP = openDB(); await initP; } return await once(); }
    catch (e) { if (!isLost(e)) throw e; dbInstance = null; initP = openDB(); await initP; return once(); }
  }

  /* メモリ上の保存先（プレビュー版で IndexedDB が使えない場合のみ） */
  let mem = null;
  function useMemory() {
    mem = {}; for (const n of Object.keys(STORES)) mem[n] = new Map();
    let seq = 0;
    query = async (storeName, mode, action) => {
      const m = mem[storeName];
      const fake = { get: k => ({ result: m.get(k) }), put: o => { const k = o.id != null ? o.id : ++seq; m.set(k, o); return { result: k }; }, delete: k => { m.delete(k); return {}; },
        clear: () => { m.clear(); return {}; }, getAll: () => ({ result: [...m.values()] }), getAllKeys: () => ({ result: [...m.keys()] }) };
      return action(fake).result;
    };
    dbReady = true; console.warn('[DB] プレビュー: 端末に保存できないため、この画面を閉じるまでの一時的な保存で動作します');
  }
  return {
    async init() {
      if (dbReady) return;
      if (!initP) initP = openDB();
      try { await initP; }
      catch (e) {
        // プレビュー版だけ: 保存できない環境（埋め込み表示など）ではメモリに保存して動かす（本番では使わない）
        if (typeof IS_PREVIEW !== 'undefined' && IS_PREVIEW) { useMemory(); return; }
        throw e;
      }
    },
    isReady: () => dbReady,
    isMemory: () => !!mem,
    async get(store, key) { return query(store, 'readonly', s => s.get(key)); },
    async put(store, obj) { return query(store, 'readwrite', s => s.put(obj)); },
    putAll,
    async delete(store, key) { return query(store, 'readwrite', s => s.delete(key)); },
    async clear(store) { return query(store, 'readwrite', s => s.clear()); },
    async getAll(store) { return query(store, 'readonly', s => s.getAll()); },
    async getAllKeys(store) { return query(store, 'readonly', s => s.getAllKeys()); },
  };
})();

if (typeof module !== 'undefined') module.exports = { DB };
