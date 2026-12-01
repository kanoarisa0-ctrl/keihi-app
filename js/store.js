/* store.js — データ保存・同期層
   保存先: Claude Artifact の db（本人だけが読める data/users/<本人ID>/ 配下）と assets（領収書画像）。
   書き込みは必ず「送信待ちキュー」を経由し、通信できない間は端末に一時保存して回復後に送信する。 */
'use strict';
const Store = (() => {
  const st = {
    status: 'loading',   // loading | ready | nohost | nodb | noid
    synced: false, slow: false, offline: false, error: null,
    uid: null, isOwner: true, caps: { db: null, assets: null, downloads: null, sample: null },
    tx: new Map(), rc: new Map(), misc: new Map(), settings: structuredClone(DEFAULT_SETTINGS),
  };
  const raw = {};          // コレクション名 -> Map(id -> サーバー上のドキュメント)
  let outbox = [];         // {c, id, op:'set'|'del', data, err}
  let inflight = null, flushing = false, base = null, txCache = null;
  const subs = new Set();
  const FIRST_YY = 26;
  const yyNow = () => +String(new Date().getFullYear()).slice(2);

  let notifyT = null;
  /* 連続した変更は40msごとにまとめて画面へ通知（大量書き込み中も表示が止まらないよう、タイマーは延長しない） */
  const notify = () => { txCache = null; if (notifyT) return; notifyT = setTimeout(() => { notifyT = null; txCache = null; subs.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }, 40); };
  function onChange(f) { subs.add(f); return () => subs.delete(f); }

  /* ---- コレクションの振り分け：ID先頭の年(yy)で年ごとに分割し、1コレクションを小さく保つ ---- */
  function collOf(kind, id) {
    if (kind === 'misc') return 'misc';
    const m = /^[a-z]+(\d\d)_/.exec(id);
    return kind + '_' + (m ? m[1] : FIRST_YY);
  }
  const kindOf = c => c === 'misc' ? 'misc' : c.split('_')[0];

  function withTimeout(p, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej({ code: 'timeout', message: 'timeout' }), ms);
      p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
    });
  }

  /* ---- 送信待ちキュー ---- */
  const obKey = () => 'kh_outbox_' + st.uid;
  function loadOutbox() { try { outbox = JSON.parse(localStorage.getItem(obKey()) || '[]'); } catch (e) { outbox = []; } }
  function saveOutbox() { try { localStorage.setItem(obKey(), JSON.stringify(outbox)); } catch (e) { st.error = '端末の一時保存領域がいっぱいです。通信できる場所でアプリを開いたままにしてください。'; } }
  function enqueue(c, id, op, data) {
    outbox = outbox.filter(o => o === inflight || !(o.c === c && o.id === id));
    outbox.push({ c, id, op, data });
    saveOutbox(); rebuild(kindOf(c)); notify(); flush();
  }
  async function flush() {
    if (flushing || !base) return;
    flushing = true;
    const before = outbox.length + ':' + st.offline + ':' + st.error;
    try {
      for (;;) {
        const op = outbox.find(o => !o.err);
        if (!op) break;
        inflight = op;
        try {
          const ref = base.collection(op.c).doc(op.id);
          await withTimeout(op.op === 'del' ? ref.delete() : ref.set(op.data), 20000);
          st.offline = false;
        } catch (e) {
          const code = e && e.code;
          if (code === 'invalid_argument' || code === 'quota_exceeded' || code === 'transform_error') {
            op.err = code;
            st.error = code === 'quota_exceeded' ? '保存容量の上限に達しました。不要なデータを整理してください。' : '保存できないデータがありました（' + op.id + '）。';
            inflight = null; saveOutbox(); continue;
          }
          st.offline = true; inflight = null; break;   // 通信不良。キューに残して後で再送
        }
        const i = outbox.indexOf(op); if (i >= 0) outbox.splice(i, 1);
        inflight = null; saveOutbox();
      }
    } finally { flushing = false; if (before !== outbox.length + ':' + st.offline + ':' + st.error) notify(); }
    flushBlobs();
  }
  const pendingCount = () => outbox.filter(o => !o.err).length;

  /* ---- サーバー状態 + 送信待ち を合成して画面用の Map を作る ---- */
  function rebuild(kind) {
    const m = new Map();
    for (const c in raw) if (kindOf(c) === kind) for (const [id, d] of raw[c]) m.set(id, d);
    for (const o of outbox) if (kindOf(o.c) === kind && !o.err) { if (o.op === 'del') m.delete(o.id); else m.set(o.id, o.data); }
    if (kind === 'tx') st.tx = m; else if (kind === 'rc') st.rc = m;
    else if (kind === 'misc') {
      st.misc = m;
      const s = m.get('settings');
      st.settings = Object.assign(structuredClone(DEFAULT_SETTINGS), s || {});
      st.settings.ticket = Object.assign({}, DEFAULT_SETTINGS.ticket, (s && s.ticket) || {});
    }
  }

  /* ---- 起動 ---- */
  async function init() {
    if (!window.claude || !window.claude.use) { st.status = 'nohost'; notify(); return; }
    const get = n => window.claude.use(n).catch(() => null);
    const [db, user, assets, downloads, sample] = await Promise.all(['db', 'user', 'assets', 'downloads', 'sample'].map(get));
    st.caps = { db, assets, downloads, sample };
    if (!db || !user) { st.status = 'nodb'; notify(); return; }
    let id = null;
    try { id = await user.id(); st.isOwner = (await user.isOwner()) !== false; } catch (e) { /* ignore */ }
    if (!id) { st.status = 'noid'; notify(); return; }
    st.uid = id;
    base = db.doc('data/users/' + id + '/main');
    loadOutbox();
    const names = ['misc'];
    for (let y = FIRST_YY; y <= yyNow() + 1; y++) names.push('tx_' + y, 'rc_' + y);
    let waiting = names.length, confirmed = new Set();
    const slowTimer = setTimeout(() => { if (!st.synced) { st.slow = true; st.status = 'ready'; notify(); } }, 10000);
    for (const c of names) {
      raw[c] = new Map();
      base.collection(c).onSnapshot(snap => {
        const m = new Map();
        for (const d of snap.docs) m.set(d.id, d.data());
        raw[c] = m; rebuild(kindOf(c));
        if (!confirmed.has(c)) { confirmed.add(c); waiting--; }
        if (waiting <= 0 && !st.synced) { st.synced = true; st.slow = false; st.status = 'ready'; clearTimeout(slowTimer); dailySnapshot(); }
        notify();
      }, err => {
        st.error = 'データの読み込みに失敗しました（' + ((err && err.code) || 'unknown') + '）。ページを開き直してください。';
        if (!confirmed.has(c)) { confirmed.add(c); waiting--; }
        if (waiting <= 0) { st.status = 'ready'; clearTimeout(slowTimer); }
        notify();
      });
    }
    ['tx', 'rc', 'misc'].forEach(rebuild);
    window.addEventListener('online', flush);
    setInterval(flush, 20000);
    flush();
  }

  /* ---- 読み書きAPI ---- */
  function put(kind, obj) {
    const o = Object.assign({}, obj);
    if (!o.created) o.created = nowIso();
    o.updated = nowIso();
    enqueue(collOf(kind, o.id), o.id, 'set', o);
    return o;
  }
  function hardDelete(kind, id) { enqueue(collOf(kind, id), id, 'del'); }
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
  function saveSettings(patch) {
    const cur = Object.assign({}, st.misc.get('settings') || {}, patch, { id: 'settings', _t: 'settings', schema: SCHEMA_VERSION });
    put('misc', cur);
  }

  /* ---- IndexedDB（未送信の画像・日次スナップショット） ---- */
  let idbP = null;
  function idb() {
    if (!idbP) idbP = new Promise((res, rej) => {
      const r = indexedDB.open('kh_local', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('blobs'); r.result.createObjectStore('snaps'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return idbP;
  }
  async function idbOp(store, mode, fn) {
    const d = await idb();
    return new Promise((res, rej) => { const t = d.transaction(store, mode); const q = fn(t.objectStore(store)); t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); });
  }
  const bkey = id => st.uid + ':' + id;

  /* ---- 領収書画像 ---- */
  const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  /* 戻り値を領収書ドキュメントにマージする: {assetId} | {inline:true} | {pendingBlob:true} */
  async function saveImage(rcId, blob) {
    const assets = st.caps.assets;
    if (assets) {
      try { const r = await withTimeout(assets.upload(blob, { type: blob.type }), 60000); return { assetId: r.id, mime: blob.type }; }
      catch (e) {
        if (e && (e.code === 'too_large' || e.code === 'unsupported_type')) throw e;
        try { await idbOp('blobs', 'readwrite', s => s.put(blob, bkey(rcId))); return { pendingBlob: true, mime: blob.type }; }
        catch (e2) { throw e; }
      }
    }
    // assets が使えない表示環境: 小さく圧縮して db に直接保存（256KB上限のため画像のみ）
    if (!/^image\//.test(blob.type)) throw { code: 'no_assets', message: 'この表示環境ではPDFを保存できません' };
    let small = blob;
    for (const [dim, q] of [[1100, 0.6], [900, 0.5], [700, 0.45]]) { small = await Img.compress(blob, dim, q); if (small.size < 170000) break; }
    if (small.size >= 185000) throw { code: 'too_large', message: '画像が大きすぎます' };
    put('im', { id: 'i' + rcId.slice(1), data: await b64(small) });
    return { inline: true, mime: 'image/jpeg' };
  }
  async function flushBlobs() {
    const assets = st.caps.assets; if (!assets || st.offline) return;
    for (const r of st.rc.values()) {
      if (!r.pendingBlob || r.del) continue;
      try {
        const blob = await idbOp('blobs', 'readonly', s => s.get(bkey(r.id)));
        if (!blob) continue;
        const up = await withTimeout(assets.upload(blob, { type: blob.type }), 60000);
        const cur = Object.assign({}, st.rc.get(r.id), { assetId: up.id }); delete cur.pendingBlob;
        put('rc', cur);
        await idbOp('blobs', 'readwrite', s => s.delete(bkey(r.id)));
      } catch (e) { return; }
    }
  }
  const urlCache = new Map();
  async function imageUrl(rc) {
    if (rc.assetId) return '/_blob/' + rc.assetId;
    if (urlCache.has(rc.id)) return urlCache.get(rc.id);
    let url = null;
    if (rc.inline) {
      const iid = 'i' + rc.id.slice(1), c = collOf('im', iid);
      const pend = outbox.find(o => o.c === c && o.id === iid && o.op === 'set');
      if (pend) url = pend.data.data;
      else { const s = await base.collection(c).doc(iid).get(); url = s.exists ? s.data().data : null; }
    } else if (rc.pendingBlob) {
      const blob = await idbOp('blobs', 'readonly', s => s.get(bkey(rc.id)));
      if (blob) url = URL.createObjectURL(blob);
    }
    if (url) urlCache.set(rc.id, url);
    return url;
  }
  async function imageBlob(rc) {
    const url = await imageUrl(rc); if (!url) return null;
    const r = await fetch(url); if (!r.ok) return null; return r.blob();
  }
  async function deleteImage(rc) {
    if (rc.assetId && st.caps.assets) { try { await st.caps.assets.delete(rc.assetId); } catch (e) { /* 残っても害はない */ } }
    if (rc.inline) hardDelete('im', 'i' + rc.id.slice(1));
    if (rc.pendingBlob) { try { await idbOp('blobs', 'readwrite', s => s.delete(bkey(rc.id))); } catch (e) { /* ignore */ } }
  }

  /* ---- バックアップ ---- */
  function exportAll() {
    return {
      app: 'keihi', version: APP_VERSION, schema: SCHEMA_VERSION, exported: nowIso(),
      tx: [...st.tx.values()], rc: [...st.rc.values()], misc: [...st.misc.values()],
    };
  }
  /* 復元は「追加・新しい方を採用」のみ。既存データを消すことはない */
  function planRestore(data) {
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
    for (const [k, d] of [...plan.add, ...plan.update]) enqueue(collOf(k, d.id), d.id, 'set', d);
  }
  async function dailySnapshot() {
    try {
      const day = today(), key = st.uid + ':' + day;
      if (!st.tx.size && !st.misc.size) return;
      await idbOp('snaps', 'readwrite', s => s.put(JSON.stringify(exportAll()), key));
      const keys = await idbOp('snaps', 'readonly', s => s.getAllKeys());
      const mine = keys.filter(k => String(k).startsWith(st.uid + ':')).sort();
      for (const k of mine.slice(0, Math.max(0, mine.length - 14))) await idbOp('snaps', 'readwrite', s => s.delete(k));
    } catch (e) { /* 端末内スナップショットは補助機能 */ }
  }
  async function listSnapshots() {
    try { const keys = await idbOp('snaps', 'readonly', s => s.getAllKeys()); return keys.filter(k => String(k).startsWith(st.uid + ':')).sort().reverse(); }
    catch (e) { return []; }
  }
  async function readSnapshot(key) { return JSON.parse(await idbOp('snaps', 'readonly', s => s.get(key))); }

  /* ---- ファイル保存 ---- */
  async function download(filename, data) {
    const dl = st.caps.downloads;
    if (!dl) throw { code: 'unavailable', message: 'この表示環境ではファイルを保存できません' };
    return dl.save({ filename, data });
  }

  return { st, init, onChange, put, hardDelete, trash, restore, txs, rcs, all, trashed, saveSettings, saveImage, imageUrl, imageBlob, deleteImage, exportAll, planRestore, applyRestore, listSnapshots, readSnapshot, download, pendingCount, flush, failed: () => outbox.filter(o => o.err), retryFailed() { outbox.forEach(o => delete o.err); st.error = null; saveOutbox(); flush(); } };
})();

/* ---- 画像ユーティリティ ---- */
const Img = {
  async load(blob) {
    if (window.createImageBitmap) { try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) { /* fallthrough */ } }
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('画像を読み込めません')); i.src = URL.createObjectURL(blob); });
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
  async hash(blob) {
    try {
      const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) { return blob.size + '_' + (blob.name || ''); }
  },
};
