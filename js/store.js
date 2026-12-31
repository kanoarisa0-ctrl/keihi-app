/* store.js — データ保存層
   保存先: この端末の IndexedDB（js/db.js）。ネットワークや特定の実行環境に一切依存しない。
   iPhone と Mac の同期は cloud.js（CloudSync）が設定時のみ背後で行う（任意機能。未設定なら一切通信しない）。 */
'use strict';
const Store = (() => {
  const st = {
    status: 'loading',   // loading | ready | error
    synced: true, slow: false, offline: typeof navigator !== 'undefined' && 'onLine' in navigator ? !navigator.onLine : false, error: null,
    uid: 'local', isOwner: true,
    tx: new Map(), rc: new Map(), misc: new Map(), settings: structuredClone(DEFAULT_SETTINGS),
  };
  let txCache = null;
  const writes = new Map();     // 保存中の書き込み（id → Promise）。重要な保存は written() で完了を確認する
  const subs = new Set();       // 画面更新の購読者
  const writeSubs = new Set();  // 書き込みの購読者（cloud.js が利用: 同期の送信待ちへの記録用）
  let notifyT = null;
  const notify = () => { txCache = null; if (notifyT) return; notifyT = setTimeout(() => { notifyT = null; subs.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }, 40); };
  function onChange(f) { subs.add(f); return () => subs.delete(f); }
  function onWrite(f) { writeSubs.add(f); return () => writeSubs.delete(f); }

  /* 同じ端末で複数のタブ（Mac の Safari など）を開いているとき、ほかのタブで保存した内容を読み直す。
     古い内容のまま編集・設定の保存をして、もう一方のタブの変更を消さないため（2026-12-22）。知らせるのは ID だけで、内容は IndexedDB から読む */
  const tabs = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('keihi-app-store') : null;
  function tellTabs(kind, id) { if (tabs) try { tabs.postMessage({ kind, id }); } catch (e) { /* ignore */ } }
  if (tabs) tabs.onmessage = async ev => {
    const { kind, id } = ev.data || {};
    if (st.status !== 'ready' || !['tx', 'rc', 'misc'].includes(kind) || !id) return;
    let o; try { o = await DB.get(kind, id); } catch (e) { return; }
    if (writes.has(id)) return; // このタブでも保存中 → このタブの保存を優先する
    if (o) st[kind].set(id, o); else st[kind].delete(id);
    if (kind === 'misc' && id === 'settings') applySettings(o);
    notify();
  };

  /* ---- 起動: IndexedDB を開いて全データをメモリへ読み込む。ネットワーク・外部環境は一切不要 ---- */
  async function init() {
    try {
      await DB.init();
      // 端末のデータを最優先で読み込む（通信・認証を待たない。圏外・ローミング中でも起動が止まらないように）
      try {
        st.uid = localStorage.getItem('kh_user_id');
        if (!st.uid) { st.uid = 'local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11); localStorage.setItem('kh_user_id', st.uid); }
      } catch (e) { st.uid = st.uid || 'local'; }
      const [txs, rcs, misc] = await Promise.all([DB.getAll('tx'), DB.getAll('rc'), DB.getAll('misc')]);
      for (const d of txs) st.tx.set(d.id, d);
      for (const d of rcs) st.rc.set(d.id, d);
      for (const d of misc) st.misc.set(d.id, d);
      const s = st.misc.get('settings');
      applySettings(s);
      st.status = 'ready';
      notify();
      requestPersistence();
      window.addEventListener('online', () => { st.offline = false; notify(); });
      window.addEventListener('offline', () => { st.offline = true; notify(); });
      dailySnapshot();
      // 同期（cloud.js）は main.js が起動後に開始する。ここでは通信・認証を一切待たない
    } catch (e) {
      console.error('[Store] 初期化エラー', e);
      st.status = 'error';
      st.error = 'この端末でデータベースを開けませんでした（プライベートブラウズモードでは利用できない場合があります）。';
      notify();
    }
  }

  /* ---- 読み書きAPI（即座にメモリへ反映し、非同期で IndexedDB へ永続化） ---- */
  function put(kind, obj) {
    const o = Object.assign({}, obj);
    if (!o.created) o.created = nowIso();
    o.updated = nowIso();
    if (kind === 'tx' && typeof Fin !== 'undefined') { const prev = st.tx.get(o.id); if (prev) return writeHist(prev, o); }
    if (typeof CloudSync !== 'undefined') CloudSync.carry(st[kind].get(o.id), o); // 同期情報の引き継ぎ（同期未設定なら何もしない）
    return write(kind, o);
  }
  /* 取引の申告に関わる項目の変更を hist に残してから保存する（確定申告の修正履歴） */
  function writeHist(prev, o) {
    const n = Fin.withHist(prev, o, o.updated);
    if (typeof CloudSync !== 'undefined') CloudSync.carry(prev, n);
    return write('tx', n);
  }
  /* 作成・更新日時をそのまま保つ保存（バックアップからの復元用。updated を今に変えると、古い内容が新しい扱いになるため）。
     同期は通常どおり行う（onWrite が呼ばれ、送信待ちに入る） */
  function putRaw(kind, obj) {
    const o = Object.assign({}, obj);
    if (!o.created) o.created = o.updated || nowIso();
    if (!o.updated) o.updated = o.created;
    return write(kind, o);
  }
  function write(kind, o) {
    const prev = st[kind].get(o.id);
    st[kind].set(o.id, o);
    if (kind === 'misc' && o.id === 'settings') applySettings(o); // 復元・取り込みで設定が書き換わった場合も画面側に反映
    notify();
    // 同期の送信待ちの記録（cloud.js が返す行）は、本体と同じ処理で保存する。片方だけが残ると、直しが送られないまま上書きされうる
    const rows = [[kind, o]];
    writeSubs.forEach(f => { try { const r = f(kind, o, false, prev); if (r) rows.push(r); } catch (e) { console.error(e); } });
    const save = () => (rows.length > 1 ? DB.putAll(rows) : DB.put(kind, o));
    const w = save().catch(async e => {
      // 1回だけ再試行し、それでも失敗したら画面に表示する（メモリ上には残っているので、再読み込み前にバックアップ・再保存できる）
      try { await new Promise(r => setTimeout(r, 300)); return await save(); }
      catch (e2) { console.error('[Store] 保存失敗', kind, o.id, e2); st.error = 'この端末への保存に失敗しました（' + o.id + '）。容量不足の可能性があります。アプリを閉じる前に「出力・バックアップ」を作成してください。'; notify(); throw e2; }
    });
    writes.set(o.id, w); w.then(() => { if (writes.get(o.id) === w) writes.delete(o.id); tellTabs(kind, o.id); }, () => {});
    return o;
  }
  /* 指定したデータの保存（IndexedDB への書き込み）が完了するまで待つ。失敗したら例外 */
  function written(id) { return writes.get(id) || Promise.resolve(); }
  /* 保存中の書き込みをすべて待つ（更新の再読み込みの前など） */
  function flush() { return Promise.all([...writes.values()].map(w => w.catch(() => {}))); }
  function hardDelete(kind, id) {
    const old = st[kind].get(id);
    st[kind].delete(id);
    notify();
    DB.delete(kind, id).then(() => tellTabs(kind, id)).catch(e => console.error('[Store] 削除失敗', kind, id, e));
    writeSubs.forEach(f => { try { f(kind, old || { id }, true); } catch (e) { console.error(e); } });
  }
  /* 別の端末から受け取った内容の反映（同期専用）。updated を書き換えず、送信待ちにも記録しない。保存完了の Promise を返す */
  function applyRemote(kind, doc) {
    const o = Object.assign({}, doc), prev = st[kind].get(o.id);
    st[kind].set(o.id, o);
    if (kind === 'misc' && o.id === 'settings') applySettings(o);
    notify();
    const w = DB.put(kind, o).catch(async e => {
      try { await new Promise(r => setTimeout(r, 300)); return await DB.put(kind, o); }
      catch (e2) {
        // 端末に保存できなかった（容量不足など）→ 画面側だけ「受け取り済み」にしない。残すと次の同期で飛ばされ、開き直したときに無くなる（2026-12-22）
        if (st[kind].get(o.id) === o) { if (prev) st[kind].set(o.id, prev); else st[kind].delete(o.id); if (kind === 'misc' && o.id === 'settings') applySettings(prev); notify(); }
        throw e2;
      }
    });
    writes.set(o.id, w); w.then(() => { if (writes.get(o.id) === w) writes.delete(o.id); tellTabs(kind, o.id); }, () => {});
    return w;
  }
  function trash(kind, id) { const o = st[kind].get(id); if (o) put(kind, Object.assign({}, o, { del: nowIso() })); }
  function restore(kind, id) { const o = st[kind].get(id); if (o) { const c = Object.assign({}, o); delete c.del; put(kind, c); } }
  function txs() { if (!txCache) txCache = [...st.tx.values()].filter(t => !t.del); return txCache; }
  function rcs() { return [...st.rc.values()].filter(r => !r.del); }
  function all(type) { return [...st.misc.values()].filter(d => d._t === type && !d.del); }
  function trashed() {
    const r = [];
    for (const k of ['tx', 'rc', 'misc']) for (const d of st[k].values()) if (d.del) r.push({ kind: k, doc: d });
    return r.sort((a, b) => (b.doc.del || '').localeCompare(a.doc.del || ''));
  }
  function applySettings(s) {
    st.settings = Object.assign(structuredClone(DEFAULT_SETTINGS), s || {});
    st.settings.ticket = Object.assign({}, DEFAULT_SETTINGS.ticket, (s && s.ticket) || {});
  }
  /* 設定の保存。保存後に画面側が参照する st.settings も必ず更新する（古い内容のまま次の保存で上書きしないように） */
  function saveSettings(patch) {
    const cur = Object.assign({}, st.misc.get('settings') || {}, patch, { id: 'settings', _t: 'settings', schema: SCHEMA_VERSION });
    return put('misc', cur);
  }
  /* ブラウザに「このサイトのデータを自動削除しない」よう依頼する（容量が逼迫しても領収書画像が消されないように） */
  const persistState = { persisted: null };
  async function requestPersistence() {
    try {
      if (!navigator.storage || !navigator.storage.persist) return;
      persistState.persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist());
    } catch (e) { /* 非対応 */ }
  }

  /* ---- 領収書画像・PDF（IndexedDB に実体を保存。サイズ上限は実質ブラウザのストレージ上限のみ） ---- */
  async function saveImage(rcId, blob) {
    let toSave = blob;
    if (/^image\//.test(blob.type) && blob.size > 6 * 1024 * 1024) {
      try { toSave = (await Img.compress(blob, 2200, 0.82)) || blob; } catch (e) { /* 圧縮できなければ原本のまま保存 */ }
    }
    await DB.put('images', { id: rcId, blob: toSave, mime: blob.type, size: toSave.size });
    return { mime: blob.type };
  }
  async function imageBlob(rc) {
    try { const rec = await DB.get('images', rc.id); if (rec) return rec.blob; }
    catch (e) { return null; }
    // この端末に無い画像（別の端末で撮影したもの）は、同期の設定がありオンラインなら取得してこの端末に保存する
    if (rc.cloud && rc.cloud.path && typeof CloudSync !== 'undefined') { try { return await CloudSync.fetchImage(rc); } catch (e) { return null; } }
    return null;
  }
  const urlCache = new Map();
  async function imageUrl(rc) {
    if (urlCache.has(rc.id)) return urlCache.get(rc.id);
    const blob = await imageBlob(rc);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    urlCache.set(rc.id, url);
    return url;
  }
  function dropImageUrl(id) { const u = urlCache.get(id); if (u) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } urlCache.delete(id); } }
  async function deleteImage(rc) {
    const u = urlCache.get(rc.id); if (u) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } urlCache.delete(rc.id); }
    const tp = thumbUrls.get(rc.id); if (tp) { thumbUrls.delete(rc.id); tp.then(x => x && URL.revokeObjectURL(x)).catch(() => {}); }
    try { await DB.delete('images', rc.id); } catch (e) { /* ignore */ }
    try { await DB.delete('images', THUMB_PREFIX + rc.id); } catch (e) { /* ignore */ }
  }

  /* ---- 一覧用の縮小画像 ----
     元画像（id = 領収書ID）には一切手を加えず、縮小版を別レコード（id = 'thumb:<領収書ID>', thumb: true）として保存する。
     無ければ表示時に作る（大量の領収書でも一覧で元画像を毎回デコードしないため）。消えても次回また作られるだけ */
  const THUMB_PREFIX = 'thumb:', THUMB_KEEP = 400;
  const thumbUrls = new Map(); // 領収書ID -> Promise<objectURL>（古いものから破棄する）
  let thumbQ = Promise.resolve();
  async function thumbBlob(rc) {
    try { const rec = await DB.get('images', THUMB_PREFIX + rc.id); if (rec && rec.blob) return rec.blob; } catch (e) { /* 作り直す */ }
    const src = await imageBlob(rc);
    if (!src) return null;
    let small = null;
    try { small = await Img.compress(src, 320, 0.72); } catch (e) { return src; } // 縮小できない形式は元画像で表示
    if (!small) return src;
    DB.put('images', { id: THUMB_PREFIX + rc.id, blob: small, mime: 'image/jpeg', size: small.size, thumb: true }).catch(() => {});
    return small;
  }
  function thumbUrl(rc) {
    const hit = thumbUrls.get(rc.id);
    if (hit) { thumbUrls.delete(rc.id); thumbUrls.set(rc.id, hit); return hit; }
    // 1枚ずつ順番に作る（同時に大量の画像をデコードして画面が固まらないように）
    const run = () => thumbBlob(rc);
    const p = (thumbQ = thumbQ.then(run, run)).then(b => (b ? URL.createObjectURL(b) : null));
    thumbUrls.set(rc.id, p);
    p.then(u => { if (!u && thumbUrls.get(rc.id) === p) thumbUrls.delete(rc.id); }, () => { if (thumbUrls.get(rc.id) === p) thumbUrls.delete(rc.id); });
    while (thumbUrls.size > THUMB_KEEP) {
      const [id, old] = thumbUrls.entries().next().value;
      thumbUrls.delete(id);
      // 画面に表示中のものは解放しない（表示が消えないように）
      old.then(u => { if (u && !document.querySelector('img[src="' + u + '"]')) URL.revokeObjectURL(u); }).catch(() => {});
    }
    return p;
  }

  /* ---- バックアップ（通常のJSON） ---- */
  function exportAll() {
    return {
      app: 'keihi', version: APP_VERSION, schema: SCHEMA_VERSION, exported: nowIso(),
      tx: [...st.tx.values()], rc: [...st.rc.values()], misc: [...st.misc.values()], settings: st.settings,
    };
  }
  /* ---- 暗号化（AES-GCM + PBKDF2 100,000回）。バイト列を暗号化・復号する基本関数 ---- */
  async function encryptBytes(bytes, password) {
    const encoder = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const keyBits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
    const key = await crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, ['encrypt']);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
    const result = new Uint8Array(4 + salt.length + iv.length + ciphertext.byteLength);
    result.set(encoder.encode('KHB1'), 0); // マジックナンバー（形式確認用）
    result.set(salt, 4);
    result.set(iv, 4 + salt.length);
    result.set(new Uint8Array(ciphertext), 4 + salt.length + iv.length);
    return result;
  }
  async function decryptBytes(encryptedData, password) {
    const bytes = encryptedData instanceof Uint8Array ? encryptedData : new Uint8Array(encryptedData);
    const decoder = new TextDecoder();
    const hasMagic = decoder.decode(bytes.slice(0, 4)) === 'KHB1';
    const off = hasMagic ? 4 : 0;
    const salt = bytes.slice(off, off + 16);
    const iv = bytes.slice(off + 16, off + 28);
    const ciphertext = bytes.slice(off + 28);
    const encoder = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const keyBits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
    const key = await crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new Uint8Array(plaintext);
  }
  /* 旧形式互換（JSONのみを暗号化。画像は含まない） */
  async function encryptBackup(data, password) { return encryptBytes(new TextEncoder().encode(JSON.stringify(data)), password); }
  async function decryptBackup(encryptedData, password) { return JSON.parse(new TextDecoder().decode(await decryptBytes(encryptedData, password))); }

  /* ---- 暗号化バックアップ（領収書画像・PDFを含む、ZIP + AES-GCM） ---- */
  async function exportEncryptedBackup(password, onProgress) {
    const zip = new JSZip();
    zip.file('data.json', JSON.stringify(exportAll()));
    const imgFolder = zip.folder('images');
    const list = rcs();
    let n = 0;
    for (const rc of list) {
      const blob = await imageBlob(rc);
      if (blob) imgFolder.file(rc.id + ((rc.mime || '').includes('pdf') ? '.pdf' : '.jpg'), blob);
      n++; if (onProgress) onProgress(n, list.length);
    }
    const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    return encryptBytes(zipBytes, password);
  }
  /* 復元プラン: {plan, imagesZip} を返す。適用は confirm 後に applyRestore + 画像展開 で行う */
  async function planEncryptedRestore(encryptedBytes, password) {
    let zipBytes;
    try { zipBytes = await decryptBytes(encryptedBytes, password); }
    catch (e) { throw { code: 'bad_password', message: 'パスワードが違うか、ファイルが壊れています' }; }
    const zip = await JSZip.loadAsync(zipBytes);
    const dataFile = zip.file('data.json');
    if (!dataFile) throw { code: 'bad_format', message: 'バックアップファイルの形式が正しくありません' };
    const data = JSON.parse(await dataFile.async('string'));
    const plan = planRestore(data);
    if (!plan) throw { code: 'bad_app', message: 'このアプリのバックアップファイルではありません' };
    const imageFiles = Object.keys(zip.files).filter(p => p.startsWith('images/') && !zip.files[p].dir);
    return { plan, zip, imageFiles };
  }
  async function applyEncryptedRestore({ plan, zip, imageFiles }) {
    applyRestore(plan);
    let n = 0;
    for (const path of imageFiles) {
      const id = path.replace(/^images\//, '').replace(/\.[a-z0-9]+$/i, '');
      const bytes = await zip.files[path].async('uint8array');
      const cur = await DB.get('images', id).catch(() => null);
      if (cur && cur.blob && cur.blob.size === bytes.length) continue; // 同じ画像を重複して書かない
      // 旧形式は PDF 以外がすべて .jpg 名のため、中身から実際の形式を判定する
      const mime = (typeof Backup !== 'undefined' && Backup.sniffMime(bytes)) || (/\.pdf$/i.test(path) ? 'application/pdf' : 'image/jpeg');
      await DB.put('images', { id, blob: new Blob([bytes], { type: mime }), mime, size: bytes.length });
      dropImageUrl(id);
      n++;
    }
    return n;
  }
  /* 復元は「追加・新しい方を採用」のみ。既存データを消すことはない */
  function planRestore(data) {
    if (typeof Backup !== 'undefined') return Backup.planRecords(data, (k, id) => st[k].get(id));
    const plan = { add: [], update: [], skip: 0, bad: 0 };
    if (!data || data.app !== 'keihi') return null;
    for (const k of ['tx', 'rc', 'misc']) for (const d of (data[k] || [])) {
      if (!d || !d.id) { plan.bad++; continue; }
      const cur = st[k].get(d.id);
      if (!cur) plan.add.push([k, d]);
      else if ((d.updated || '') > (cur.updated || '')) plan.update.push([k, d]);
      else plan.skip++;
    }
    return plan;
  }
  function applyRestore(plan) {
    // 戻すデータには同期の印（rev）が付いている。端末に無かったものを戻すときは、受信位置が先に進んだままだと、バックアップより後の分が二度と届かない → 最初から受け取り直す（2026-12-31）
    if (plan.add.length && typeof CloudSync !== 'undefined') CloudSync.rewind();
    for (const [k, d] of plan.add) putRaw(k, d);
    // 同期を使っている端末では、この端末の直しがバックアップに入っていないことがある（もう一方の端末のバックアップなど）→ 丸ごと置き換えずに合わせる
    for (const [k, d] of plan.update) putRaw(k, typeof CloudSync !== 'undefined' ? CloudSync.restoreMerge(k, st[k].get(d.id), d) : d);
  }
  async function dailySnapshot() {
    try {
      const day = today(), key = st.uid + ':' + day;
      if (!st.tx.size && !st.misc.size) return;
      await DB.put('snaps', { id: key, data: JSON.stringify(exportAll()) });
      const keys = await DB.getAllKeys('snaps');
      const mine = keys.filter(k => String(k).startsWith(st.uid + ':')).sort();
      for (const k of mine.slice(0, Math.max(0, mine.length - 14))) await DB.delete('snaps', k);
    } catch (e) { /* 端末内スナップショットは補助機能 */ }
  }
  async function listSnapshots() {
    try { const keys = await DB.getAllKeys('snaps'); return keys.filter(k => String(k).startsWith(st.uid + ':')).sort().reverse(); }
    catch (e) { return []; }
  }
  async function readSnapshot(key) { const r = await DB.get('snaps', key); return r ? JSON.parse(r.data) : null; }

  /* ---- ファイル保存（通常のブラウザのダウンロード機能） ---- */
  function guessMime(filename) {
    const ext = (String(filename).split('.').pop() || '').toLowerCase();
    return { json: 'application/json', csv: 'text/csv;charset=utf-8', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', zip: 'application/zip', keihibackup: 'application/octet-stream' }[ext] || 'application/octet-stream';
  }
  async function download(filename, data) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: guessMime(filename) });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { status: 'saved' };
  }

  /* ---- 同期（任意）用の軽量インターフェース。同期が未設定なら常に 0 件・何もしない ---- */
  function pendingCount() { return typeof CloudSync !== 'undefined' ? CloudSync.status().pending : 0; }
  function failed() { return []; }
  function retryFailed() { if (typeof CloudSync !== 'undefined') CloudSync.syncNow().catch(() => {}); }
  // flush（保存中の書き込みを待つ）は上で定義。以前ここに何もしない flush があり、上の定義を上書きしていた（CHANGELOG 69）

  return {
    st, init, onChange, onWrite, put, putRaw, written, flush, hardDelete, applyRemote, trash, restore, txs, rcs, all, trashed, saveSettings,
    saveImage, imageUrl, imageBlob, deleteImage, dropImageUrl, thumbUrl,
    exportAll, encryptBackup, decryptBackup, encryptBytes, decryptBytes,
    exportEncryptedBackup, planEncryptedRestore, applyEncryptedRestore,
    planRestore, applyRestore, listSnapshots, readSnapshot, download,
    pendingCount, flush, failed, retryFailed, persistState,
  };
})();

/* ---- 画像ユーティリティ ---- */
const Img = {
  async load(blob) {
    if (window.createImageBitmap) { try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) { /* fallthrough */ } }
    return new Promise((res, rej) => { const i = new Image(), u = URL.createObjectURL(blob); i.onload = () => { res(i); setTimeout(() => URL.revokeObjectURL(u), 0); }; i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('画像を読み込めません')); }; i.src = u; });
  },
  async toCanvas(blob, maxDim) {
    const im = await Img.load(blob);
    const w = im.width, hh = im.height, s = Math.min(1, maxDim / Math.max(w, hh));
    const c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(hh * s);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
    return c;
  },
  async compress(blob, maxDim, q) {
    const c = await Img.toCanvas(blob, maxDim);
    return new Promise(res => c.toBlob(b => res(b), 'image/jpeg', q));
  },
  /* OCR用の前処理（保存する画像そのものには手を加えない。読み取り精度を上げるための一時的な変換のみ）
     グレースケール化 + パーセンタイル基準のコントラスト強調。
     スマホで斜めに撮影した薄い色の感熱紙レシートは、これだけでTesseractの認識率が大きく改善する。
     小さすぎる画像は適度に拡大する（LSTMモデルは極端な低解像度では文字を拾いにくいため）。 */
  async preprocessForOcr(blob, targetDim) {
    const im = await Img.load(blob);
    const longSide = Math.max(im.width, im.height);
    const scale = longSide < targetDim * 0.7 ? Math.min(2, targetDim / longSide) : Math.min(1, targetDim / longSide);
    const w = Math.max(1, Math.round(im.width * scale)), h = Math.max(1, Math.round(im.height * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(im, 0, 0, w, h);
    let data;
    try { data = g.getImageData(0, 0, w, h); } catch (e) { return c; } // CORS等で読めない場合は無加工のまま返す
    const d = data.data, n = w * h;
    const gray = new Float32Array(n);
    for (let i = 0; i < n; i++) gray[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    const sorted = Float32Array.from(gray).sort();
    const lo = sorted[Math.floor(n * 0.02)], hi = sorted[Math.floor(n * 0.98)];
    const span = hi - lo;
    // すでに十分なコントラストがある画像（きれいにスキャンした・画面表示されたレシートなど）まで
    // 無理に引き伸ばすと、かえって文字のエッジが歪んで認識率が下がることがあるため、
    // 低コントラストな画像（スマホで斜め・薄暗く撮った感熱紙レシートなど）の場合だけ補正する
    if (span < 170) {
      const range = Math.max(1, span);
      for (let i = 0; i < n; i++) {
        const v = Math.max(0, Math.min(255, (gray[i] - lo) / range * 255));
        d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
      }
      g.putImageData(data, 0, 0);
    }
    return c;
  },
  async hash(blob) {
    try {
      const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) { return blob.size + '_' + (blob.name || ''); }
  },
};
