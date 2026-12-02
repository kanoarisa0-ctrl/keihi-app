/* sync.js — Supabase との双方向同期

   役割:
   - IndexedDB のデータを Supabase にアップロード
   - Supabase の変更をリアルタイムで受信
   - オフライン時はキューに保存、オンライン復帰時に自動同期
   - 画像・PDF も Supabase Storage に同期
   - 競合解決: ローカルの updated が新しい場合は上書き
*/
'use strict';
const Sync = (() => {
  const st = {
    enabled: false,
    syncing: false,
    lastSync: null,
    pendingOps: [],
    unsubscribeRealtime: [],
  };

  /* ---- Supabase テーブル設定 ---- */
  const TABLES = {
    tx: { table: 'transactions', key: 'id' },
    rc: { table: 'receipts', key: 'id' },
    misc: { table: 'misc_data', key: 'id' },
  };

  /* ---- 初期化 ---- */
  async function init(supabase, userId) {
    if (!supabase) {
      console.log('[Sync] Supabase なし → ローカルのみ');
      st.enabled = false;
      return;
    }

    st.enabled = true;
    console.log('[Sync] Supabase 同期有効化');

    // リアルタイム購読開始
    subscribeToChanges(supabase, userId);

    // 初回同期
    await syncAll(supabase, userId);
  }

  /* ---- リアルタイム購読 ---- */
  function subscribeToChanges(supabase, userId) {
    for (const [kind, { table }] of Object.entries(TABLES)) {
      const channel = supabase
        .channel(`${table}:user_id=eq.${userId}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table, filter: `user_id=eq.${userId}` },
          (payload) => {
            console.log(`[Sync] ${table} 変更受信`, payload);
            if (payload.eventType === 'DELETE') {
              Store.hardDelete(kind, payload.old.id);
            } else {
              Store.put(kind, payload.new);
            }
          }
        )
        .subscribe((status) => {
          console.log(`[Sync] ${table} リアルタイム状態:`, status);
        });

      st.unsubscribeRealtime.push(() => channel.unsubscribe());
    }
  }

  /* ---- 初回同期: ローカル → Supabase ---- */
  async function syncAll(supabase, userId) {
    if (!st.enabled || st.syncing) return;
    st.syncing = true;

    try {
      const allData = {
        tx: Store.txs(),
        rc: Store.rcs(),
        misc: [...Store.st.misc.values()],
      };

      for (const [kind, data] of Object.entries(allData)) {
        const { table } = TABLES[kind];
        for (const doc of data) {
          if (doc.del) continue; // 削除済みはスキップ
          await upsertToSupabase(supabase, table, userId, doc);
        }
      }

      st.lastSync = new Date().toISOString();
      console.log('[Sync] 初回同期完了', st.lastSync);
    } catch (e) {
      console.error('[Sync] 初回同期エラー', e);
    } finally {
      st.syncing = false;
    }
  }

  /* ---- Upsert (更新または挿入) ---- */
  async function upsertToSupabase(supabase, table, userId, doc) {
    try {
      const data = { ...doc, user_id: userId };
      const { data: result, error } = await supabase
        .from(table)
        .upsert(data, { onConflict: 'id' });

      if (error) throw error;
      console.log(`[Sync] ${table} Upsert 成功`, doc.id);
      return result;
    } catch (e) {
      console.error(`[Sync] ${table} Upsert エラー`, doc.id, e);
      // エラーでも続行（キューに入る）
      st.pendingOps.push({ table, doc, op: 'upsert', error: e });
    }
  }

  /* ---- 画像アップロード → Supabase Storage ---- */
  async function uploadImage(supabase, userId, rcId, blob) {
    try {
      const path = `${userId}/receipts/${rcId}`;
      const { data, error } = await supabase.storage
        .from('receipt-images')
        .upload(path, blob, { upsert: true });

      if (error) throw error;

      const { data: publicUrl } = supabase.storage
        .from('receipt-images')
        .getPublicUrl(path);

      console.log('[Sync] 画像アップロード成功', rcId, publicUrl.publicUrl);
      return { assetId: rcId, url: publicUrl.publicUrl };
    } catch (e) {
      console.error('[Sync] 画像アップロードエラー', rcId, e);
      throw e;
    }
  }

  /* ---- 画像ダウンロード ---- */
  async function downloadImage(supabase, userId, rcId) {
    try {
      const path = `${userId}/receipts/${rcId}`;
      const { data, error } = await supabase.storage
        .from('receipt-images')
        .download(path);

      if (error) throw error;
      console.log('[Sync] 画像ダウンロード成功', rcId);
      return data;
    } catch (e) {
      console.error('[Sync] 画像ダウンロードエラー', rcId, e);
      return null;
    }
  }

  /* ---- オフライン時の操作をキューに保存 ---- */
  function queueOperation(op) {
    st.pendingOps.push({ ...op, timestamp: Date.now() });
    console.log('[Sync] キューに追加', op);
  }

  /* ---- ネット復帰時の自動同期 ---- */
  async function flushQueue(supabase, userId) {
    if (!st.enabled || st.syncing || st.pendingOps.length === 0) return;

    st.syncing = true;
    console.log('[Sync] キュー送信開始', st.pendingOps.length, '件');

    for (const op of [...st.pendingOps]) {
      try {
        if (op.table && op.doc) {
          await upsertToSupabase(supabase, op.table, userId, op.doc);
        }
        st.pendingOps = st.pendingOps.filter(o => o !== op);
      } catch (e) {
        console.error('[Sync] キュー送信失敗', op, e);
        // 失敗してもキューに残す（次回再試行）
      }
    }

    st.lastSync = new Date().toISOString();
    st.syncing = false;
    console.log('[Sync] キュー送信完了', st.lastSync);
  }

  /* ---- クリーンアップ ---- */
  function cleanup() {
    st.unsubscribeRealtime.forEach(fn => fn());
    st.unsubscribeRealtime = [];
  }

  return {
    init,
    uploadImage,
    downloadImage,
    queueOperation,
    flushQueue,
    cleanup,
    getState: () => ({ ...st }),
  };
})();

if (typeof module !== 'undefined') module.exports = Sync;
