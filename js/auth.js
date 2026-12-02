/* auth.js — 認証・ユーザー管理（Supabase + オプションオフライン）

   動作モード:
   1. オフライン: localStorage に仮ユーザーID を保存、ローカルのみ
   2. 認証接続済み: Supabase と同期、複数デバイス対応
   3. ハイブリッド: オフライン時はローカル保存、オンライン時に同期
*/
'use strict';
const Auth = (() => {
  const st = {
    initialized: false,
    authenticated: false,
    supabaseConnected: false,
    userId: null,                // ローカルID （オフライン時も保持）
    email: null,
    offline: false,
    lastSyncTime: null,
  };

  /* ---- Supabase SDK を必要な時だけ動的に読み込む（未設定・オフライン時は一切ネットワークに触れない） ---- */
  let sdkPromise = null;
  function loadSupabaseSdk() {
    if (window.supabase) return Promise.resolve(window.supabase);
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.47.0/dist/umd/supabase.js';
      const timer = setTimeout(() => reject(new Error('Supabase SDKの読み込みがタイムアウトしました（オフラインの可能性）')), 8000);
      s.onload = () => { clearTimeout(timer); window.supabase ? resolve(window.supabase) : reject(new Error('Supabase SDKの読み込みに失敗しました')); };
      s.onerror = () => { clearTimeout(timer); reject(new Error('Supabase SDKの読み込みに失敗しました（オフラインの可能性）')); };
      document.head.appendChild(s);
    }).catch(e => { sdkPromise = null; throw e; });
    return sdkPromise;
  }

  /* ---- Supabase 初期化。設定（URL・匿名キー）が無ければ即座に戻り、ネットワークへは一切アクセスしない ---- */
  async function initSupabase() {
    const url = window.VITE_SUPABASE_URL || localStorage.getItem('sb_url');
    const key = window.VITE_SUPABASE_ANON_KEY || localStorage.getItem('sb_key');

    if (!url || !key) {
      console.log('[Auth] Supabase 認証情報なし → ローカルのみで動作（オフラインファースト）');
      st.supabaseConnected = false;
      return;
    }

    try {
      const supa = await loadSupabaseSdk();
      const { createClient } = supa;
      window.supabaseClient = createClient(url, key);

      // 認証状態を監視
      const { data: { subscription } } = window.supabaseClient.auth.onAuthStateChange(
        (event, session) => {
          if (session) {
            st.authenticated = true;
            st.userId = session.user.id;
            st.email = session.user.email;
            console.log('[Auth] Supabase 認証成功', st.email);
          } else {
            console.log('[Auth] Supabase 認証状態変更', event);
          }
        }
      );

      st.supabaseConnected = true;
      console.log('[Auth] Supabase クライアント初期化完了');
      return window.supabaseClient;
    } catch (e) {
      console.error('[Auth] Supabase 初期化エラー', e);
      st.supabaseConnected = false;
      return null;
    }
  }

  /* ---- ローカルID 管理（Supabase 未接続時用） ---- */
  function getLocalUserId() {
    let id = localStorage.getItem('kh_user_id');
    if (!id) {
      // UUID 風の仮ID を生成（本番では Supabase 認証後に正式ID に置き換える）
      id = 'local_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
      localStorage.setItem('kh_user_id', id);
    }
    return id;
  }

  /* ---- 匿名認証（Supabase でメール未設定ユーザー）---- */
  async function signInAnonymously() {
    if (!st.supabaseConnected) {
      console.log('[Auth] Supabase 未接続 → ローカルID を使用');
      st.userId = getLocalUserId();
      st.authenticated = true;
      return { user: { id: st.userId } };
    }

    try {
      const { data, error } = await window.supabaseClient.auth.signInAnonymously();
      if (error) throw error;
      st.userId = data.user.id;
      st.authenticated = true;
      console.log('[Auth] 匿名認証成功', st.userId);
      return data;
    } catch (e) {
      console.error('[Auth] 匿名認証失敗', e);
      // Fallback: ローカルID
      st.userId = getLocalUserId();
      st.offline = true;
      return { user: { id: st.userId } };
    }
  }

  /* ---- メール認証（複数デバイス同期用） ---- */
  async function signInWithEmail(email, password, isSignUp = false) {
    if (!st.supabaseConnected) {
      throw new Error('Supabase 認証情報が設定されていません。.env.local を確認してください。');
    }

    try {
      const { data, error } = isSignUp
        ? await window.supabaseClient.auth.signUp({ email, password })
        : await window.supabaseClient.auth.signInWithPassword({ email, password });

      if (error) throw error;

      st.userId = data.user.id;
      st.email = email;
      st.authenticated = true;

      // ローカルにも保存（同期用）
      localStorage.setItem('kh_user_id', st.userId);
      localStorage.setItem('kh_user_email', email);

      console.log('[Auth]', isSignUp ? '登録' : 'ログイン', '成功', email);
      return data;
    } catch (e) {
      console.error('[Auth] 認証エラー', e);
      throw e;
    }
  }

  /* ---- ログアウト ---- */
  async function signOut() {
    if (st.supabaseConnected && st.authenticated && st.email) {
      try {
        await window.supabaseClient.auth.signOut();
      } catch (e) {
        console.error('[Auth] ログアウトエラー', e);
      }
    }
    st.authenticated = false;
    st.email = null;
    localStorage.removeItem('kh_user_email');
    console.log('[Auth] ログアウト');
  }

  /* ---- 初期化 ---- */
  async function init() {
    try {
      // Supabase 初期化
      await initSupabase();

      // 認証状態を復元または匿名認証
      if (st.supabaseConnected && window.supabaseClient) {
        const { data: { session } } = await window.supabaseClient.auth.getSession();
        if (session) {
          st.userId = session.user.id;
          st.email = session.user.email;
          st.authenticated = true;
          console.log('[Auth] セッション復元', st.email);
        } else {
          await signInAnonymously();
        }
      } else {
        // Supabase 未接続 → ローカルID のみ
        st.userId = getLocalUserId();
        st.authenticated = true;
        st.offline = true;
      }

      st.initialized = true;
      return { userId: st.userId, email: st.email };
    } catch (e) {
      console.error('[Auth] 初期化エラー', e);
      st.userId = getLocalUserId();
      st.authenticated = true;
      st.initialized = true;
      return { userId: st.userId, error: e };
    }
  }

  /* ---- 環境変数設定 ---- */
  function setConfig(url, key) {
    localStorage.setItem('sb_url', url);
    localStorage.setItem('sb_key', key);
    console.log('[Auth] Supabase 設定保存');
  }
  function clearConfig() {
    localStorage.removeItem('sb_url'); localStorage.removeItem('sb_key');
  }
  /* Supabase 設定済み・オンラインの場合のみ接続を試み、クライアントを返す。未設定・失敗時は null（ローカル動作に影響しない） */
  async function connectSupabaseIfConfigured() {
    if (st.supabaseConnected && window.supabaseClient) return window.supabaseClient;
    const url = window.VITE_SUPABASE_URL || localStorage.getItem('sb_url');
    const key = window.VITE_SUPABASE_ANON_KEY || localStorage.getItem('sb_key');
    if (!url || !key) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    try { await initSupabase(); return st.supabaseConnected ? window.supabaseClient : null; }
    catch (e) { return null; }
  }

  return {
    init,
    signInAnonymously,
    signInWithEmail,
    signOut,
    setConfig,
    clearConfig,
    connectSupabaseIfConfigured,
    getState: () => ({ ...st }),
    getUserId: () => st.userId,
    getEmail: () => st.email,
    isAuthenticated: () => st.authenticated,
    isSupabaseConnected: () => st.supabaseConnected,
    isOffline: () => st.offline,
  };
})();

if (typeof module !== 'undefined') module.exports = Auth;
