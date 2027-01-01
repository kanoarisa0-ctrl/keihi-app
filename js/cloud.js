/* cloud.js — iPhone と Mac の同期（任意機能。Supabase を fetch だけで直接呼ぶ。外部ライブラリ・CDN 不要）

   基本方針（データを失わないこと最優先）:
   - この端末の IndexedDB が常に正本。同期が未設定・オフライン・失敗・ログイン切れでも、アプリの動作は一切変わらない
   - 端末で保存したものは、送信待ちリスト（IndexedDB 'syncQueue'。再読み込みしても消えない）に記録してから送る
   - サーバー側は行ごとに単調増加の番号（rev）を持ち、送信時に「前回受け取った rev」を添える。食い違ったら競合
   - 両方の端末で直されていたら、項目の組ごとに合わせる（js/merge.js、K-46）。片方だけが直した組は両方の直しを残し、
     同じ組が食い違ったら新しい方を仮に使って、もう一方の値をデータの conf に付けて送る（どちらの端末でも本人が選べる）。
     削除と編集がぶつかった場合は編集を残す（削除を取り消す）。前後の内容は、この端末の記録（_t:'synclog'）に残す
   - 削除は論理削除（del）のみ伝える。サーバーから行を消すことはしない
   - 領収書の画像・PDF は Storage（非公開バケット receipts、パス `${uid}/${領収書ID}`）へ1枚ずつ送る。
     別の端末では、画像が必要になった時点で取得し、この端末の IndexedDB に保存する
   同期先は2種類（設定の type）：
   - 'cf'（2026-12-14〜の推奨）… Cloudflare の中継サーバー（worker/src/sync.js）。本人確認は AI 読み取りと同じパスキー（Face ID / Touch ID）の
     セッション（js/ai.js の kh_ai_cfg.session）を共有する。手順は docs/cloudflare/SYNC_SETUP.md
   - 'supabase'（type 無し）… 本人の Supabase。docs/supabase/schema.sql と docs/supabase/SETUP.md。将来の選択肢として残してある
   どちらも、端末側の仕組み（送信待ち・rev・競合の控え・論理削除・画像の保管場所 cloud）は同じ */
'use strict';

/* ---- 判定ロジック（純粋関数。node の単体テストから直接呼べる） ---- */
const SyncLogic = (() => {
  const M = typeof Merge !== 'undefined' ? Merge : require('./merge.js');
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
  /* 画像が、今の利用者の保管場所にあるか。サーバーを作り直すと利用者IDが変わり、前の場所の画像はもう無い（2026-12-28） */
  const stored = (d, uid) => !!(d && d.cloud && d.cloud.path && String(d.cloud.path).startsWith(uid + '/'));
  /* 画像の保管場所は、どちらかが持っていれば引き継ぐ（画像の取り直し・送り直しを防ぐ）。両方にあれば、今の場所の方 */
  function keepCloud(winner, other, uid) {
    if (winner && other && other.cloud && other.cloud.path && (!winner.cloud || (stored(other, uid) && !stored(winner, uid)))) return Object.assign({}, winner, { cloud: other.cloud });
    return winner;
  }
  /* 設定（misc の 'settings'。カテゴリー・カード・学習内容などが1件に入っている）の食い違いは、丸ごと置き換えずに項目ごとに合わせる。
     丸ごと新しい方を採用すると、バックアップの記録だけがある新しい端末の設定が、カテゴリーや登録カードの入った設定を消してしまうため（2026-12-22）。
     - 片方にしか無い項目は必ず残す。{} の項目（学習・取り込み済みの明細の印など）と、ID の付いた一覧（カード・精算書の書式）は両方を合わせる
     - 両方にある項目は新しい方。ただし、この端末がまだ一度もサーバーの設定を受け取っていない（first）ときは、サーバーの方
     lost: 採用されなかった値があるか（あるときだけ競合の控えを残す） */
  const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isIdList = v => Array.isArray(v) && v.length > 0 && v.every(x => isMap(x) && x.id);
  function mergeSettings(local, remote, first) {
    const win = !first && (local.updated || '') > (remote.updated || '') ? local : remote, lose = win === local ? remote : local;
    const out = Object.assign({}, lose, win);
    let lost = false;
    for (const k of Object.keys(lose)) {
      if (['id', '_t', '_sync', 'schema', 'created', 'updated'].includes(k) || !(k in win) || stable(win[k]) === stable(lose[k])) continue;
      const a = win[k], b = lose[k];
      if (k === 'lastBackup') { out[k] = ((b && b.at) || '') > ((a && a.at) || '') ? b : a; continue; }
      if (isMap(a) && isMap(b)) { out[k] = Object.assign({}, b, a); if (k !== 'rates' && Object.keys(b).some(x => x in a && stable(a[x]) !== stable(b[x]))) lost = true; continue; }
      if (isIdList(a) && isIdList(b)) {
        const ids = new Map(a.map(x => [x.id, x]));
        out[k] = a.concat(b.filter(x => !ids.has(x.id)));
        if (b.some(x => ids.has(x.id) && stable(ids.get(x.id)) !== stable(x))) lost = true;
        continue;
      }
      if (Array.isArray(a) && !a.length && isIdList(b)) { out[k] = b; continue; }
      if (Array.isArray(b) && !b.length) continue;
      lost = true;
    }
    out.updated = (local.updated || '') > (remote.updated || '') ? local.updated : remote.updated;
    return { doc: out, lost, kept: win === local ? 'local' : 'remote' };
  }
  /* 内容が同じか（履歴・日時・画像の保管場所を除く） */
  function sameBody(a, b) { const f = d => { const o = strip(d); for (const k of ['cloud', 'hist', 'updated', 'created']) delete o[k]; return stable(o); }; return f(a) === f(b); }
  /* サーバーの行 row を、この端末のデータ local に反映するときの判定
     dirty: この端末に未送信の変更がある / device: この端末のID（同時刻のときの決定的な順位付け用）
     base: この端末が直す前の、同期済みの内容（分からなければ null。推測では合わせず、違う組をすべて本人が選ぶ）
     戻り値 action:
       'skip'  … 既に反映済み
       'take'  … サーバーの内容を採用（doc を保存）
       'keep'  … 合わせた内容（またはこの端末の内容）を残し、サーバーへ送り直す（doc の基準 rev は更新済み）
       'adopt' … 内容は同じ。基準 rev だけ更新して送信待ちから外す
     flagged: 本人が選ぶ組のid / rows: 両方の端末の内容と、合わせた結果（記録用）。無ければ null */
  function resolve({ local, row, dirty, uid, device, first, base, now }) {
    const remote = rowDoc(row), none = { flagged: [], rows: null };
    if (!local) return Object.assign({ action: 'take', doc: withSync(remote, row.rev, uid) }, none);
    const rev = baseRev(local, uid);
    if (rev != null && rev >= row.rev) return Object.assign({ action: 'skip' }, none);
    if (!dirty) return Object.assign({ action: 'take', doc: withSync(keepCloud(remote, local, uid), row.rev, uid) }, none);
    // 画像の保管場所だけこの端末が新しく知っているか（あれば、送り直して伝える）
    const tell = !!(local.cloud && local.cloud.path && !(remote.cloud && remote.cloud.path)) || (stored(local, uid) && !stored(remote, uid));
    if (same(local, remote)) {
      if (tell) return Object.assign({ action: 'keep', doc: withSync(local, row.rev, uid) }, none);
      return Object.assign({ action: 'adopt', doc: withSync(keepCloud(remote, local, uid), row.rev, uid) }, none);
    }
    const lu = local.updated || '', ru = remote.updated || '', at = now || new Date().toISOString();
    let newerLocal = lu !== ru ? lu > ru : String(device || '') > String(row.device_id || '');
    // 初めての端末は、サーバーの設定を優先する（ほとんど空の設定が新しい日時を持っていることがあるため）
    if (row.kind === 'misc' && row.id === 'settings' && !base && (first === undefined ? rev == null : first)) newerLocal = false;
    const mine = strip(local), m = M.merge3({ kind: row.kind, base: base ? strip(base) : null, local: mine, remote, newerLocal, now: at });
    const out = { flagged: m.flagged, rows: m.rows.length ? m.rows : null };
    if (sameBody(m.doc, remote) && !tell) return Object.assign({ action: 'take', doc: withSync(keepCloud(Object.assign({}, remote, m.doc.hist ? { hist: m.doc.hist } : {}), local, uid), row.rev, uid) }, out);
    // 合わせた内容は、どちらの端末の版よりも後の日時にする（受け取る側が古い内容と見なさないように）
    const last = lu > ru ? lu : ru, t = Date.parse(last);
    const updated = sameBody(m.doc, mine) && lu > ru ? lu : at > last || !Number.isFinite(t) ? at : new Date(t + 1).toISOString();
    return Object.assign({ action: 'keep', doc: withSync(keepCloud(keepCloud(Object.assign(m.doc, { updated }), local, uid), remote, uid), row.rev, uid) }, out);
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
  return { mergeSettings, stored, syncable, strip, same, sameBody, stable, baseRev, carry, rowDoc, withSync, resolve, pushItem, queueKey, backoff, secretKey, LOCAL_ONLY_PREFIX };
})();

const CloudSync = (() => {
  const L = SyncLogic;
  const K_CFG = 'kh_cloud_cfg', K_SES = 'kh_cloud_session', K_STATE = 'kh_cloud_state', K_DEV = 'kh_device_id', K_PURGED = 'kh_cloud_purged';
  const BUCKET = 'receipts', PAGE = 500, BATCH = 50;
  const MAX_FILE = 50 * 1024 * 1024; // バケットの1ファイルの上限（schema.sql の file_size_limit＝無料プランの上限）
  // Cloudflare：無料プランの CPU 時間（1回10ms）に収まるよう、1回の受信・送信の件数を小さくする。1ファイルの上限は worker/src/sync.js の MAX_FILE
  const PAGE_CF = 200, BATCH_CF = 25, MAX_FILE_CF = 25 * 1024 * 1024;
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

  function cfg() { const c = ls.get(K_CFG); return c && c.url && (c.type === 'cf' || c.anonKey) ? c : null; }
  const isCf = () => { const c = cfg(); return !!(c && c.type === 'cf'); };
  function session() { return ls.get(K_SES); }
  /* Cloudflare：AI 読み取りと共有する本人確認のセッション（30日有効） */
  function cfSession() {
    try { if (typeof AI === 'undefined' || !AI.loggedIn()) return null; const c = AI.cfg(); return c.session && c.session.token ? c.session : null; } catch (e) { return null; }
  }
  function state() { return ls.get(K_STATE) || {}; }
  function setState(p) { ls.set(K_STATE, Object.assign(state(), p)); }
  function deviceId() {
    let d = null; try { d = localStorage.getItem(K_DEV); } catch (e) { /* ignore */ }
    if (!d) { d = 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10); try { localStorage.setItem(K_DEV, d); } catch (e) { /* ignore */ } }
    return d;
  }
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  function signedIn() {
    if (isCf()) return !!cfSession();
    const s = session(); return !!(cfg() && s && s.refresh_token && s.user && s.user.id && !s.expired);
  }
  /* 一度でもログインした端末は、ログアウト中・ログイン切れでも変更を記録しておく（再ログイン後に送るため） */
  function tracking() { return !!(cfg() && (signedIn() || state().uid)); }

  /* URL の検査: https のみ（動作確認用に localhost の http は許可） */
  function normUrl(u) {
    const s = String(u || '').trim().replace(/\/+$/, '');
    let x; try { x = new URL(s); } catch (e) { return null; }
    if (x.protocol === 'https:' || (x.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(x.hostname))) return x.origin;
    return null;
  }
  function configure({ url, anonKey, type }) {
    if (type === 'cf') {
      const u = normUrl(url);
      if (!u) throw new Error('中継サーバーの URL の形式が正しくありません（https://….workers.dev の形式）');
      const prev = cfg();
      ls.set(K_CFG, { type: 'cf', url: u });
      if (!prev || prev.url !== u || prev.type !== 'cf') { ls.set(K_SES, null); setState({ cursor: 0, uid: null, lastError: null }); }
      // 本人確認は AI 読み取りと同じ中継サーバー・同じセッションを使う（AI 読み取りを有効にするわけではない）
      if (typeof AI !== 'undefined' && AI.cfg().proxyUrl !== u) AI.setCfg({ proxyUrl: u, session: null });
      changed();
      return;
    }
    const u = normUrl(url), k = String(anonKey || '').trim();
    if (!u) throw new Error('URL の形式が正しくありません（https://xxxx.supabase.co の形式）');
    if (!k) throw new Error('公開用キー（publishable key または anon key）を入力してください');
    if (L.secretKey(k)) throw new Error('これは秘密のキー（secret / service_role）です。アプリには入れないでください。Supabase の API Keys にある publishable key（sb_publishable_…）を入れてください');
    const prev = cfg();
    ls.set(K_CFG, { url: u, anonKey: k });
    if (prev && (prev.url !== u || prev.type === 'cf')) { ls.set(K_SES, null); setState({ cursor: 0, uid: null, lastError: null }); }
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
    quotaAll: '同期サーバーの保存容量が上限に達したため、同期を止めています。この端末のデータはそのまま使えます（設定画面の使用量を確認してください。対処は資料 docs/OPERATIONS.md の「期限と上限」）。',
    authCf: '本人確認の有効期限が切れました。設定の「iPhone と Mac の同期」で Face ID / Touch ID の本人確認をしてください（未送信のデータは保持されています）。',
    setupCf: '同期サーバーの準備が完了していません（中継サーバーの設定を確認してください）。',
    limitCf: '今日の同期の回数の上限に達しました（無料枠を超えないための上限）。明日、自動で再開します。',
    config: 'URL または公開用キーが正しくありません。',
    quota: '同期サーバーの保存容量が上限に達したため、一部の画像を送れませんでした。取引などの内容は同期しています。画像はこの端末に残っており、容量に空きができれば自動で送ります。',
    client: '同期に失敗しました。',
    imgLater: '一部の画像をサーバーに送れませんでした（サーバーの一時的なエラー）。取引などの内容は同期しています。画像はこの端末に残っており、次の同期で自動で送り直します。',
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

  /* ---- Cloudflare の同期サーバー（worker/src/sync.js）への呼び出し ---- */
  async function cfApi(path, opts, timeoutMs) {
    const c = cfg(); if (!c) throw new SyncError('config', MSG.config);
    const s = cfSession(); if (!s) throw new SyncError('auth', MSG.authCf);
    if (!online()) throw new SyncError('offline', MSG.offline);
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), timeoutMs || 20000) : null;
    let res;
    try { res = await fetch(c.url + path, Object.assign({}, opts, { signal: ac ? ac.signal : undefined, headers: Object.assign({ authorization: 'Bearer ' + s.token }, (opts && opts.headers) || {}) })); }
    catch (e) { throw new SyncError('network', MSG.network); }
    finally { if (t) clearTimeout(t); }
    if (res.ok) return res;
    let j = null; try { j = await res.json(); } catch (e) { /* 本文なし */ }
    const code = j && j.error, detail = (j && j.message) || '';
    if (res.status === 401) { try { if (typeof AI !== 'undefined') AI.setCfg({ session: null }); } catch (e) { /* ignore */ } throw new SyncError('auth', MSG.authCf, 401); }
    if (res.status === 413) { const e = new SyncError(code === 'quota_exceeded' ? 'quota' : 'client', code === 'quota_exceeded' ? MSG.quotaAll : (detail || MSG.client), 413); e.detail = detail; throw e; }
    if (code === 'sync_daily_limit') throw new SyncError('server', MSG.limitCf, 429);
    if (res.status === 429 || res.status >= 500 && !/not_configured/.test(code || '')) throw new SyncError('server', res.status === 429 ? '短時間に送信が集中しました。少し待ってから自動で再試行します。' : MSG.server, res.status);
    if (/not_configured/.test(code || '')) throw new SyncError('schema', MSG.setupCf, res.status);
    if (code === 'forbidden_origin') throw new SyncError('config', MSG.config, res.status);
    const e = new SyncError('client', MSG.client + (detail ? '（' + detail + '）' : ''), res.status); e.detail = detail; throw e;
  }
  let linkHint = null; // サーバーの目印：本人が PRIVATE STUDIO とつないでいるときだけ付く（それ以外は写しを作らない・送らない）
  /* 同期先ごとの違い（受信・送信・画像）をここに集める。端末側の判定・保存は共通 */
  const backend = {
    async pull(cursor) {
      if (isCf()) {
        const j = (await json(await cfApi('/v1/sync/pull?after=' + cursor + '&limit=' + PAGE_CF, { method: 'GET' }))) || {};
        linkHint = j.link || null;
        return j.rows;
      }
      return json(await api('/rest/v1/records?select=kind,id,data,deleted,rev,device_id,client_updated&rev=gt.' + cursor + '&order=rev.asc&limit=' + PAGE, { method: 'GET', headers: { accept: 'application/json' } }));
    },
    async push(batch) {
      if (isCf()) return ((await json(await cfApi('/v1/sync/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: batch }) }, 60000))) || {}).results;
      return json(await api('/rest/v1/rpc/sync_push', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ p_items: batch }) }, 60000));
    },
    upload(path, blob, type) {
      if (isCf()) return cfApi('/v1/sync/blob/' + path, { method: 'PUT', headers: { 'content-type': type }, body: blob }, 180000);
      return api('/storage/v1/object/' + BUCKET + '/' + path, { method: 'POST', headers: { 'content-type': type, 'x-upsert': 'true', 'cache-control': '3600' }, body: blob }, 180000);
    },
    download(path) {
      if (isCf()) return cfApi('/v1/sync/blob/' + path, { method: 'GET' }, 180000);
      return api('/storage/v1/object/authenticated/' + BUCKET + '/' + path, { method: 'GET' }, 180000);
    },
    pageSize: () => (isCf() ? PAGE_CF : PAGE),
    batchSize: () => (isCf() ? BATCH_CF : BATCH),
    maxFile: () => (isCf() ? MAX_FILE_CF : MAX_FILE),
  };
  /* 今の本人の利用者ID。Cloudflare はサーバーに問い合わせて覚えておく */
  async function currentUid() {
    if (!isCf()) return session().user.id;
    if (state().uid && state().cfUidOk) return state().uid;
    const j = (await json(await cfApi('/v1/sync/me', { method: 'GET' }))) || {};
    if (!j.uid) throw new SyncError('client', MSG.client);
    if (state().uid !== j.uid) setState({ uid: j.uid, cursor: 0 });
    setState({ cfUidOk: true, usage: j.usage || null });
    return j.uid;
  }
  const knownUid = () => (isCf() ? state().uid : (session() && session().user && session().user.id));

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
  /* Cloudflare：本人確認（AI.openLogin／openRegister）が済んだ後に呼ぶ。この端末のまだ送っていないデータを送信待ちにして同期を始める */
  async function signInCf() {
    if (!isCf() || !cfSession()) throw new Error('本人確認が完了していません');
    setState({ cfUidOk: false });
    const prevUid = state().uid;
    const uid = await currentUid();
    if (prevUid && prevUid !== uid) setState({ uid, cursor: 0 });
    setState({ lastError: null });
    enqueueUnsynced(uid);
    failures = 0; nextAt = 0;
    changed();
    syncNow().catch(() => {});
    return { uid };
  }
  async function signOut() {
    if (isCf()) { try { if (typeof AI !== 'undefined') AI.setCfg({ session: null }); } catch (e) { /* ignore */ } setState({ lastError: null, cfUidOk: false }); changed(); return; }
    const s = session();
    if (s && s.access_token && online()) { try { await rawFetch('/auth/v1/logout', { method: 'POST', headers: { authorization: 'Bearer ' + s.access_token } }, 5000); } catch (e) { /* ログアウトは端末側だけでも完了させる */ } }
    ls.set(K_SES, null);
    setState({ lastError: null });
    changed();
  }

  /* 同じ端末で複数のタブを開いているとき、送信待ちを共有する。ほかのタブの未送信の変更を知らないまま受信すると、
     「変更なし」と見なしてサーバーの内容で上書きしてしまうため（2026-12-22） */
  const tabs = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('keihi-app-outbox') : null;
  function tell(m) { if (tabs) try { tabs.postMessage(m); } catch (e) { /* ignore */ } }
  if (tabs) tabs.onmessage = ev => {
    const m = ev.data || {};
    if (m.add && m.add.id) { const c = outbox.get(m.add.id); if (!c || c.seq <= m.add.seq) outbox.set(m.add.id, m.add); if (m.add.seq > seqN) seqN = m.add.seq; }
    else if (m.done) { const c = outbox.get(m.done); if (c && c.seq <= m.seq) outbox.delete(m.done); }
    changed();
  };
  /* 同時に同期するのは1つのタブだけ（受信位置をタブの間で共有しているため）。対応していないブラウザではそのまま実行する */
  async function oneTab(f) {
    if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request || typeof AbortController === 'undefined') return f();
    // 裏で止められたタブが順番を持ったままでも、同期が止まり続けないように20秒で待つのをやめる
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 20000);
    let ran = false;
    try { return await navigator.locks.request('keihi-app-sync', { signal: ac.signal }, () => { ran = true; clearTimeout(t); return f(); }); }
    catch (e) { if (!ran) return f(); throw e; } // 順番を取れない理由が何でも、同期そのものは行う
    finally { clearTimeout(t); }
  }

  /* ---- 送信待ちリスト（IndexedDB 'syncQueue'。キー = 種類:ID） ---- */
  function enqueue(kind, rid, purge, base, withDoc) {
    const key = L.queueKey(kind, rid);
    const e = { id: key, kind, rid, seq: ++seqN, purge: !!purge };
    if (base) e.base = base;   // { r: rev, d: 直す前の同期済みの内容 }。両方の端末で直されたときに比べる（K-46）
    saveEntry(e, withDoc);
    scheduleSoon();
    return e;
  }
  /* withDoc: 端末への保存は、本体と一緒に Store.write が行う（onLocalWrite） */
  function saveEntry(e, withDoc) {
    outbox.set(e.id, e);
    tell({ add: e });
    if (withDoc) return;
    if (typeof DB !== 'undefined') DB.put('syncQueue', e).catch(err => console.warn('[Cloud] 送信待ちの記録に失敗（メモリ上には残っています）', err));
  }
  /* 送信待ちの間に、サーバーの新しい版を受け取った・送り終えた → 比べる元の内容を、その版に置き換える */
  function rebase(key, r, d) { const e = outbox.get(key); if (e && !e.purge) saveEntry(Object.assign({}, e, { base: { r, d: L.strip(d) } })); }
  /* 少し前の同期済みの内容（この画面を開いている間だけ）。編集画面を開いている間に別の端末の直しが届いた場合、
     保存される内容は届く前の版を元にしているので、その版と比べる */
  const recent = new Map();
  function remember(key, b) {
    if (!b || b.r == null || !b.d) return;
    const l = (recent.get(key) || []).filter(x => x.r !== b.r); l.push(b); recent.delete(key); recent.set(key, l.slice(-4));
    if (recent.size > 300) recent.delete(recent.keys().next().value);
  }
  /* 今回の保存が元にしている、同期済みの内容。分からなければ null（推測しない） */
  function baseFor(kind, doc, prev) {
    const uid = doc._sync && doc._sync.u, want = L.baseRev(doc, uid); if (want == null) return null;
    const key = L.queueKey(kind, doc.id), e = outbox.get(key);
    if (e && e.base && e.base.r === want) return e.base;
    if (!e && prev && L.baseRev(prev, uid) === want) return { r: want, d: L.strip(prev) };
    return (recent.get(key) || []).find(x => x.r === want) || null;
  }
  function dequeue(entry) {
    const cur = outbox.get(entry.id);
    if (!cur || cur.seq !== entry.seq) return; // 送信中に再編集された → 残す
    outbox.delete(entry.id);
    tell({ done: entry.id, seq: entry.seq });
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
  function onLocalWrite(kind, doc, deleted, prev) {
    // 同期の設定を消している間でも、以前に同期したデータの変更は送信待ちに記録する（通信はしない）。
    // 記録しないと、もう一度設定したときに「変更なし」と見なされ、サーバーの内容で上書きされる（2026-12-22）
    if (!doc || !doc.id || !(tracking() || doc._sync)) return;
    if (deleted) {
      if (String(doc.id).startsWith(L.LOCAL_ONLY_PREFIX)) return;
      // ごみ箱から完全に削除: サーバー側は論理削除のまま残し、この端末に戻ってこないよう記録する
      purged().add(L.queueKey(kind, doc.id)); ls.set(K_PURGED, [...purged()].slice(-3000));
      rememberPurgeBase(kind, doc);
      enqueue(kind, doc.id, true);
      return;
    }
    if (!L.syncable(kind, doc)) return;
    return ['syncQueue', enqueue(kind, doc.id, false, baseFor(kind, doc, prev), true)];
  }
  /* 初回ログイン時など: このアカウントでまだ送っていないデータをすべて送信待ちにする（端末のデータは消さない） */
  function enqueueUnsynced(uid) {
    if (typeof Store === 'undefined') return;
    for (const kind of ['tx', 'rc', 'misc']) for (const d of Store.st[kind].values()) {
      if (!L.syncable(kind, d)) continue;
      if (L.baseRev(d, uid) == null && !outbox.has(L.queueKey(kind, d.id))) enqueue(kind, d.id, false);
    }
  }
  /* サーバーを作り直した後など、画像の保管場所が前の利用者IDのままの領収書：この端末に画像があれば送り直す（画像を持たない端末が先につないだ場合も。2026-12-28）。
     画像の無い端末が先に領収書のデータだけを送っていて、保管場所の印がまだ無いものも（画像を含まないバックアップの復元など。2026-12-30） */
  async function enqueueMoved(uid) {
    const moved = [...Store.st.rc.values()].filter(d => !d.del && (d.cloud ? d.cloud.path && !L.stored(d, uid) : d._sync) && !outbox.has(L.queueKey('rc', d.id)));
    if (!moved.length) return;
    const keys = new Set((await DB.getAllKeys('images')).map(String));
    // 縮小画像しか無い・読み出せない画像は送れない。鍵があるだけで入れると、同期のたびに同じ領収書を送り続ける
    for (const d of moved) if (keys.has(String(d.id))) { const r = await localImage(d.id); if (r && r.blob && !outbox.has(L.queueKey('rc', d.id))) enqueue('rc', d.id, false); }
  }
  /* 次の同期で、サーバーの全件を最初から受け取り直す（同じ版のものは飛ばすので、内容は変わらない） */
  function rewind() { if (+state().cursor > 0) setState({ cursor: 0 }); }
  let purgedSet = null;
  const purged = () => purgedSet || (purgedSet = new Set(ls.get(K_PURGED) || []));
  function isPurged(kind, id) { return purged().has(L.queueKey(kind, id)); }
  function unPurge(kind, id) { const k = L.queueKey(kind, id); if (purged().delete(k)) ls.set(K_PURGED, [...purged()]); }

  /* ---- 受信した内容の反映 ---- */
  /* 合わせる前後・選ぶ前後の内容の記録（この端末だけ。バックアップには入る）。how: 'auto' 自動で合わせた / 'ask' 本人の選択待ちにした / 'pick' 本人が選んだ / 'back' 記録から戻した */
  const LOG_MAX = 1000;
  function saveLog(kind, id, how, rows, title) {
    const at = new Date().toISOString(), lid = L.LOCAL_ONLY_PREFIX + 'log_' + kind + '_' + id + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const w = Store.applyRemote('misc', { id: lid, _t: 'synclog', kind, rid: id, how, title: title || '', rows, at, created: at, updated: at });
    const l = logs(); for (const x of l.slice(LOG_MAX)) Store.hardDelete('misc', x.id);
    return w;
  }
  const logs = () => [...Store.st.misc.values()].filter(d => d._t === 'synclog' && String(d.id).startsWith(L.LOCAL_ONLY_PREFIX)).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  /* 合わせたことで、この端末から見て変わった申告に関わる項目を、修正履歴にも残す（すでに同じ値への変更が残っていれば足さない） */
  function histOfMerge(local, doc) {
    const c = Fin.histDiff(local, doc); if (!c) return doc;
    const hist = Array.isArray(doc.hist) ? doc.hist : [];
    for (const k of Object.keys(c)) { const last = [...hist].reverse().find(e => e.c && e.c[k]); if (last && String(last.c[k][1]) === String(c[k][1])) delete c[k]; }
    return Object.keys(c).length ? Object.assign({}, doc, { hist: hist.concat([{ at: new Date().toISOString(), c }]).slice(-20) }) : doc;
  }
  /* バックアップの方が新しいデータ d で、この端末のデータ cur を置き換えるときの内容（2026-12-30）。
     バックアップがこの端末の内容を元にしていると分かるとき・同期を使ったことがないときは、そのまま置き換える（いままでどおり）。
     分からないときは、同期で両方の端末の直しがぶつかったときと同じく、違う組を conf に残して本人が選べるようにする */
  function restoreMerge(kind, cur, d) {
    if (!cur || !d || d.id === 'settings' || !(cur._sync || d._sync || tracking()) || !L.syncable(kind, d) || L.sameBody(cur, d)) return d;
    const uid = state().uid, rc = L.baseRev(cur, uid), rd = L.baseRev(d, uid), e = outbox.get(L.queueKey(kind, d.id));
    if (!e && rc != null && rd != null && rd >= rc) return d;
    const now = new Date().toISOString(), base = e && e.base && e.base.r === rd ? e.base.d : null;
    const m = Merge.merge3({ kind, base, local: L.strip(cur), remote: L.strip(d), newerLocal: false, now });
    const o = Object.assign(m.doc, { updated: now }, cur._sync ? { _sync: cur._sync } : {}); if (cur.cloud) o.cloud = cur.cloud;
    return o;
  }
  /* 1行を反映（同期的に判定・反映し、保存完了の Promise を返す） */
  function applyRow(row, uid, fromPush) {
    if (!row || !['tx', 'rc', 'misc'].includes(row.kind) || !row.id || !Number.isFinite(+row.rev)) return null;
    const kind = row.kind, id = String(row.id);
    if (id.startsWith(L.LOCAL_ONLY_PREFIX)) return null;
    if (!row.deleted && !(row.data && Object.keys(row.data).length)) { // サーバーの行の中身を読めない。端末のデータを空にせず、直しの送信中なら端末の内容で上書きして直す
      const d = Store.st[kind].get(id);
      return fromPush && d ? Store.applyRemote(kind, L.withSync(d, +row.rev, uid)) : null;
    }
    const local = Store.st[kind].get(id);
    const key = L.queueKey(kind, id), entry = outbox.get(key);
    if (!local && entry && entry.purge) return null; // この端末で完全削除したもの
    if (!local && isPurged(kind, id)) { if (row.deleted) return null; unPurge(kind, id); }
    const rev = local ? L.baseRev(local, uid) : null, b = entry && entry.base && rev != null && entry.base.r === rev ? entry.base : null;
    // 送信時の食い違い（fromPush）はサーバーの方が必ず新しいので、手元の基準 rev では判定しない
    const r = L.resolve({ local: fromPush && local ? L.strip(local) : local, row: Object.assign({}, row, { rev: +row.rev }), dirty: !!entry, uid, device: deviceId(), first: !local || rev == null, base: b && b.d });
    if (r.action === 'skip') return null;
    if (local && rev != null) remember(key, b || (!entry ? { r: rev, d: L.strip(local) } : null));
    if (kind === 'tx' && r.rows && typeof Fin !== 'undefined') r.doc = histOfMerge(local, r.doc);
    const ps = [];
    if (r.rows) ps.push(saveLog(kind, id, r.flagged.length ? 'ask' : 'auto', r.rows, titleOf(kind, r.doc)));
    ps.push(Store.applyRemote(kind, r.doc));
    if ((r.action === 'take' || r.action === 'adopt') && entry) dequeue(entry);
    if (r.action === 'keep') rebase(key, +row.rev, L.rowDoc(row));
    return Promise.all(ps);
  }
  async function pull(uid) {
    for (let guard = 0; guard < 1000; guard++) {
      const cursor = +(state().cursor || 0);
      const rows = (await backend.pull(cursor)) || [];
      if (!Array.isArray(rows)) throw new SyncError('client', MSG.client);
      const ps = []; let max = cursor;
      for (const row of rows) { const p = applyRow(row, uid); if (p) ps.push(p); if (+row.rev > max) max = +row.rev; }
      await Promise.all(ps); // この端末への保存が終わってから受信位置を進める
      if (state().uid !== uid) return; // 途中でアカウントが変わった
      if (+(state().cursor || 0) !== cursor) continue; // 途中で受信位置を戻した（rewind）→ 先へ進めず、戻した所から
      setState({ cursor: max });
      if (rows.length < backend.pageSize()) return;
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
        await backend.upload(path, rec.blob, rec.blob.type || rec.mime || 'application/octet-stream');
        return { path, size: rec.blob.size, at: new Date().toISOString() };
      } catch (e) {
        lastErr = e;
        if (e.status === 413 || (e.detail && /too large|exceeded|quota/i.test(e.detail))) {
          // 1ファイルの上限を超える画像だけは送らない印を付ける。それ以外（容量の上限など）は印を付けず、後で送り直す
          if (rec.blob.size > backend.maxFile()) return { path: null, skipped: 'too_large', size: rec.blob.size, at: new Date().toISOString() };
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
    const uid = knownUid();
    if (!uid || !String(rc.cloud.path).startsWith(uid + '/')) return Promise.resolve(null);
    if (imgP.has(rc.id)) return imgP.get(rc.id);
    const p = (async () => {
      const have = await localImage(rc.id);
      if (have && have.blob) return have.blob; // 端末の画像を上書きしない
      let lastErr;
      for (let i = 0; i < 3; i++) {
        try {
          const res = await backend.download(rc.cloud.path);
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

  /* この端末にまだ無い画像（領収書のデータの一覧）。サーバーにあるもの（cloud.path）に加え、撮影した端末からまだ送られていない・
     大きすぎて送れないもの（領収書のデータだけ同期で届いた）も含める。含めないと、画像の無いバックアップを「完了」にしてしまう */
  async function missingImages() {
    const keys = new Set((await DB.getAllKeys('images')).map(String));
    return [...Store.st.rc.values()].filter(rc => (rc.cloud || rc._sync) && !isThumb(rc.id) && !keys.has(String(rc.id)));
  }

  /* ---- 送信 ---- */
  async function push(uid) {
    const dev = deviceId();
    let imgBlocked = false; // 容量の上限で画像を送れなかった → この回は画像を送らず、内容だけ送る
    let imgLater = 0; // サーバーのエラーで送れなかった画像の数。その画像だけ後回しにして、ほかの画像と内容の同期を止めない（大きな PDF 1つで全体が止まらないように。2026-12-16）
    for (let round = 0; round < 20; round++) {
      const entries = [...outbox.values()].sort((a, b) => a.seq - b.seq);
      if (!entries.length) break;
      const batch = [], sent = [];
      for (const e of entries) {
        if (batch.length >= backend.batchSize()) break;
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
        if (e.kind === 'rc' && !d.del && (!d.cloud || (d.cloud.path && !L.stored(d, uid))) && !imgBlocked && imgLater < 2) {
          let cloud = null;
          try { cloud = await uploadImage(d, uid); } // 通信などの失敗は例外 → この回の同期は中断（送信待ちはそのまま）
          catch (err) {
            if (err.code === 'quota') { imgBlocked = true; setState({ imgRetry: true }); }
            else if (err.code === 'server' && err.status !== 429) { imgLater++; setState({ imgRetry: true }); } // 2つ続けば障害とみなし、この回は画像を送らない
            else throw err;
          }
          if (cloud) {
            const cur = Store.st.rc.get(d.id);
            if (cur) { d = Object.assign({}, cur, { cloud }); await Store.applyRemote('rc', d); }
          }
        }
        batch.push(L.pushItem(e.kind, d, uid, dev));
        sent.push(e);
      }
      if (!batch.length) continue;
      const out = (await backend.push(batch)) || [];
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
          rebase(e.id, +r.rev, batch[i].data); // 送信中にもう一度直していた → 送った内容が、次に比べる元になる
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
    if (imgLater) throw new SyncError('server', MSG.imgLater);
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

  /* PRIVATE STUDIO に渡す写しを置く（js/links.js・worker/src/link.js）。すべて受信し、未送信が無いときだけ。失敗しても同期・この端末のデータには影響しない */
  async function placeCopy(uid) {
    const on = isCf() && linkHint ? linkHint : null;
    if (typeof Links === 'undefined') return;
    if (isCf()) Links.setStudio(!!on);
    if (!on) return;
    try {
      for (let i = 0; i < 2; i++) {
        await pull(uid); // 自分が送った分の rev まで進める（サーバーは、最新まで受け取った端末の写しだけを受け付ける）
        if (outbox.size || !linkHint || !Links.copyDue(linkHint, +state().cursor)) return;
        try { await cfApi('/v1/link/studio/copy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Links.copy(+state().cursor)) }, 60000); return; }
        catch (e) { if (e.status !== 409) throw e; }
      }
    } catch (e) { console.warn('[Cloud] PRIVATE STUDIO に渡す写しを置けませんでした（次の同期でやり直します）', e && e.message); }
  }

  /* ---- 同期の実行 ---- */
  function syncNow() {
    // 実行中に頼まれた場合は、今の回が終わってからもう一度実行する（今の回が失敗していても、頼んだ時点以降の内容で必ずやり直す）
    if (running) return running.then(() => syncNow());
    if (!cfg() || !signedIn()) return Promise.resolve(status());
    running = oneTab(async () => {
      busy = true; changed();
      try {
        const uid = await currentUid();
        if (state().uid !== uid) setState({ uid, cursor: 0 });
        requeueImages();
        // 受信位置（localStorage）だけが残り、端末のデータベースが消えていた・作り直された → 最初から受け取り直す。
        // そのままだと、前に受け取った分が二度と届かず、「同期済み」のまま空の画面になる（2026-12-30）
        if (+state().cursor > 0 && !['tx', 'rc', 'misc'].some(k => [...Store.st[k].values()].some(d => L.baseRev(d, uid) != null))) setState({ cursor: 0 });
        await pull(uid);
        await enqueueMoved(uid);
        try { await push(uid); } catch (e) { if (!outbox.size) await placeCopy(uid); throw e; } // 画像だけ送れなかったときも、費用は渡す
        await placeCopy(uid);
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
    });
    return running;
  }
  function auto() { if (running || !signedIn() || !online() || Date.now() < nextAt) return; syncNow().catch(() => {}); }
  function scheduleSoon() { changed(); if (!started || !signedIn()) return; clearTimeout(writeT); writeT = setTimeout(auto, 4000); }

  function status() {
    const c = cfg(), s = session(), stt = state();
    return {
      configured: !!c, backend: c ? (c.type === 'cf' ? 'cf' : 'supabase') : null, url: c ? c.url : '', signedIn: signedIn(), usage: stt.usage || null, everSignedIn: !!stt.uid,
      needLogin: !!(c && stt.uid && !signedIn()), email: (s && s.user && s.user.email) || stt.email || '', pendingEmail: stt.pendingEmail || '',
      pending: c ? outbox.size : 0, lastSyncAt: stt.lastSyncAt || null, lastError: stt.lastError || null, lastErrorCode: stt.lastErrorCode || null,
      conflicts: typeof Store !== 'undefined' ? conflicts().length : 0, busy, online: online(),
    };
  }
  const titleOf = (kind, d) => (typeof Conflicts !== 'undefined' && d ? Conflicts.title(kind, d) : '');
  /* 本人の選択を待っているもの [{ id, src, kind, rid, at, groups:[{id,label,keys,alts}] }]
     src 'conf': データに付いて両方の端末に届いているもの / 'copy': v2.17.0 までの版がこの端末だけに残した控え（いまの内容と違うものだけ） */
  function conflicts() {
    const out = [];
    for (const kind of ['tx', 'rc', 'misc']) for (const d of Store.st[kind].values()) {
      if (d.conf && !d.del) { const groups = Merge.open(kind, d); if (groups.length) out.push({ id: 'conf_' + kind + '_' + d.id, src: 'conf', kind, rid: d.id, at: d.conf.at, groups }); }
      else if (kind === 'misc' && d._t === 'conflict' && String(d.id).startsWith(L.LOCAL_ONLY_PREFIX)) {
        const other = d.kept === 'local' ? d.remote : d.local, cur = Store.st[d.kind] && Store.st[d.kind].get(d.rid); if (!other || !cur) continue;
        const groups = Merge.diff(d.kind, cur, other).filter(g => !g.minor).map(g => ({ id: g.id, label: g.label, keys: g.keys, alts: [{ v: Merge.pick(g, other), at: d.at }] }));
        if (groups.length) out.push({ id: d.id, src: 'copy', kind: d.kind, rid: d.rid, at: d.at, groups });
      }
    }
    return out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  }
  /* 本人が選んだ内容で保存する。picks: { 組のid: 'cur' | 番号 }。通常の編集として保存→送信される。
     前後の内容を記録し、端末への保存が終わってから控えを消す（途中で閉じても、どちらの内容も失わない） */
  async function resolveConflict(cid, picks) {
    const c = conflicts().find(x => x.id === cid); if (!c) return false;
    const cur = Store.st[c.kind].get(c.rid), groups = c.groups.filter(g => picks[g.id] != null); if (!groups.length) return false;
    let next = cur;
    if (c.src === 'conf') next = Merge.choose(c.kind, cur, picks);
    else for (const g of groups) if (picks[g.id] !== 'cur') next = Merge.setGroup(c.kind, next, g, g.alts[picks[g.id]].v);
    const rows = groups.map(g => ({ g: g.id, label: g.label, before: Merge.pick(g, cur), alts: g.alts.map(a => a.v), result: Merge.pick(g, next) }));
    await saveLog(c.kind, c.rid, 'pick', rows, titleOf(c.kind, cur));
    if (next !== cur) { Store.put(c.kind, next); await Store.written(c.rid); }
    if (c.kind === 'rc' && picks.link != null) await relink(c.rid, groups.find(g => g.id === 'link').alts.concat({ v: cur }));
    if (c.src === 'copy') Store.hardDelete('misc', cid);
    return true;
  }
  /* 領収書の結び付け先を選んだら、選ばなかった取引から領収書を外し、選んだ取引には付ける（取引と領収書の食い違いを残さない） */
  async function relink(rcId, all) {
    const ids = v => [v.txId, ...(v.txIds || [])].filter(Boolean), keep = new Set(ids(Store.st.rc.get(rcId)));
    for (const id of new Set(all.flatMap(a => ids(a.v)).concat([...keep]))) {
      const t = Store.st.tx.get(id); if (!t) continue;
      const has = (t.receiptIds || []).includes(rcId);
      if (has === keep.has(id)) continue;
      Store.put('tx', Object.assign({}, t, { receiptIds: has ? t.receiptIds.filter(x => x !== rcId) : (t.receiptIds || []).concat(rcId) })); await Store.written(id);
    }
  }
  /* 記録の内容に戻す。parts: [{ g: 組, v: 値 }]。戻す前の内容も記録する */
  async function restoreFrom(kind, rid, parts) {
    const cur = Store.st[kind].get(rid); if (!cur || !parts.length) return false;
    let next = cur; for (const p of parts) next = Merge.setGroup(kind, next, p.g, p.v);
    await saveLog(kind, rid, 'back', parts.map(p => ({ g: p.g.id, label: p.g.label, before: Merge.pick(p.g, cur), result: Merge.pick(p.g, next) })), titleOf(kind, cur));
    Store.put(kind, next); await Store.written(rid);
    return true;
  }

  function start() {
    if (started || typeof Store === 'undefined') return;
    started = true;
    loadOutbox().then(() => { changed(); if (signedIn()) { const uid = knownUid(); if (uid && state().uid === uid) enqueueUnsynced(uid); auto(); } });
    window.addEventListener('online', () => { failures = 0; nextAt = 0; changed(); auto(); });
    window.addEventListener('offline', changed);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') auto(); });
    timer = setInterval(auto, 3 * 60 * 1000);
  }
  // 端末での保存をすべて記録する（同期未設定の間は何もしない）
  if (typeof Store !== 'undefined' && Store.onWrite) {
    Store.onWrite((kind, doc, deleted, prev) => { try { return onLocalWrite(kind, doc, deleted, prev); } catch (e) { console.error('[Cloud]', e); } });
  }

  return {
    configure, clearConfig, signInSendCode, signInVerify, signInCf, signOut, syncNow, status, start, onChange,
    fetchImage, missingImages, conflicts, resolveConflict, restoreFrom, restoreMerge, rewind, logs, deviceId, carry: L.carry,
    _outbox: outbox, _logic: L,
  };
})();

if (typeof module !== 'undefined') module.exports = { SyncLogic, CloudSync };
