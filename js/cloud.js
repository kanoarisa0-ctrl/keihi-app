/* cloud.js — iPhone と Mac の同期（任意機能。Supabase を fetch だけで直接呼ぶ。外部ライブラリ・CDN 不要）

   基本方針（データを失わないこと最優先）:
   - この端末の IndexedDB が常に正本。同期が未設定・オフライン・失敗・ログイン切れでも、アプリの動作は一切変わらない
   - 端末で保存したものは、送信待ちリスト（IndexedDB 'syncQueue'。再読み込みしても消えない）に記録してから送る
   - サーバー側は行ごとに単調増加の番号（rev）を持ち、送信時に「前回受け取った rev」を添える。食い違ったら競合
   - 競合時は updated が新しい方を残し、もう一方は「競合コピー」として保存（設定画面で採用・破棄を選べる）。
     削除と編集がぶつかった場合は編集を残す（削除を取り消す）
   - 削除は論理削除（del）のみ伝える。サーバーから行を消すことはしない
   - 領収書の画像・PDF は Storage（非公開バケット receipts、パス `${uid}/${領収書ID}`）へ1枚ずつ送る。
     別の端末では、画像が必要になった時点で取得し、この端末の IndexedDB に保存する
   サーバー側の準備は docs/supabase/schema.sql と docs/supabase/SETUP.md を参照 */
'use strict';

/* ---- 判定ロジック（純粋関数。node の単体テストから直接呼べる） ---- */
const SyncLogic = (() => {
  const LOCAL_ONLY_PREFIX = 'syncconflict_';
  /* 送信してよいデータか（競合コピーはこの端末だけのもの） */
  function syncable(kind, doc) {
    if (!['tx', 'rc', 'misc'].includes(kind) || !doc || !doc.id) return false;
    if (String(doc.id).startsWith(LOCAL_ONLY_PREFIX)) return false;
    if (kind === 'misc' && doc._t === 'conflict') return false;
    return true;
  }
  /* 同期用の管理情報を除いたデータ本体 */
  function strip(doc) { if (!doc) return doc; const o = Object.assign({}, doc); delete o._sync; return o; }
  function stable(v) {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  /* 内容が同じか（同期管理情報と画像の保管場所 cloud は比較しない） */
  function same(a, b) {
    const x = strip(a), y = strip(b);
    delete x.cloud; delete y.cloud;
    return stable(x) === stable(y);
  }
  /* この端末が最後に受け取ったサーバーの rev（別アカウントで同期したものは無効） */
  function baseRev(doc, uid) { return doc && doc._sync && doc._sync.u === uid && Number.isFinite(+doc._sync.r) ? +doc._sync.r : null; }
  /* サーバーの行 → アプリのデータ */
  function rowDoc(row) {
    const d = Object.assign({}, (row && row.data && typeof row.data === 'object') ? row.data : {});
    d.id = row.id;
    if (row.deleted && !d.del) d.del = row.client_updated || new Date().toISOString();
    delete d._sync;
    return d;
  }
  function withSync(doc, rev, uid) { return Object.assign({}, doc, { _sync: { r: rev, u: uid } }); }
  /* 画像の保管場所は、どちらかが持っていれば引き継ぐ（画像の取り直し・送り直しを防ぐ） */
  function keepCloud(winner, other) {
    if (winner && !winner.cloud && other && other.cloud && other.cloud.path) return Object.assign({}, winner, { cloud: other.cloud });
    return winner;
  }
  /* サーバーの行 row を、この端末のデータ local に反映するときの判定
     dirty: この端末に未送信の変更がある / device: この端末のID（同時刻のときの決定的な順位付け用）
     戻り値 action:
       'skip'  … 既に反映済み
       'take'  … サーバーの内容を採用（doc を保存）
       'keep'  … この端末の内容を残し、サーバーへ送り直す（doc = 基準 rev を更新したこの端末の内容）
       'adopt' … 内容は同じ。基準 rev だけ更新して送信待ちから外す
     conflict: 採用されなかった側の内容（競合コピーとして保存する）。無ければ null */
  function resolve({ local, row, dirty, uid, device }) {
    const remote = rowDoc(row);
    if (!local) return { action: 'take', doc: withSync(remote, row.rev, uid), conflict: null };
    const base = baseRev(local, uid);
    if (base != null && base >= row.rev) return { action: 'skip', conflict: null };
    if (!dirty) return { action: 'take', doc: withSync(keepCloud(remote, local), row.rev, uid), conflict: null };
    if (same(local, remote)) {
      // 画像の保管場所だけこの端末が新しく知っている場合は、送り直して伝える
      if (local.cloud && local.cloud.path && !(remote.cloud && remote.cloud.path)) return { action: 'keep', doc: withSync(local, row.rev, uid), conflict: null };
      return { action: 'adopt', doc: withSync(keepCloud(remote, local), row.rev, uid), conflict: null };
    }
    const ld = !!local.del, rd = !!remote.del;
    let winner;
    if (ld !== rd) winner = ld ? 'remote' : 'local';          // 削除と編集がぶつかったら編集を残す
    else {
      const lu = local.updated || '', ru = remote.updated || '';
      if (lu !== ru) winner = lu > ru ? 'local' : 'remote';
      else winner = String(device || '') > String(row.device_id || '') ? 'local' : 'remote';
    }
    const bothDeleted = ld && rd; // 両方で削除しただけなら競合として残す必要はない
    if (winner === 'local') return { action: 'keep', doc: withSync(keepCloud(local, remote), row.rev, uid), conflict: bothDeleted ? null : { kept: 'local', local: strip(local), remote } };
    return { action: 'take', doc: withSync(keepCloud(remote, local), row.rev, uid), conflict: bothDeleted ? null : { kept: 'remote', local: strip(local), remote } };
  }
  /* 送信する1件分 */
  function pushItem(kind, doc, uid, device) {
    return { kind, id: doc.id, data: strip(doc), deleted: !!doc.del, device_id: device, client_updated: doc.updated || null, base_rev: baseRev(doc, uid) };
  }
  /* 送信待ちの1件（同じデータは1件にまとめる。seq で「送信中に再編集されたか」を判定） */
  function queueKey(kind, id) { return kind + ':' + id; }
  /* 失敗回数に応じた次の自動再試行までの待ち時間（15秒→30秒→…最大30分） */
  function backoff(failures) { return failures <= 0 ? 0 : Math.min(30 * 60 * 1000, 15000 * Math.pow(2, failures - 1)); }
  /* 端末での保存（Store.put）の直前に呼ぶ: 画面が古い内容を元に保存した場合でも、
     その間にこの端末自身が送信しただけ（他の端末の変更を受け取っていない）なら同期情報を引き継ぐ。
     （例: 撮影直後に送信 → その後に終わった文字読み取りの結果を保存、で無用な「競合」を作らないため）
     他の端末の変更を受け取っていた場合は引き継がず、送信時に競合として両方の内容を残す */
  function carry(cur, o) {
    if (!cur || !o) return o;
    if (cur.cloud && cur.cloud.path && !o.cloud) o.cloud = cur.cloud;
    const cs = cur._sync, os = o._sync;
    if (cs && 'f' in cs && os !== cs) {
      const ob = os && os.u === cs.u && Number.isFinite(+os.r) ? +os.r : null;
      if (ob === cs.f) o._sync = cs;
    }
    return o;
  }
  /* 秘密のキー（sb_secret_… や service_role の JWT）か。端末に入れると本人以外のデータまで読み書きできてしまうため受け付けない */
  function secretKey(k) {
    const s = String(k || '').trim();
    if (/^sb_secret_/i.test(s)) return true;
    const p = s.split('.');
    if (p.length !== 3) return false;
    try {
      const b = p[1].replace(/-/g, '+').replace(/_/g, '/');
      const txt = typeof atob === 'function' ? atob(b + '==='.slice((b.length + 3) % 4)) : Buffer.from(b, 'base64').toString('utf8');
      return /service_role/.test(JSON.parse(txt).role || '');
    } catch (e) { return false; }
  }
  return { syncable, strip, same, stable, baseRev, carry, rowDoc, withSync, resolve, pushItem, queueKey, backoff, secretKey, LOCAL_ONLY_PREFIX };
})();

const CloudSync = (() => {
  const L = SyncLogic;
  const K_CFG = 'kh_cloud_cfg', K_SES = 'kh_cloud_session', K_STATE = 'kh_cloud_state', K_DEV = 'kh_device_id', K_PURGED = 'kh_cloud_purged';
  const BUCKET = 'receipts', PAGE = 500, BATCH = 50;
  const MAX_FILE = 50 * 1024 * 1024; // バケットの1ファイルの上限（schema.sql の file_size_limit＝無料プランの上限）
  const ls = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } },
    set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 容量不足など。同期は次回やり直せる */ } },
  };
  const outbox = new Map();        // queueKey → {id, kind, rid, seq, purge}
  const listeners = new Set();
  let seqN = Date.now() * 1000, running = null, started = false, timer = null, writeT = null, failures = 0, nextAt = 0;
  let busy = false, refreshP = null;
  const imgP = new Map();

  function changed() { listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }
  function onChange(f) { listeners.add(f); return () => listeners.delete(f); }

  function cfg() { const c = ls.get(K_CFG); return c && c.url && c.anonKey ? c : null; }
  function session() { return ls.get(K_SES); }
  function state() { return ls.get(K_STATE) || {}; }
  function setState(p) { ls.set(K_STATE, Object.assign(state(), p)); }
  function deviceId() {
    let d = null; try { d = localStorage.getItem(K_DEV); } catch (e) { /* ignore */ }
    if (!d) { d = 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10); try { localStorage.setItem(K_DEV, d); } catch (e) { /* ignore */ } }
    return d;
  }
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  function signedIn() { const s = session(); return !!(cfg() && s && s.refresh_token && s.user && s.user.id && !s.expired); }
  /* 一度でもログインした端末は、ログアウト中・ログイン切れでも変更を記録しておく（再ログイン後に送るため） */
  function tracking() { return !!(cfg() && (signedIn() || state().uid)); }

  /* URL の検査: https のみ（動作確認用に localhost の http は許可） */
  function normUrl(u) {
    const s = String(u || '').trim().replace(/\/+$/, '');
    let x; try { x = new URL(s); } catch (e) { return null; }
    if (x.protocol === 'https:' || (x.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(x.hostname))) return x.origin;
    return null;
  }
  function configure({ url, anonKey }) {
    const u = normUrl(url), k = String(anonKey || '').trim();
    if (!u) throw new Error('URL の形式が正しくありません（https://xxxx.supabase.co の形式）');
    if (!k) throw new Error('公開用キー（publishable key または anon key）を入力してください');
    if (L.secretKey(k)) throw new Error('これは秘密のキー（secret / service_role）です。アプリには入れないでください。Supabase の API Keys にある publishable key（sb_publishable_…）を入れてください');
    const prev = cfg();
    ls.set(K_CFG, { url: u, anonKey: k });
    if (prev && prev.url !== u) { ls.set(K_SES, null); setState({ cursor: 0, uid: null, lastError: null }); }
    changed();
  }
  function clearConfig() { ls.set(K_CFG, null); ls.set(K_SES, null); changed(); }

  /* ---- 通信 ---- */
  class SyncError extends Error { constructor(code, msg, status) { super(msg); this.code = code; this.status = status; } }
  const MSG = {
    offline: 'オフラインのため同期を待っています。通信が回復すると自動で送信します。',
    network: 'サーバーに接続できませんでした。自動で再試行します（この端末のデータはそのまま使えます）。',
    server: 'サーバーで一時的なエラーが発生しました。自動で再試行します。',
    auth: 'ログインの有効期限が切れました。もう一度ログインしてください（未送信のデータは保持されています）。',
    schema: 'サーバーの準備が完了していません（Supabase で schema.sql を実行してください）。',
    config: 'URL または公開用キーが正しくありません。',
    quota: 'Supabase の保存容量が上限に達したため、一部の画像を送れませんでした。取引などの内容は同期しています。画像はこの端末に残っており、容量に空きができれば自動で送ります。',
    client: '同期に失敗しました。',
  };
  async function rawFetch(path, opts, timeoutMs) {
    const c = cfg(); if (!c) throw new SyncError('config', MSG.config);
    if (!online()) throw new SyncError('offline', MSG.offline);
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), timeoutMs || 20000) : null;
    try {
      return await fetch(c.url + path, Object.assign({}, opts, { signal: ac ? ac.signal : undefined, headers: Object.assign({ apikey: c.anonKey }, opts.headers || {}) }));
    } catch (e) { throw new SyncError('network', MSG.network); }
    finally { if (t) clearTimeout(t); }
  }
  async function errorOf(res) {
    let body = ''; try { body = await res.text(); } catch (e) { /* ignore */ }
    let j = null; try { j = JSON.parse(body); } catch (e) { /* ignore */ }
    const detail = j && (j.msg || j.message || j.error_description || j.error) || body.slice(0, 120);
    if (res.status >= 500) return new SyncError('server', MSG.server, res.status);
    if (res.status === 401 || res.status === 403) return new SyncError('auth', MSG.auth, res.status);
    if (res.status === 404) return new SyncError('schema', MSG.schema, res.status);
    if (res.status === 429) return new SyncError('server', '短時間に送信が集中しました。少し待ってから自動で再試行します。', res.status);
    const e = new SyncError('client', MSG.client + (detail ? '（' + detail + '）' : ''), res.status); e.detail = detail; return e;
  }
  async function authPost(path, body) {
    const res = await rawFetch('/auth/v1/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw await errorOf(res);
    const txt = await res.text(); try { return txt ? JSON.parse(txt) : {}; } catch (e) { return {}; }
  }
  function saveSession(j) {
    if (!j || !j.access_token || !j.refresh_token || !j.user || !j.user.id) throw new SyncError('client', 'ログイン情報を受け取れませんでした');
    const expAt = j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600);
    ls.set(K_SES, { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: expAt, user: { id: j.user.id, email: j.user.email || '' } });
  }
  async function refresh() {
    if (refreshP) return refreshP;
    refreshP = (async () => {
      const s = session(); if (!s || !s.refresh_token) throw new SyncError('auth', MSG.auth);
      let j;
      try { j = await authPost('token?grant_type=refresh_token', { refresh_token: s.refresh_token }); }
      catch (e) {
        // 更新用トークンが無効（ログアウト済み・期限切れ）。送信待ちは残したまま、再ログインを求める
        if (e.code === 'auth' || e.code === 'client') { ls.set(K_SES, Object.assign({}, s, { expired: true, access_token: null })); throw new SyncError('auth', MSG.auth); }
        throw e;
      }
      saveSession(j);
    })().finally(() => { refreshP = null; });
    return refreshP;
  }
  async function token() {
    const s = session();
    if (!s || s.expired || !s.refresh_token) throw new SyncError('auth', MSG.auth);
    if (!s.access_token || (s.expires_at || 0) - 60 < Date.now() / 1000) await refresh();
    return session().access_token;
  }
  /* 認証付きの呼び出し。401 なら1回だけトークンを更新して再試行 */
  async function api(path, opts, timeoutMs) {
    for (let i = 0; i < 2; i++) {
      const tk = await token();
      const res = await rawFetch(path, Object.assign({}, opts, { headers: Object.assign({ authorization: 'Bearer ' + tk }, (opts && opts.headers) || {}) }), timeoutMs);
      if (res.status === 401 && i === 0) { const s = session(); if (s) ls.set(K_SES, Object.assign({}, s, { access_token: null })); continue; }
      if (!res.ok) throw await errorOf(res);
      return res;
    }
    throw new SyncError('auth', MSG.auth);
  }
  const json = async res => { const t = await res.text(); return t ? JSON.parse(t) : null; };

  /* ---- ログイン（メールに届く6桁のコード） ---- */
  async function signInSendCode(email) {
    const e = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('メールアドレスの形式が正しくありません');
    await authPost('otp', { email: e, create_user: true });
    setState({ pendingEmail: e });
    changed();
  }
  async function signInVerify(email, code) {
    const e = String(email || '').trim(), c = String(code || '').replace(/\s/g, '');
    if (!/^\d{6,10}$/.test(c)) throw new Error('メールに届いた数字のコードを入力してください');
    let j;
    try { j = await authPost('verify', { type: 'email', email: e, token: c }); }
    catch (err) { if (err.code === 'auth' || err.code === 'client') throw new Error('コードが正しくないか、有効期限が切れています。もう一度コードを送ってください'); throw err; }
    saveSession(j);
    const uid = j.user.id, prevUid = state().uid;
    // 別のアカウントに切り替えた場合は、受信位置を最初からにする（端末のデータは消さない）
    if (prevUid !== uid) setState({ uid, cursor: 0 });
    setState({ email: j.user.email || e, pendingEmail: null, lastError: null });
    enqueueUnsynced(uid);
    failures = 0; nextAt = 0;
    changed();
    syncNow().catch(() => {});
    return { uid, email: j.user.email || e };
  }
  async function signOut() {
    const s = session();
    if (s && s.access_token && online()) { try { await rawFetch('/auth/v1/logout', { method: 'POST', headers: { authorization: 'Bearer ' + s.access_token } }, 5000); } catch (e) { /* ログアウトは端末側だけでも完了させる */ } }
    ls.set(K_SES, null);
    setState({ lastError: null });
    changed();
  }

  /* ---- 送信待ちリスト（IndexedDB 'syncQueue'。キー = 種類:ID） ---- */
  function enqueue(kind, rid, purge) {
    const key = L.queueKey(kind, rid);
    const e = { id: key, kind, rid, seq: ++seqN, purge: !!purge };
    outbox.set(key, e);
    if (typeof DB !== 'undefined') DB.put('syncQueue', e).catch(err => console.warn('[Cloud] 送信待ちの記録に失敗（メモリ上には残っています）', err));
    scheduleSoon();
  }
  function dequeue(entry) {
    const cur = outbox.get(entry.id);
    if (!cur || cur.seq !== entry.seq) return; // 送信中に再編集された → 残す
    outbox.delete(entry.id);
    if (typeof DB !== 'undefined') DB.delete('syncQueue', entry.id).catch(() => {});
  }
  async function loadOutbox() {
    try {
      const rows = await DB.getAll('syncQueue');
      for (const r of rows) {
        if (!r || typeof r.id !== 'string' || !r.kind || !r.rid) continue; // 旧形式の行は使わない（消しもしない）
        const cur = outbox.get(r.id);
        if (!cur || cur.seq < r.seq) outbox.set(r.id, r);
        if (r.seq > seqN) seqN = r.seq;
      }
    } catch (e) { console.warn('[Cloud] 送信待ちの読み込みに失敗', e); }
  }
  function onLocalWrite(kind, doc, deleted) {
    if (!tracking() || !doc || !doc.id) return;
    if (deleted) {
      if (String(doc.id).startsWith(L.LOCAL_ONLY_PREFIX)) return;
      // ごみ箱から完全に削除: サーバー側は論理削除のまま残し、この端末に戻ってこないよう記録する
      purged().add(L.queueKey(kind, doc.id)); ls.set(K_PURGED, [...purged()].slice(-3000));
      rememberPurgeBase(kind, doc);
      enqueue(kind, doc.id, true);
      return;
    }
    if (!L.syncable(kind, doc)) return;
    enqueue(kind, doc.id, false);
  }
  /* 初回ログイン時など: このアカウントでまだ送っていないデータをすべて送信待ちにする（端末のデータは消さない） */
  function enqueueUnsynced(uid) {
    if (typeof Store === 'undefined') return;
    for (const kind of ['tx', 'rc', 'misc']) for (const d of Store.st[kind].values()) {
      if (!L.syncable(kind, d)) continue;
      if (L.baseRev(d, uid) == null && !outbox.has(L.queueKey(kind, d.id))) enqueue(kind, d.id, false);
    }
  }
  let purgedSet = null;
  const purged = () => purgedSet || (purgedSet = new Set(ls.get(K_PURGED) || []));
  function isPurged(kind, id) { return purged().has(L.queueKey(kind, id)); }
  function unPurge(kind, id) { const k = L.queueKey(kind, id); if (purged().delete(k)) ls.set(K_PURGED, [...purged()]); }

  /* ---- 受信した内容の反映 ---- */
  function saveConflict(kind, id, c) {
    const at = new Date().toISOString();
    const cid = L.LOCAL_ONLY_PREFIX + kind + '_' + id + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    return Store.applyRemote('misc', { id: cid, _t: 'conflict', kind, rid: id, kept: c.kept, local: c.local, remote: c.remote, at, created: at, updated: at });
  }
  /* 1行を反映（同期的に判定・反映し、保存完了の Promise を返す） */
  function applyRow(row, uid, fromPush) {
    if (!row || !['tx', 'rc', 'misc'].includes(row.kind) || !row.id || !Number.isFinite(+row.rev)) return null;
    const kind = row.kind, id = String(row.id);
    if (id.startsWith(L.LOCAL_ONLY_PREFIX)) return null;
    const local = Store.st[kind].get(id);
    const key = L.queueKey(kind, id), entry = outbox.get(key);
    if (!local && entry && entry.purge) return null; // この端末で完全削除したもの
    if (!local && isPurged(kind, id)) { if (row.deleted) return null; unPurge(kind, id); }
    // 送信時の食い違い（fromPush）はサーバーの方が必ず新しいので、手元の基準 rev では判定しない
    const r = L.resolve({ local: fromPush && local ? L.strip(local) : local, row: Object.assign({}, row, { rev: +row.rev }), dirty: !!entry, uid, device: deviceId() });
    if (r.action === 'skip') return null;
    const ps = [];
    if (r.conflict) ps.push(saveConflict(kind, id, r.conflict));
    ps.push(Store.applyRemote(kind, r.doc));
    if ((r.action === 'take' || r.action === 'adopt') && entry) dequeue(entry);
    return Promise.all(ps);
  }
  async function pull(uid) {
    for (let guard = 0; guard < 1000; guard++) {
      const cursor = +(state().cursor || 0);
      const res = await api('/rest/v1/records?select=kind,id,data,deleted,rev,device_id,client_updated&rev=gt.' + cursor + '&order=rev.asc&limit=' + PAGE, { method: 'GET', headers: { accept: 'application/json' } });
      const rows = (await json(res)) || [];
      if (!Array.isArray(rows)) throw new SyncError('client', MSG.client);
      const ps = []; let max = cursor;
      for (const row of rows) { const p = applyRow(row, uid); if (p) ps.push(p); if (+row.rev > max) max = +row.rev; }
      await Promise.all(ps); // この端末への保存が終わってから受信位置を進める
      if (state().uid !== uid) return; // 途中でアカウントが変わった
      setState({ cursor: max });
      if (rows.length < PAGE) return;
    }
  }

  /* ---- 画像・PDF ---- */
  // 'images' ストアにはサムネイル（キー 'thumb:<領収書ID>'）も入る。サムネイルは各端末で作り直せるので同期しない
  const isThumb = id => String(id).startsWith('thumb:');
  async function localImage(id) { if (isThumb(id)) return null; try { const r = await DB.get('images', id); return r && !r.thumb ? r : null; } catch (e) { return null; } }
  async function uploadImage(rc, uid) {
    const rec = await localImage(rc.id);
    if (!rec || !rec.blob) return null;
    const path = uid + '/' + encodeURIComponent(rc.id);
    let lastErr;
    for (let i = 0; i < 3; i++) {
      try {
        await api('/storage/v1/object/' + BUCKET + '/' + path, { method: 'POST', headers: { 'content-type': rec.blob.type || rec.mime || 'application/octet-stream', 'x-upsert': 'true', 'cache-control': '3600' }, body: rec.blob }, 180000);
        return { path, size: rec.blob.size, at: new Date().toISOString() };
      } catch (e) {
        lastErr = e;
        if (e.status === 413 || (e.detail && /too large|exceeded|quota/i.test(e.detail))) {
          // 1ファイルの上限を超える画像だけは送らない印を付ける。それ以外（容量の上限など）は印を付けず、後で送り直す
          if (rec.blob.size > MAX_FILE) return { path: null, skipped: 'too_large', size: rec.blob.size, at: new Date().toISOString() };
          throw new SyncError('quota', MSG.quota, e.status);
        }
        if (e.code === 'auth' || e.code === 'offline' || e.code === 'schema' || e.code === 'client') throw e;
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, i)));
      }
    }
    throw lastErr;
  }
  /* 別の端末で撮った領収書の画像を取得して、この端末に保存する（必要になった時点で1枚ずつ） */
  function fetchImage(rc) {
    if (!rc || !rc.cloud || !rc.cloud.path || isThumb(rc.id) || !signedIn() || !online()) return Promise.resolve(null);
    const uid = session().user.id;
    if (!String(rc.cloud.path).startsWith(uid + '/')) return Promise.resolve(null);
    if (imgP.has(rc.id)) return imgP.get(rc.id);
    const p = (async () => {
      const have = await localImage(rc.id);
      if (have && have.blob) return have.blob; // 端末の画像を上書きしない
      let lastErr;
      for (let i = 0; i < 3; i++) {
        try {
          const res = await api('/storage/v1/object/authenticated/' + BUCKET + '/' + rc.cloud.path, { method: 'GET' }, 180000);
          const b = await res.blob();
          const mime = rc.mime || b.type || 'application/octet-stream';
          const blob = b.type ? b : new Blob([b], { type: mime });
          if (!(await localImage(rc.id))) await DB.put('images', { id: rc.id, blob, mime, size: blob.size });
          return blob;
        } catch (e) {
          lastErr = e;
          if (e.code !== 'network' && e.code !== 'server') break;
          await new Promise(r => setTimeout(r, 800 * Math.pow(2, i)));
        }
      }
      console.warn('[Cloud] 画像を取得できませんでした', rc.id, lastErr && lastErr.message);
      return null;
    })().finally(() => imgP.delete(rc.id));
    imgP.set(rc.id, p);
    return p;
  }
  /* 同期のついでに、この端末に無い画像を少しずつ取得しておく（Mac でオフラインでも見られるように） */
  async function prefetchImages(limit) {
    let keys; try { keys = new Set(await DB.getAllKeys('images')); } catch (e) { return; }
    let n = 0;
    for (const rc of Store.st.rc.values()) {
      if (n >= limit || !online()) return;
      if (rc.del || !rc.cloud || !rc.cloud.path || isThumb(rc.id) || keys.has(rc.id)) continue;
      n++; await fetchImage(rc);
    }
  }

  /* ---- 送信 ---- */
  async function push(uid) {
    const dev = deviceId();
    let imgBlocked = false; // 容量の上限で画像を送れなかった → この回は画像を送らず、内容だけ送る
    for (let round = 0; round < 20; round++) {
      const entries = [...outbox.values()].sort((a, b) => a.seq - b.seq);
      if (!entries.length) break;
      const batch = [], sent = [];
      for (const e of entries) {
        if (batch.length >= BATCH) break;
        const doc = Store.st[e.kind] && Store.st[e.kind].get(e.rid);
        if (!doc) {
          if (!e.purge) { dequeue(e); continue; }
          // ごみ箱から完全に削除したもの: サーバーの内容は残したまま「削除済み」の印だけ付ける。未送信だったものは送らない
          const base = state().purgedBase && state().purgedBase[e.id];
          if (base == null) { dequeue(e); continue; }
          const now = new Date().toISOString();
          batch.push({ kind: e.kind, id: e.rid, data: { id: e.rid, del: now, purged: now }, deleted: true, merge: true, device_id: dev, client_updated: now, base_rev: base });
          sent.push(e); continue;
        }
        if (!L.syncable(e.kind, doc)) { dequeue(e); continue; }
        let d = doc;
        if (e.kind === 'rc' && !d.del && !d.cloud && !imgBlocked) {
          let cloud = null;
          try { cloud = await uploadImage(d, uid); } // 通信などの失敗は例外 → この回の同期は中断（送信待ちはそのまま）
          catch (err) { if (err.code !== 'quota') throw err; imgBlocked = true; setState({ imgRetry: true }); }
          if (cloud) {
            const cur = Store.st.rc.get(d.id);
            if (cur) { d = Object.assign({}, cur, { cloud }); await Store.applyRemote('rc', d); }
          }
        }
        batch.push(L.pushItem(e.kind, d, uid, dev));
        sent.push(e);
      }
      if (!batch.length) continue;
      const res = await api('/rest/v1/rpc/sync_push', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ p_items: batch }) }, 60000);
      const out = (await json(res)) || [];
      if (!Array.isArray(out)) throw new SyncError('client', MSG.client);
      const ps = []; let progress = false;
      out.forEach((r, i) => {
        const e = sent[i]; if (!e || !r) return;
        if (!r.conflict && Number.isFinite(+r.rev)) {
          progress = true;
          const cur = Store.st[e.kind].get(e.rid);
          if (cur) { const d = L.withSync(cur, +r.rev, uid); d._sync.f = batch[i].base_rev == null ? null : +batch[i].base_rev; ps.push(Store.applyRemote(e.kind, d)); }
          if (e.purge) { const pb = Object.assign({}, state().purgedBase); delete pb[e.id]; setState({ purgedBase: pb }); }
          dequeue(e);
        } else if (r.conflict && r.row) {
          progress = true;
          if (e.purge) { // 完全削除の印を送る前に、別の端末で変更されていた → 何もしない（相手の変更を優先）
            const pb = Object.assign({}, state().purgedBase); delete pb[e.id]; setState({ purgedBase: pb }); dequeue(e); return;
          }
          const p = applyRow(Object.assign({}, r.row, { kind: e.kind, id: e.rid }), uid, true);
          if (p) ps.push(p);
        }
      });
      await Promise.all(ps);
      if (!progress) throw new SyncError('client', MSG.client);
    }
    if (imgBlocked) throw new SyncError('quota', MSG.quota);
  }
  /* 容量の上限で送れなかった画像を、次の同期で送り直す（画像の保管場所 cloud が無い領収書を送信待ちに戻す） */
  function requeueImages() {
    if (!state().imgRetry || typeof Store === 'undefined') return;
    setState({ imgRetry: false });
    for (const rc of Store.st.rc.values()) if (!rc.del && !rc.cloud && L.syncable('rc', rc) && !outbox.has(L.queueKey('rc', rc.id))) enqueue('rc', rc.id, false);
  }
  /* 完全削除の直前にこの端末が知っていたサーバーの rev（完全削除の印を送るために必要） */
  function rememberPurgeBase(kind, doc) {
    const uid = state().uid; if (!uid) return;
    const b = L.baseRev(doc, uid); if (b == null) return;
    const pb = Object.assign({}, state().purgedBase); pb[L.queueKey(kind, doc.id)] = b; setState({ purgedBase: pb });
  }

  /* ---- 同期の実行 ---- */
  function syncNow() {
    // 実行中に頼まれた場合は、今の回が終わってからもう一度実行する（今の回が失敗していても、頼んだ時点以降の内容で必ずやり直す）
    if (running) return running.then(() => syncNow());
    if (!cfg() || !signedIn()) return Promise.resolve(status());
    running = (async () => {
      busy = true; changed();
      try {
        const uid = session().user.id;
        if (state().uid !== uid) setState({ uid, cursor: 0 });
        requeueImages();
        await pull(uid);
        await push(uid);
        failures = 0; nextAt = 0;
        setState({ lastSyncAt: new Date().toISOString(), lastError: null, lastErrorCode: null });
        prefetchImages(30).catch(() => {});
      } catch (e) {
        failures++; nextAt = Date.now() + L.backoff(failures);
        const code = e && e.code || 'client';
        setState({ lastError: code === 'offline' ? null : (e && e.message) || MSG.client, lastErrorCode: code, lastErrorAt: new Date().toISOString() });
        if (code !== 'offline' && code !== 'network') console.warn('[Cloud] 同期エラー（この端末のデータには影響しません）', e);
      } finally {
        busy = false; running = null; changed();
        if (outbox.size && !failures) scheduleSoon(); // 同期中に保存された変更は少し待ってから送る
      }
      return status();
    })();
    return running;
  }
  function auto() { if (running || !signedIn() || !online() || Date.now() < nextAt) return; syncNow().catch(() => {}); }
  function scheduleSoon() { changed(); if (!started || !signedIn()) return; clearTimeout(writeT); writeT = setTimeout(auto, 4000); }

  function status() {
    const c = cfg(), s = session(), stt = state();
    return {
      configured: !!c, url: c ? c.url : '', signedIn: signedIn(), everSignedIn: !!stt.uid,
      needLogin: !!(c && stt.uid && !signedIn()), email: (s && s.user && s.user.email) || stt.email || '', pendingEmail: stt.pendingEmail || '',
      pending: c ? outbox.size : 0, lastSyncAt: stt.lastSyncAt || null, lastError: stt.lastError || null, lastErrorCode: stt.lastErrorCode || null,
      conflicts: typeof Store !== 'undefined' ? conflicts().length : 0, busy, online: online(),
    };
  }
  function conflicts() { return [...Store.st.misc.values()].filter(d => d._t === 'conflict' && String(d.id).startsWith(L.LOCAL_ONLY_PREFIX)).sort((a, b) => (b.at || '').localeCompare(a.at || '')); }
  /* 競合コピーの内容（採用されなかった側）をこの端末の最新として採用する。通常の編集として保存→送信される */
  function adoptConflict(cid) {
    const c = Store.st.misc.get(cid); if (!c || c._t !== 'conflict') return false;
    const other = c.kept === 'local' ? c.remote : c.local;
    const cur = Store.st[c.kind].get(c.rid);
    const doc = Object.assign({}, L.strip(other), { id: c.rid });
    if (cur && cur._sync) doc._sync = cur._sync;
    if (cur && cur.cloud && !doc.cloud) doc.cloud = cur.cloud;
    if (!doc.del) delete doc.del;
    Store.put(c.kind, doc);
    Store.hardDelete('misc', cid);
    return true;
  }
  function discardConflict(cid) { const c = Store.st.misc.get(cid); if (!c || c._t !== 'conflict') return false; Store.hardDelete('misc', cid); return true; }

  function start() {
    if (started || typeof Store === 'undefined') return;
    started = true;
    loadOutbox().then(() => { changed(); if (signedIn()) { const uid = session().user.id; if (state().uid === uid) enqueueUnsynced(uid); auto(); } });
    window.addEventListener('online', () => { failures = 0; nextAt = 0; changed(); auto(); });
    window.addEventListener('offline', changed);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') auto(); });
    timer = setInterval(auto, 3 * 60 * 1000);
  }
  // 端末での保存をすべて記録する（同期未設定の間は何もしない）
  if (typeof Store !== 'undefined' && Store.onWrite) {
    Store.onWrite((kind, doc, deleted) => { try { onLocalWrite(kind, doc, deleted); } catch (e) { console.error('[Cloud]', e); } });
  }

  return {
    configure, clearConfig, signInSendCode, signInVerify, signOut, syncNow, status, start, onChange,
    fetchImage, conflicts, adoptConflict, discardConflict, deviceId, carry: L.carry,
    _outbox: outbox, _logic: L,
  };
})();

if (typeof module !== 'undefined') module.exports = { SyncLogic, CloudSync };
