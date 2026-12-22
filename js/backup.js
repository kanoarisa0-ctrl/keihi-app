/* backup.js — 分割暗号化バックアップ・復元・バックアップ状況
   大量の領収書（1,000〜2,000枚）でも iPhone Safari のメモリ不足で落ちないよう、
   「データ（取引・領収書情報・設定）＋画像の一部」と「画像だけ」の複数ファイルに分け、1ファイルずつ作成→保存→破棄する。
   各ファイルの暗号化形式は従来と同じ（'KHB1' + salt + iv + AES-GCM、PBKDF2 100,000回、中身は ZIP）。
   従来の1ファイル形式（data.json + images/*.jpg|pdf）も引き続き復元できる。 */
'use strict';
const Backup = (() => {
  const FORMAT = 'mf-split-1';
  const EXT = '.keihibackup';
  const STATUS_KEY = 'kh_backup_status', REMIND_KEY = 'kh_backup_remind', PARTIAL_KEY = 'kh_backup_partial';
  const DAY = 86400000;
  /* 1ファイルの上限（画像の元サイズ合計・枚数）。テストでは小さくして分割を確かめる */
  const config = { maxPartBytes: 30 * 1024 * 1024, maxPartImages: 80, staleDays: 14, maxChanges: 30, remindEveryDays: 3 };
  /* バックアップに含める端末ごとの設定（localStorage）。認証情報・APIキー・トークンは含めない */
  const LOCAL_KEYS = ['kh_ai_cfg', 'kh_ai_batches', 'kh_last'];
  const SECRET_RE = /token|secret|password|passwd|apikey|api_key|session|credential/i;

  /* ================= 純粋関数（単体テスト対象） ================= */
  const MIME_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif', 'application/pdf': 'pdf', 'image/bmp': 'bmp', 'image/tiff': 'tif' };
  const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf', bmp: 'image/bmp', tif: 'image/tiff', bin: 'application/octet-stream' };
  function extFor(mime) { return MIME_EXT[String(mime || '').toLowerCase().split(';')[0].trim()] || 'bin'; }
  /* 先頭バイトから実際の形式を判定（旧形式は PDF 以外がすべて .jpg 名で保存されていたため） */
  function sniffMime(b) {
    if (!b || b.length < 12) return '';
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'image/heic';
    return '';
  }
  /* 画像をファイルごとに振り分ける。1ファイル目にはデータ部分（firstReserve バイト）も入る。
     1枚で上限を超える画像は単独のファイルにする。画像が0枚でも1ファイル目（データ）は必ず作る */
  function planParts(items, opts) {
    const maxBytes = Math.max(1, (opts && opts.maxBytes) || config.maxPartBytes);
    const maxImages = Math.max(1, (opts && opts.maxImages) || config.maxPartImages);
    const parts = [{ items: [], bytes: (opts && opts.firstReserve) || 0 }];
    for (const it of items) {
      let cur = parts[parts.length - 1];
      const size = it.size || 0;
      if (cur.items.length && (cur.items.length >= maxImages || cur.bytes + size > maxBytes)) { cur = { items: [], bytes: 0 }; parts.push(cur); }
      else if (!cur.items.length && cur.bytes && cur.bytes + size > maxBytes && parts.length === 1) { cur = { items: [], bytes: 0 }; parts.push(cur); }
      cur.items.push(it); cur.bytes += size;
    }
    return parts.map(p => p.items);
  }
  /* 設定（1件にカテゴリー・登録カード・学習内容などが入っている）の復元。丸ごと置き換え・丸ごと見送りにすると、
     新しい端末でバックアップの記録だけが先にできている場合などに、片方の設定がすべて失われる（同期と同じ原因。2026-12-22）。
     バックアップの方が新しい: 項目ごとに合わせ、この端末にだけある項目は残す。この端末の方が新しい: 無い項目と無いカードだけを補う（ある項目は変えない）。
     戻り値は保存する内容。変わらなければ null */
  function restoreSettings(cur, d) {
    const L = typeof SyncLogic !== 'undefined' ? SyncLogic : require('./cloud.js').SyncLogic;
    let out;
    if ((d.updated || '') > (cur.updated || '')) out = L.mergeSettings(L.strip(cur), L.strip(d), false).doc;
    else {
      out = Object.assign({}, L.strip(d), L.strip(cur));
      const has = new Set((cur.cards || []).map(c => c.id));
      if (cur.cards && d.cards) out.cards = cur.cards.concat(d.cards.filter(c => c && c.id && !has.has(c.id)));
    }
    if (L.same(out, cur)) return null;
    if (cur._sync) out._sync = cur._sync;
    return out;
  }
  /* 記録の統合計画: 無い→追加、バックアップの方が updated が新しい→更新、それ以外→変更なし（既存データを消さない） */
  function planRecords(data, getLocal) {
    const plan = { add: [], update: [], skip: 0, bad: 0 };
    if (!data || data.app !== 'keihi') return null;
    for (const k of ['tx', 'rc', 'misc']) for (const d of (data[k] || [])) {
      if (!d || !d.id) { plan.bad++; continue; }
      const cur = getLocal(k, d.id);
      if (!cur) plan.add.push([k, d]);
      else if (k === 'misc' && d.id === 'settings') { const m = restoreSettings(cur, d); if (m) plan.update.push([k, m]); else plan.skip++; }
      else if ((d.updated || '') > (cur.updated || '')) plan.update.push([k, d]);
      else plan.skip++;
    }
    return plan;
  }
  /* 秘密情報を取り除いた localStorage の写し */
  function sanitizeLocal(src) {
    const out = {};
    for (const k of LOCAL_KEYS) {
      const raw = src[k];
      if (raw == null) continue;
      if (k === 'kh_ai_cfg') {
        try {
          const o = JSON.parse(raw) || {};
          for (const key of Object.keys(o)) if (SECRET_RE.test(key)) delete o[key];
          out[k] = JSON.stringify(o);
        } catch (e) { /* 壊れた設定は含めない */ }
      } else out[k] = String(raw);
    }
    return out;
  }
  /* 選ばれたファイルの組み合わせを検査: 同じバックアップか、欠けている番号は何か */
  function checkParts(infos) {
    const ids = [...new Set(infos.map(i => i.backupId))];
    if (ids.length > 1) return { error: 'mixed', ids };
    const byIdx = new Map();
    const dup = [];
    for (const i of infos) { if (byIdx.has(i.index)) dup.push(i.index); else byIdx.set(i.index, i); }
    const total = Math.max(0, ...infos.map(i => i.total || 0));
    const missing = [];
    for (let n = 1; n <= total; n++) if (!byIdx.has(n)) missing.push(n);
    const bad = infos.filter(i => !(i.index >= 1 && i.index <= i.total) || i.total !== total).map(i => i.index);
    return { backupId: ids[0] || null, total, present: [...byIdx.keys()].sort((a, b) => a - b), missing, dup, bad };
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fileName(d, index, total) {
    const ts = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes());
    return 'MYFINANCE_backup_' + ts + '_part' + pad2(index) + '-of-' + pad2(total) + EXT;
  }
  /* バックアップ状況（純粋関数）。records は tx/rc/misc の全レコード（ごみ箱を含む） */
  function computeStatus(lastAt, records, now) {
    now = now || Date.now();
    const changes = { tx: 0, rc: 0, misc: 0 };
    let total = 0, since = 0;
    for (const [kind, r] of records) {
      if (!r || r.id === 'settings') continue; // 設定はバックアップ記録の保存自体で更新されるため数えない
      total++;
      const t = r.updated || r.created || '';
      if (!lastAt || t > lastAt) { since++; changes[kind] = (changes[kind] || 0) + 1; }
    }
    const ageDays = lastAt ? Math.max(0, Math.floor((now - Date.parse(lastAt)) / DAY)) : null;
    let needed = false, reason = '';
    if (!total) reason = '';
    else if (!lastAt) { needed = true; reason = 'まだ一度もバックアップしていません'; }
    else if (ageDays > config.staleDays) { needed = true; reason = '前回のバックアップから' + ageDays + '日たっています'; }
    else if (since > config.maxChanges) { needed = true; reason = '前回のバックアップ以降、' + since + '件の追加・変更があります'; }
    return { lastAt: lastAt || null, ageDays, itemsSinceBackup: since, needed, reason, changes, total };
  }
  function shouldRemindAt(st, lastRemind, now) {
    if (!st || !st.needed) return false;
    const last = lastRemind ? Date.parse(lastRemind) : 0;
    return !last || (now - last) >= config.remindEveryDays * DAY;
  }

  /* ================= 暗号化（従来と同じ形式。メモリ節約のため結果を1つの配列にまとめ直さない） ================= */
  async function deriveKey(password, salt, usage) {
    const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const keyBits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
    return crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, [usage]);
  }
  async function encryptToBlob(bytes, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, 'encrypt');
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
    const head = new Uint8Array(32); head.set(new TextEncoder().encode('KHB1'), 0); head.set(salt, 4); head.set(iv, 20);
    return new Blob([head, ct], { type: 'application/octet-stream' });
  }
  async function decrypt(bytes, password) {
    const hasMagic = bytes[0] === 0x4B && bytes[1] === 0x48 && bytes[2] === 0x42 && bytes[3] === 0x31; // 'KHB1'
    const off = hasMagic ? 4 : 0;
    const salt = bytes.slice(off, off + 16), iv = bytes.slice(off + 16, off + 28);
    const key = await deriveKey(password, salt, 'decrypt');
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, bytes.subarray(off + 28)));
  }
  async function sha256(bytes) {
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const bad = (code, message) => { const e = new Error(message); e.code = code; return e; };

  /* ================= 状況・記録 ================= */
  function readLocal(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; } }
  function lastBackup() {
    const a = readLocal(STATUS_KEY), b = Store.st.settings && Store.st.settings.lastBackup;
    return [a, b].filter(x => x && x.at).sort((x, y) => (y.at || '').localeCompare(x.at || ''))[0] || null;
  }
  function allRecords() {
    const r = [];
    for (const k of ['tx', 'rc', 'misc']) for (const d of Store.st[k].values()) r.push([k, d]);
    return r;
  }
  function status() {
    const lb = lastBackup();
    const s = computeStatus(lb ? lb.at : null, allRecords(), Date.now());
    s.last = lb;
    return s;
  }
  function shouldRemind() {
    let s; try { s = status(); } catch (e) { return false; }
    let last = null; try { last = localStorage.getItem(REMIND_KEY); } catch (e) { /* ignore */ }
    if (!shouldRemindAt(s, last, Date.now())) return false;
    try { localStorage.setItem(REMIND_KEY, new Date().toISOString()); } catch (e) { /* ignore */ }
    return true;
  }
  function recordSuccess(summary) {
    const rec = Object.assign({ at: new Date().toISOString() }, summary);
    try { localStorage.setItem(STATUS_KEY, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    try { Store.saveSettings({ lastBackup: rec }); } catch (e) { /* ignore */ }
    return rec;
  }
  /* 不完全なバックアップ（読み出せない画像を除いたもの）の記録。成功の記録（lastBackup）とは別に残す */
  function recordPartial(summary) {
    const rec = Object.assign({ at: new Date().toISOString() }, summary);
    try { localStorage.setItem(PARTIAL_KEY, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  }
  function collectLocal() {
    const src = {};
    try { for (const k of LOCAL_KEYS) { const v = localStorage.getItem(k); if (v != null) src[k] = v; } } catch (e) { /* ignore */ }
    return sanitizeLocal(src);
  }
  /* 復元: 端末ごとの設定は、この端末にまだ無いものだけ書き戻す（今の端末の設定・ログイン状態を壊さない） */
  function restoreLocal(local) {
    let n = 0;
    if (!local) return n;
    for (const k of LOCAL_KEYS) {
      if (local[k] == null) continue;
      try { if (localStorage.getItem(k) == null) { localStorage.setItem(k, local[k]); n++; } } catch (e) { /* ignore */ }
    }
    return n;
  }

  /* ================= 画像の読み出し（2026-12-21） =================
     iPhone の Safari では、IndexedDB に保存した画像（Blob）の読み出しが「The I/O read operation failed.」
     （NotReadableError）で失敗することがある（Blob の実体のファイルを読めない状態。一時的なものと、繰り返しても読めないものがある）。
     1枚の失敗でバックアップ全体が止まらないよう、読み方を変えて再試行し、それでも読めない画像は「読み出せない画像」として本人に示す。
     読み出せない画像を削除・変更することはない（読むだけ）。除外したバックアップは「不完全」として記録し、成功扱いにしない */
  const errText = e => (e && (e.name && e.name !== 'Error' ? e.name + ': ' : '') + (e.message || String(e))) || '不明';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function viaFileReader(blob) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error || new Error('FileReader')); fr.readAsArrayBuffer(blob); });
  }
  async function viaChunks(blob) {
    const out = new Uint8Array(blob.size), step = 1024 * 1024;
    for (let o = 0; o < blob.size; o += step) out.set(new Uint8Array(await blob.slice(o, Math.min(blob.size, o + step)).arrayBuffer()), o);
    return out.buffer;
  }
  const READERS = [['arrayBuffer', b => b.arrayBuffer()], ['FileReader', viaFileReader], ['Response', b => new Response(b).arrayBuffer()], ['slice', viaChunks]];
  /* 1枚の画像を読む。成功: {bytes, mime, via}。記録が無い: {gone:true}。読めない: {error, blob} */
  async function readImage(id, retries) {
    const tries = [];
    let last = null;
    for (let a = 0; a <= (retries == null ? 2 : retries); a++) {
      if (a) await sleep(250 * a);
      let rec;
      try { rec = await DB.get('images', id); } catch (e) { tries.push('DB: ' + errText(e)); continue; }
      if (!rec || !rec.blob) return { gone: true };
      last = rec.blob;
      for (const [name, fn] of READERS) {
        try {
          const bytes = new Uint8Array(await fn(rec.blob));
          if (bytes.length !== rec.blob.size) throw new Error('サイズが一致しません（' + bytes.length + ' / ' + rec.blob.size + '）');
          return { bytes, mime: rec.blob.type || rec.mime || '', via: name + (a ? '（' + (a + 1) + '回目）' : '') };
        } catch (e) { tries.push(name + ': ' + errText(e)); }
      }
    }
    return { error: [...new Set(tries)].join(' / '), blob: last };
  }
  /* 読み出せない画像の代わり（救済）: ①表示できるなら描き直した JPEG ②一覧用の縮小画像。元の画像には手を加えない */
  async function rescueImage(id, blob) {
    if (blob && /^image\//.test(blob.type || '') && typeof Img !== 'undefined') {
      try {
        const j = await Img.compress(blob, 4096, 0.92);
        if (j && j.size) return { bytes: new Uint8Array(await j.arrayBuffer()), mime: 'image/jpeg', kind: 'redrawn' };
      } catch (e) { /* 次へ */ }
    }
    try {
      const t = await readImage('thumb:' + id, 1);
      if (t.bytes && t.bytes.length) return { bytes: t.bytes, mime: t.mime || 'image/jpeg', kind: 'thumb' };
    } catch (e) { /* なし */ }
    return null;
  }
  /* 読み出せない画像が、どの領収書のものかを本人が分かるように */
  function imageLabel(id) {
    const rc = Store.st.rc.get(id), tx = rc && rc.txId ? Store.st.tx.get(rc.txId) : null;
    const parts = [];
    if (tx) parts.push([tx.date, tx.payee || tx.name || '', tx.amount != null ? Number(tx.amount).toLocaleString('ja-JP') + ' ' + (tx.cur || '') : ''].filter(Boolean).join(' '));
    else if (rc) parts.push('取引に未登録の領収書');
    else parts.push('領収書の記録なし');
    if (rc && rc.created) parts.push('取り込み ' + fmtAt(rc.created));
    if (rc && rc.del) parts.push('ごみ箱');
    if (rc && (rc.mime || '').includes('pdf')) parts.push('PDF');
    return parts.join('・');
  }
  /* 全画像を読めるか確かめる（書き込みはしない）。救済できるかどうかも調べる */
  async function checkImages(onProgress) {
    const items = await imageInventory();
    const unreadable = [];
    for (let i = 0; i < items.length; i++) {
      if (onProgress) try { onProgress(i + 1, items.length); } catch (e) { /* ignore */ }
      const r = await readImage(items[i].id);
      if (r.gone || r.bytes) continue;
      const rs = await rescueImage(items[i].id, r.blob);
      unreadable.push({ id: items[i].id, size: items[i].size, mime: items[i].mime, error: r.error, rescue: rs ? rs.kind : null, rescueSize: rs ? rs.bytes.length : 0, label: imageLabel(items[i].id) });
    }
    return { total: items.length, ok: items.length - unreadable.length, unreadable };
  }

  /* ================= この端末にまだ無い画像（同期を使っているとき。2026-12-22） =================
     別の端末で撮った画像は、必要になったときや同期のついでに少しずつ取得する。取得し終わる前にこの端末でバックアップを作ると
     画像が入らないので、作成の前に取得し、それでも無いものは本人に知らせて「不完全」として扱う。同期を使っていなければ常に0件 */
  async function notHere() {
    if (typeof CloudSync === 'undefined' || !CloudSync.missingImages) return [];
    return CloudSync.missingImages();
  }
  async function fetchNotHere(onProgress, isCancelled) {
    const list = await notHere();
    for (let i = 0; i < list.length; i++) {
      if (isCancelled && isCancelled()) break;
      if (onProgress) onProgress(i + 1, list.length);
      if (!(await CloudSync.fetchImage(list[i])) && !CloudSync.status().online) break;
    }
    return list.length ? (await notHere()).filter(r => !r.del) : [];
  }

  /* ================= 作成 ================= */
  async function imageInventory() {
    // 一覧用の縮小画像（'thumb:<id>'）は端末で作り直せるためバックアップに含めない
    const keys = (await DB.getAllKeys('images')).filter(k => !String(k).startsWith('thumb:'));
    const items = [];
    for (const key of keys) {
      let rec;
      try { rec = await DB.get('images', key); }
      catch (e) { items.push({ id: String(key), size: 0, mime: '' }); continue; } // 記録ごと読めない画像: 一覧に残し、readImage の再試行と「読み出せない画像」の扱いに任せる
      if (!rec || !rec.blob) continue;
      // 圧縮保存した画像は rec.mime が元の形式のままのことがあるため、実体（Blob）の形式を優先する
      const mime = rec.blob.type || rec.mime || '';
      items.push({ id: String(key), size: rec.blob.size || rec.size || 0, mime });
    }
    return items;
  }
  /* opts.onPart({blob, name, index, total}) は、そのファイルを保存し終えたら resolve する（次のファイルはその後に作る）。
     opts.isCancelled() が true になったら中止（成功記録は残さない） */
  async function create(password, opts) { const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {}; try { return await create0(password, opts); } finally { rel(); } } /* 処理中は更新で読み込み直さない */
  async function create0(password, opts) {
    opts = opts || {};
    const cfg = Object.assign({}, config, opts.config || {});
    const progress = (stage, i, n) => { if (opts.onProgress) try { opts.onProgress(stage, i, n); } catch (e) { /* ignore */ } };
    progress('prepare', 0, 0);
    const data = Store.exportAll();
    data.local = collectLocal();
    const dataBytes = new TextEncoder().encode(JSON.stringify(data));
    const items = await imageInventory();
    const away = (await notHere()).filter(r => !r.del).map(r => r.id);
    if (away.length && !opts.allowIncomplete) throw bad('not_here', 'この端末にまだ届いていない画像が ' + away.length + '件あります。通信できる場所で同期してから、もう一度作成してください');
    let unknown = 0;
    for (const it of items) { if (extFor(it.mime) === 'bin') unknown++; }
    const parts = planParts(items, { maxBytes: cfg.maxPartBytes, maxImages: cfg.maxPartImages, firstReserve: dataBytes.length });
    const total = parts.length, created = new Date(), backupId = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
    const counts = { tx: data.tx.length, rc: data.rc.length, misc: data.misc.length, images: items.length, trashed: [...data.tx, ...data.rc, ...data.misc].filter(d => d && d.del).length };
    const pathOf = it => 'images/' + it.id + '.' + extFor(it.mime);
    const manifest = {
      app: 'keihi', format: FORMAT, backupId, created: created.toISOString(), version: typeof APP_VERSION !== 'undefined' ? APP_VERSION : '', schema: typeof SCHEMA_VERSION !== 'undefined' ? SCHEMA_VERSION : 0,
      total, counts, ids: { tx: data.tx.map(d => d.id), rc: data.rc.map(d => d.id), misc: data.misc.map(d => d.id) },
      parts: parts.map((p, i) => ({ index: i + 1, images: p.map(it => ({ id: it.id, size: it.size, mime: it.mime, path: pathOf(it) })) })),
    };
    if (away.length) manifest.notHere = away;
    const names = [], unreadable = [];
    // 本人が「除いて作成」を選んだ画像は、データ（ファイル1）の目録にも書いておく（復元時に「元の端末で読めなかった画像」と分かるように）
    if (opts.allowIncomplete && opts.knownUnreadable) manifest.unreadable = opts.knownUnreadable.map(u => ({ id: u.id, size: u.size, mime: u.mime, error: u.error, rescue: u.rescue }));
    for (let i = 0; i < total; i++) {
      if (opts.isCancelled && opts.isCancelled()) throw bad('cancelled', '中止しました');
      progress('build', i + 1, total);
      let zip = new JSZip();
      const info = { app: 'keihi', format: FORMAT, backupId, index: i + 1, total, created: manifest.created, hasData: i === 0, images: [] };
      if (i === 0) {
        zip.file('data.json', dataBytes, { compression: 'DEFLATE' });
        zip.file('manifest.json', JSON.stringify(manifest), { compression: 'DEFLATE' });
      }
      for (const it of parts[i]) {
        const r = await readImage(it.id);
        if (r.gone) continue; // 作成中に削除された（復元時に「見つからない画像」として報告される）
        if (!r.bytes) {
          // 読み出せない画像: 本人が「除いて作成」を選んだときだけ続ける（黙って除外しない）
          if (!opts.allowIncomplete) throw bad('unreadable', '画像を読み出せません（' + imageLabel(it.id) + '）: ' + r.error);
          const rs = await rescueImage(it.id, r.blob);
          const u = { id: it.id, size: it.size, mime: it.mime, error: r.error, rescue: rs ? rs.kind : null };
          if (rs) {
            const rp = 'rescue/' + it.id + '.jpg';
            info.images.push({ id: it.id, path: rp, mime: rs.mime, size: rs.bytes.length, sha256: await sha256(rs.bytes), rescued: rs.kind });
            zip.file(rp, rs.bytes);
          }
          unreadable.push(u); info.unreadable = (info.unreadable || []).concat([{ id: u.id, rescue: u.rescue }]);
          continue;
        }
        info.images.push({ id: it.id, path: pathOf(it), mime: it.mime, size: r.bytes.length, sha256: await sha256(r.bytes) });
        zip.file(pathOf(it), r.bytes);
      }
      if (i === 0 && unreadable.length && !manifest.unreadable) manifest.unreadable = unreadable.slice();
      zip.file('part.json', JSON.stringify(info));
      let zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
      zip = null;
      let blob = await encryptToBlob(zipBytes, password);
      zipBytes = null;
      const name = fileName(created, i + 1, total);
      progress('save', i + 1, total);
      if (opts.onPart) await opts.onPart({ blob, name, index: i + 1, total });
      blob = null;
      names.push(name);
    }
    const summary = { backupId, parts: total, counts, files: names, unknownTypes: unknown };
    if (unreadable.length || away.length) {
      // 不完全なバックアップ: 最終バックアップ（成功）の記録は更新しない
      summary.incomplete = true;
      if (away.length) summary.notHere = away.length;
      summary.unreadable = unreadable.map(u => ({ id: u.id, rescue: u.rescue }));
      summary.rescued = unreadable.filter(u => u.rescue).length;
      recordPartial(summary);
      return summary;
    }
    recordSuccess(summary);
    return summary;
  }

  /* ================= 復元 ================= */
  async function readFileBytes(f) {
    if (f instanceof Uint8Array) return f;
    if (f && f.bytes instanceof Uint8Array) return f.bytes;
    return new Uint8Array(await f.arrayBuffer());
  }
  async function openPart(f, password) {
    let bytes = await readFileBytes(f), zipBytes;
    try { zipBytes = await decrypt(bytes, password); }
    catch (e) { throw bad('bad_password', 'パスワードが違うか、ファイルが壊れています' + (f && f.name ? '（' + f.name + '）' : '')); }
    bytes = null;
    try { return await JSZip.loadAsync(zipBytes); }
    catch (e) { throw bad('bad_format', 'バックアップファイルの形式が正しくありません' + (f && f.name ? '（' + f.name + '）' : '')); }
  }
  /* 1回目の読み込み: すべてのファイルを復号して中身を確認するだけ（この段階では何も書き込まない）。
     パスワード違い・別のバックアップの混在・壊れたファイルはここで止める */
  async function prepareRestore(files, password, onProgress) {
    if (!files || !files.length) throw bad('no_files', 'ファイルが選ばれていません');
    const infos = [];
    let data = null, manifest = null, legacyCount = 0;
    for (let n = 0; n < files.length; n++) {
      if (onProgress) try { onProgress('verify', n + 1, files.length); } catch (e) { /* ignore */ }
      const f = files[n];
      let zip = await openPart(f, password);
      const pj = zip.file('part.json');
      let info;
      if (pj) {
        info = JSON.parse(await pj.async('string'));
        if (!info || info.app !== 'keihi' || !info.backupId || !(info.index >= 1)) throw bad('bad_format', 'このアプリのバックアップファイルではありません');
      } else if (zip.file('data.json')) {
        // 従来の1ファイル形式（画像は images/<id>.jpg|pdf）
        legacyCount++;
        info = { legacy: true, backupId: 'legacy:' + legacyCount, index: 1, total: 1, hasData: true,
          images: Object.keys(zip.files).filter(p => p.startsWith('images/') && !zip.files[p].dir).map(p => ({ id: p.replace(/^images\//, '').replace(/\.(jpg|jpeg|pdf|png)$/i, ''), path: p, mime: /\.pdf$/i.test(p) ? 'application/pdf' : '', size: null })) };
      } else throw bad('bad_format', 'バックアップファイルの形式が正しくありません');
      if (zip.file('data.json')) {
        data = JSON.parse(await zip.file('data.json').async('string'));
        if (!data || data.app !== 'keihi') throw bad('bad_app', 'このアプリのバックアップファイルではありません');
        if (zip.file('manifest.json')) manifest = JSON.parse(await zip.file('manifest.json').async('string'));
      }
      info.file = f;
      infos.push(info);
      zip = null;
    }
    const chk = checkParts(infos);
    if (chk.error === 'mixed') throw bad('mixed', '別々の日に作成したバックアップのファイルが混ざっています。同じ日時のファイルだけを選んでください。');
    if (chk.bad.length) throw bad('bad_format', 'ファイル番号が正しくないファイルがあります');
    // 重複して選ばれたファイルは1つだけ使う
    const seen = new Set(), parts = [];
    for (const i of infos.sort((a, b) => a.index - b.index)) { if (!seen.has(i.index)) { seen.add(i.index); parts.push(i); } }
    // 1ファイル目の目録と各ファイルの中身を照合
    const warnings = [];
    let missingImages = 0;
    // 作成した端末で読み出せなかった画像（本人の確認の上で除いたもの。縮小版などの代わりの画像が入っていることがある）
    const srcBad = new Map();
    for (const u of (manifest && manifest.unreadable) || []) srcBad.set(u.id, u);
    for (const p of parts) for (const u of p.unreadable || []) srcBad.set(u.id, u);
    const inParts = new Set(); for (const p of parts) for (const x of p.images) if (!x.rescued) inParts.add(x.id);
    for (const id of [...srcBad.keys()]) if (inParts.has(id)) srcBad.delete(id); // 作成時に読めた分は除く
    const rescuedN = [...srcBad.values()].filter(u => u.rescue).length;
    if (srcBad.size) warnings.push('このバックアップは不完全です。作成した端末で読み出せなかった画像 ' + srcBad.size + '件は元の画像が入っていません' + (rescuedN ? '（うち ' + rescuedN + '件は縮小版などの代わりの画像を、この端末に画像が無い場合だけ入れます）' : '') + '。');
    if (manifest && (manifest.notHere || []).length) warnings.push('このバックアップは不完全です。作成した端末に届いていなかった画像 ' + manifest.notHere.length + '件は入っていません（撮影した端末や同期サーバーには残っています）。');
    if (manifest) {
      if (manifest.backupId !== chk.backupId) throw bad('mixed', '別々の日に作成したバックアップのファイルが混ざっています。');
      for (const mp of manifest.parts || []) {
        const p = parts.find(x => x.index === mp.index);
        if (!p) { missingImages += (mp.images || []).length; continue; }
        const have = new Set(p.images.map(x => x.id));
        const lost = (mp.images || []).filter(x => !have.has(x.id) && !srcBad.has(x.id));
        if (lost.length) { missingImages += lost.length; warnings.push('ファイル' + mp.index + 'に入っていない画像が ' + lost.length + '件あります（作成中に削除された可能性）'); }
      }
    }
    if (chk.missing.length) warnings.push('ファイル ' + chk.missing.join('・') + '（全' + chk.total + 'ファイル中）が選ばれていません。選んだファイルの内容だけを復元します。' + (missingImages ? '画像 ' + missingImages + '件は今回は復元されません。' : '') + '後から残りのファイルを選んで復元しても重複しません。');
    if (!data) warnings.push('取引・領収書情報の入ったファイル（ファイル1）が選ばれていません。画像だけを復元します。');
    const plan = data ? planRecords(data, (k, id) => Store.st[k].get(id)) : { add: [], update: [], skip: 0, bad: 0 };
    // 画像: この端末に無い→追加。同じサイズ→内容（ハッシュ）を適用時に確認。違うサイズ→バックアップの領収書情報の方が新しい場合のみ置き換え
    const backupRc = new Map(((data && data.rc) || []).map(r => [r.id, r]));
    const img = { add: 0, check: 0, replace: 0, keep: 0, total: 0 };
    for (const p of parts) for (const it of p.images) {
      img.total++;
      const cur = await DB.get('images', it.id).catch(() => null);
      if (it.rescued) it.action = (!cur || !cur.blob) ? 'add' : 'keep'; // 代わりの画像は、元の画像がある端末には書かない
      else if (!cur || !cur.blob) it.action = 'add';
      else if (cur.rescued) it.action = 'replace'; // この端末にあるのは縮小版などの代わりの画像。元の画像が届いたので入れ替える
      else if (it.size != null && cur.blob.size === it.size) it.action = 'check';
      else if (it.size == null) it.action = 'check';
      else {
        const lr = Store.st.rc.get(it.id), br = backupRc.get(it.id);
        it.action = (!lr || (br && (br.updated || '') > (lr.updated || ''))) ? 'replace' : 'keep';
      }
      img[it.action]++;
    }
    return { sourceUnreadable: srcBad.size, backupId: chk.backupId, legacy: parts.some(p => p.legacy), total: chk.total, present: chk.present, missing: chk.missing, missingImages, warnings, plan, data, local: data && data.local, parts, images: img, manifest, password };
  }
  function summaryText(p) {
    const s = [];
    s.push('取引・データ: 追加 ' + p.plan.add.length + '件 / 新しい内容で更新 ' + p.plan.update.length + '件 / 変更なし ' + p.plan.skip + '件');
    s.push('領収書画像: 追加 ' + p.images.add + '件' + (p.images.replace ? ' / 置き換え ' + p.images.replace + '件' : '') + (p.images.check ? ' / 既存と照合 ' + p.images.check + '件' : '') + (p.images.keep ? ' / 端末の方が新しいため維持 ' + p.images.keep + '件' : ''));
    s.push('ファイル ' + p.present.length + ' / ' + p.total + ' 件');
    return s.concat(p.warnings).join('\n') + '\n現在のデータが削除されることはありません。';
  }
  /* 2回目の読み込み: 記録を統合し、画像を1ファイルずつ取り出して書き込む（同じ内容の画像は書かない） */
  async function applyRestore(prep, onProgress) {
    const res = { records: prep.plan.add.length + prep.plan.update.length, imagesWritten: 0, imagesSkipped: 0, imagesCorrupt: 0, local: 0, missing: prep.missing, missingImages: prep.missingImages };
    if (res.records) {
      Store.applyRestore(prep.plan);
      const ng = await Promise.all([...prep.plan.add, ...prep.plan.update].map(([, d]) => Store.written(d.id).then(() => 0, () => 1)));
      res.failed = ng.reduce((a, b) => a + b, 0); // 端末に保存できなかった件数（容量不足など）。成功の件数に含めない
      res.records -= res.failed;
    }
    res.local = restoreLocal(prep.local);
    for (let n = 0; n < prep.parts.length; n++) {
      const p = prep.parts[n];
      if (onProgress) try { onProgress('apply', n + 1, prep.parts.length); } catch (e) { /* ignore */ }
      const todo = p.images.filter(it => it.action !== 'keep');
      res.imagesSkipped += p.images.length - todo.length;
      if (!todo.length) continue;
      let zip = await openPart(p.file, prep.password);
      for (const it of todo) {
        const zf = zip.file(it.path);
        if (!zf) { res.imagesCorrupt++; continue; }
        const bytes = await zf.async('uint8array');
        if (it.sha256 && await sha256(bytes) !== it.sha256) { res.imagesCorrupt++; continue; }
        if (it.action === 'check') {
          // この端末の画像が読み出せない（壊れている）ときは、復元を止めずにバックアップの画像で直す
          const cur = await readImage(it.id, 1);
          if (cur.bytes) {
            if (cur.bytes.length === bytes.length && await sha256(cur.bytes) === (it.sha256 || await sha256(bytes))) { res.imagesSkipped++; continue; }
            const lr = Store.st.rc.get(it.id), br = prep.data && (prep.data.rc || []).find(r => r.id === it.id);
            if (lr && !(br && (br.updated || '') > (lr.updated || ''))) { res.imagesSkipped++; continue; }
          }
        }
        if (it.rescued) { const cur = await DB.get('images', it.id).catch(() => null); if (cur && cur.blob) { res.imagesSkipped++; continue; } }
        const mime = it.mime || sniffMime(bytes) || 'image/jpeg';
        await DB.put('images', Object.assign({ id: it.id, blob: new Blob([bytes], { type: mime }), mime, size: bytes.length }, it.rescued ? { rescued: it.rescued } : {}));
        if (it.rescued) res.imagesRescued = (res.imagesRescued || 0) + 1;
        if (Store.dropImageUrl) Store.dropImageUrl(it.id);
        res.imagesWritten++;
      }
      zip = null;
    }
    return res;
  }
  async function restore(files, password, opts) { const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {}; try { return await restore0(files, password, opts); } finally { rel(); } } /* 処理中は更新で読み込み直さない */
  async function restore0(files, password, opts) {
    opts = opts || {};
    const prep = await prepareRestore(files, password, opts.onProgress);
    return { prep, apply: () => applyRestore(prep, opts.onProgress) };
  }

  /* ================= 画面 ================= */
  function fmtAt(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.getFullYear() + '/' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  /* 不完全なバックアップに入っていないもの */
  const leftOut = s => [(s.unreadable || []).length ? '読み出せない画像 ' + s.unreadable.length + '件' : '', s.notHere ? 'この端末に届いていない画像 ' + s.notHere + '件' : ''].filter(Boolean).join('・');
  function partialRow(lastAt) {
    const p = readLocal(PARTIAL_KEY);
    if (!p || !p.at || (lastAt && p.at <= lastAt)) return null;
    return h('div', { class: 'bk-row', id: 'bk-partial-row' }, h('span', { class: 'bk-l', text: '不完全なバックアップ' }),
      h('span', { class: 'bk-v', text: fmtAt(p.at) + '（' + leftOut(p) + 'を除く・' + p.parts + 'ファイル）' }));
  }
  function statusCard() {
    const s = status();
    const c = s.changes || {};
    const changed = [c.tx ? '取引 ' + c.tx + '件' : '', c.rc ? '領収書 ' + c.rc + '件' : '', c.misc ? 'その他 ' + c.misc + '件' : ''].filter(Boolean).join('・');
    const last = s.last;
    return h('div', { class: 'bk-status', id: 'bk-status' },
      s.needed ? h('div', { class: 'banner warn bk-remind', id: 'bk-remind' }, h('span', { text: s.reason + '。暗号化バックアップを作成してください。' })) : null,
      h('div', { class: 'bk-row' }, h('span', { class: 'bk-l', text: '最終バックアップ' }), h('span', { class: 'bk-v', id: 'bk-last', text: s.lastAt ? fmtAt(s.lastAt) + '（' + (s.ageDays === 0 ? '今日' : s.ageDays + '日前') + '）' : 'まだありません' })),
      last && last.counts ? h('div', { class: 'bk-row' }, h('span', { class: 'bk-l', text: '内容' }), h('span', { class: 'bk-v', text: '取引 ' + last.counts.tx + '件・領収書 ' + last.counts.rc + '件・画像 ' + last.counts.images + '件（' + last.parts + 'ファイル）' })) : null,
      partialRow(s.lastAt),
      h('div', { class: 'bk-row' }, h('span', { class: 'bk-l', text: 'その後の変更' }), h('span', { class: 'bk-v', id: 'bk-since', text: s.lastAt ? (s.itemsSinceBackup ? s.itemsSinceBackup + '件（' + changed + '）' : 'なし') : '—' })));
  }
  /* 読み出せない画像の一覧（本人がどの領収書か分かるように。端末の画像は削除・変更しない） */
  function unreadableList(list) {
    return h('div', { class: 'stack', id: 'bk-unreadable' },
      h('p', { class: 'note', text: '読み出せない画像 ' + list.length + '件（端末内の画像・領収書・取引は削除も変更もしていません）' }),
      h('ul', { class: 'bk-bad-list' }, ...list.map(u => h('li', { class: 'bk-bad', 'data-id': u.id },
        h('div', { text: u.label || u.id }),
        h('div', { class: 'note', text: (u.rescue === 'redrawn' ? '代わりに：表示できる画像を描き直して保存できます' : u.rescue === 'thumb' ? '代わりに：一覧用の縮小画像だけ保存できます' : '代わりの画像もありません') + '（' + (u.error || '') + '）' })))));
  }
  /* 画像の読み出しの確認だけを行う画面（バックアップは作らない） */
  async function runCheckUI() {
    const msg = h('p', { class: 'bk-progress', id: 'bk-check-progress', text: '画像を確認しています…' });
    const out = h('div', { class: 'stack' });
    const sheet = Sheet.open({ title: '画像の読み出しを確認', body: h('div', { class: 'stack' }, msg, out) });
    try {
      const r = await checkImages((i, n) => { msg.textContent = '画像を確認しています… ' + i + ' / ' + n; });
      msg.textContent = r.unreadable.length ? '画像 ' + r.total + '件のうち ' + r.unreadable.length + '件を読み出せません' : 'すべての画像（' + r.total + '件）を読み出せました';
      if (r.unreadable.length) out.append(unreadableList(r.unreadable));
      out.append(h('button', { type: 'button', class: 'btn', id: 'bk-check-close', text: '閉じる', onclick: () => sheet.close() }));
      return r;
    } catch (e) {
      console.error(e);
      msg.textContent = '確認できませんでした（' + errText(e) + '）';
      return null;
    }
  }
  /* 作成画面: 先に全画像を読めるか確かめる → 読めない画像があれば本人に一覧を示して選んでもらう → 1ファイルずつ作って保存する。
     複数ファイルの場合は、1ファイルごとに本人のタップで保存する（iPhone で確実に保存させるため・メモリ節約） */
  async function runCreateUI() {
    const pw = await passwordDialog('暗号化バックアップのパスワード', { confirm: true });
    if (!pw) return null;
    let cancelled = false, finished = false;
    const msg = h('p', { class: 'bk-progress', id: 'bk-progress', text: '準備しています…' });
    const note = h('p', { class: 'note', text: '画像が多い場合は複数のファイルに分けて保存します。すべてのファイルを同じ場所（「ファイル」アプリ等）に保存してください。' });
    const extra = h('div', { class: 'stack' });
    const slot = h('div', { class: 'btn-row' });
    const sheet = Sheet.open({ title: '暗号化バックアップを作成', body: h('div', { class: 'stack' }, msg, note, extra, slot), onClose: () => { if (!finished) cancelled = true; } });
    let stage = '画像の確認';
    try {
      const away = await fetchNotHere((i, n) => { msg.textContent = '別の端末で撮った画像を取得しています… ' + i + ' / ' + n; }, () => cancelled);
      if (cancelled) throw bad('cancelled', '中止しました');
      const chk = await checkImages((i, n) => { msg.textContent = '画像を確認しています… ' + i + ' / ' + n; });
      if (cancelled) throw bad('cancelled', '中止しました');
      let allowIncomplete = false;
      if (chk.unreadable.length || away.length) {
        const nr = chk.unreadable.filter(u => u.rescue).length;
        msg.textContent = [chk.unreadable.length ? '画像 ' + chk.total + '件のうち ' + chk.unreadable.length + '件を、この端末で読み出せませんでした。' : '', away.length ? '別の端末で撮った画像 ' + away.length + '件が、この端末にまだ届いていません。' : ''].filter(Boolean).join('');
        if (away.length) extra.append(h('p', { class: 'note', id: 'bk-away', text: '通信できる場所で「iPhone と Mac の同期」を行ってから作り直すと、すべての画像が入ります。急ぐときは、撮影した端末でバックアップを作ってください。' }));
        extra.append(chk.unreadable.length ? unreadableList(chk.unreadable) : h('div'),
          h('p', { class: 'note', text: '「除いて作成」を選ぶと、それ以外のデータ（取引・領収書の情報・ほかの画像すべて）と、代わりの画像（' + nr + '件）を入れた不完全なバックアップを作ります。不完全なバックアップは「最終バックアップ」として記録しません。' }));
        const go = await new Promise(resolve => {
          clear(slot).append(
            h('button', { type: 'button', class: 'btn primary', id: 'bk-partial', text: (chk.unreadable.length ? '読み出せない画像' : '届いていない画像') + 'を除いて作成（不完全）', onclick: () => resolve(true) }),
            h('button', { type: 'button', class: 'btn', id: 'bk-stop', text: '作成しない', onclick: () => resolve(false) }));
          const iv = setInterval(() => { if (cancelled) { clearInterval(iv); resolve(false); } }, 300);
        });
        clear(slot);
        if (!go) throw bad('cancelled', '中止しました');
        allowIncomplete = true;
      }
      stage = 'ファイルの作成';
      const sum = await create(pw, {
        allowIncomplete, knownUnreadable: chk.unreadable,
        isCancelled: () => cancelled,
        onProgress: (st, i, n) => { if (st === 'build') msg.textContent = 'ファイル ' + i + ' / ' + n + ' を作成しています…'; },
        onPart: ({ blob, name, index, total }) => {
          if (total === 1) return Store.download(name, blob);
          msg.textContent = 'ファイル ' + index + ' / ' + total + ' ができました';
          return new Promise((resolve, reject) => {
            const iv = setInterval(() => { if (cancelled) { clearInterval(iv); reject(bad('cancelled', '中止しました')); } }, 300);
            clear(slot).append(h('button', { type: 'button', class: 'btn primary big', id: 'bk-part-save', text: 'ファイル ' + index + ' / ' + total + ' を保存', onclick: async () => {
              clearInterval(iv);
              try { await Store.download(name, blob); clear(slot); resolve(); } catch (e) { reject(e); }
            } }));
          });
        },
      });
      finished = true;
      if (sum.incomplete) {
        msg.textContent = '不完全なバックアップを作成しました（' + sum.parts + ' ファイル）。' + leftOut(sum) + 'は元の画像が入っていません（代わりの画像 ' + sum.rescued + '件）。最終バックアップの記録は更新していません。';
        toast('不完全なバックアップを保存しました（' + leftOut(sum) + 'を除く）', 'warn');
      } else {
        msg.textContent = 'バックアップが完了しました（' + sum.parts + ' ファイル）';
        toast('暗号化バックアップを保存しました（' + sum.parts + 'ファイル）', 'ok');
      }
      clear(slot).append(h('button', { type: 'button', class: 'btn primary', id: 'bk-done', text: '閉じる', onclick: () => sheet.close() }));
      return sum;
    } catch (e) {
      finished = true;
      if (e && e.code === 'cancelled') { toast('バックアップを中止しました'); msg.textContent = 'バックアップを中止しました（端末のデータは変更していません）'; return null; }
      console.error(e);
      msg.textContent = 'バックアップの作成に失敗しました（' + stage + '：' + errText(e) + '）。端末のデータは変更していません。';
      toast('バックアップの作成に失敗しました（' + errText(e) + '）', 'err');
      return null;
    }
  }
  async function runRestoreUI(files) {
    if (!files || !files.length) return null;
    const pw = await passwordDialog('バックアップのパスワードを入力', { confirm: false, hint: 'バックアップ作成時に設定したパスワードを入力してください。複数ファイルに分かれている場合は、すべてのファイルをまとめて選んでください。' });
    if (!pw) return null;
    toast('ファイルを確認しています…（' + files.length + 'ファイル）');
    let r;
    try { r = await restore(files, pw); }
    catch (e) {
      console.error(e);
      toast(e && e.code === 'bad_password' ? e.message : 'ファイルを読み込めませんでした（' + ((e && e.message) || '不明') + '）', 'err');
      return null;
    }
    const p = r.prep;
    if (!p.plan.add.length && !p.plan.update.length && !p.images.add && !p.images.replace && !p.images.check) { toast('復元するデータはありません（すべて最新です）'); return { nothing: true }; }
    if (!(await confirmDlg('暗号化バックアップから復元しますか？', { detail: summaryText(p), ok: '復元する' }))) return null;
    try {
      const res = await r.apply();
      const warn = p.missing.length || res.imagesCorrupt || res.failed;
      toast('復元しました（データ ' + res.records + '件・画像 ' + res.imagesWritten + '件）' + (res.failed ? '。端末に保存できなかったデータ ' + res.failed + '件（空き容量を増やし、アプリを開き直してから、もう一度復元してください）' : '') + (p.missing.length ? '。ファイル ' + p.missing.join('・') + ' がありません' : '') + (res.imagesCorrupt ? '。壊れた画像 ' + res.imagesCorrupt + '件' : '') + (p.sourceUnreadable ? '。不完全なバックアップのため元の画像が無いもの ' + p.sourceUnreadable + '件' : ''), warn || p.sourceUnreadable ? 'warn' : 'ok');
      return res;
    } catch (e) {
      console.error(e);
      toast('復元の途中で失敗しました（' + ((e && e.message) || '不明') + '）。もう一度同じファイルで復元すると続きから反映されます。', 'err');
      return null;
    }
  }
  /* 更新の前に、バックアップが必要な状態なら確認する（失って困るデータがある場合のみ） */
  function beforeUpdate(go) {
    let s, worth = false;
    try { s = status(); worth = Store.rcs().length >= 1 || s.total >= 20; } catch (e) { return go(); }
    if (!s.needed || !worth) return go();
    let done = false;
    const fin = v => { if (done) return; done = true; el.remove(); if (v === 'go') go(); else if (v === 'backup') location.hash = '#export'; };
    const el = h('div', { class: 'dlg-wrap' }, h('div', { class: 'sheet-bg', onclick: () => fin(null) }),
      h('div', { class: 'dlg', role: 'alertdialog', 'aria-modal': 'true' },
        h('p', { class: 'dlg-msg', text: '更新の前にバックアップしませんか？' }),
        h('p', { class: 'dlg-detail', text: s.reason + '。更新で保存データが消えることはありませんが、念のため暗号化バックアップをおすすめします。' }),
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn primary', type: 'button', id: 'dlg-backup', onclick: () => fin('backup'), text: 'バックアップしてから更新' }),
          h('button', { class: 'btn', type: 'button', id: 'dlg-ok', onclick: () => fin('go'), text: 'このまま更新' }))));
    $('#sheets').appendChild(el);
    return null;
  }

  return {
    config, FORMAT, EXT,
    status, shouldRemind, create, restore, prepareRestore, applyRestore, summaryText,
    statusCard, runCreateUI, runRestoreUI, runCheckUI, beforeUpdate, recordSuccess, checkImages, readImage,
    // 単体テスト用の純粋関数
    planParts, planRecords, sanitizeLocal, checkParts, computeStatus, shouldRemindAt, fileName, extFor, sniffMime,
  };
})();

if (typeof module !== 'undefined') module.exports = Backup;
