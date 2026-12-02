/* ai.js — AIによる領収書の読み取り（アプリ側）
   読み取り方法（設定で切り替え）:
     device  … 端末内OCRのみ（従来どおり。オフラインでも動作）
     chatgpt … ChatGPT Plus（半自動）: 番号付き画像をまとめて ChatGPT へ共有 → 回答を貼り付けて一括取り込み
     api     … Claude API（自動）: 中継サーバー（worker/）経由。APIキーはブラウザに置かない
   どの方法でも、撮影した画像は先に端末内へ保存され（Receipts.addFiles）、読み取りに失敗しても失われない。
   読み取り結果は既存の OCR 結果と同じ形（rc.ocr.fields）で保存するため、入力フォーム・安全ルールはそのまま使われる。
   AIの種類を変えるときは、結果を js/ai-prompt.js の形式で返すようにすれば、この画面側は変更不要。 */
'use strict';
const AI = (() => {
  const CFG_KEY = 'kh_ai_cfg', BATCH_KEY = 'kh_ai_batches';
  const CHATGPT_MAX = 10, API_CHUNK = 1; // 1回1枚（中継サーバーの無料枠のCPU時間制限内に収めるため）
  const METHOD_LABEL = { cash: '現金', card: 'クレジットカード', emoney: '電子決済' };
  const MODES = [['device', '端末内OCRのみ'], ['chatgpt', 'ChatGPT Plus（半自動）'], ['api', 'Claude API（自動）']];

  /* ---- 設定（この端末の localStorage。APIキーは保存しない。中継サーバー用のアクセストークンのみ） ---- */
  function cfg() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch (e) { /* 既定値 */ }
    return Object.assign({ mode: 'device', proxyUrl: '', session: null, consentApi: null, consentChatgpt: null, autoOnCapture: true }, c);
  }
  function setCfg(patch) { const c = Object.assign(cfg(), patch); localStorage.setItem(CFG_KEY, JSON.stringify(c)); return c; }
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  function apiConfigured(c) { c = c || cfg(); return c.mode === 'api' && !!c.proxyUrl && !!c.consentApi; }
  /* 本人確認済み（ログイン中）か。ログインは AI 読み取りを使うときだけ必要で、アプリの通常利用には不要 */
  function loggedIn(c) { c = c || cfg(); return !!(c.session && c.session.token && c.session.expires > Date.now()); }
  function shouldAutoRead() { const c = cfg(); return apiConfigured(c) && loggedIn(c) && c.autoOnCapture && online(); }

  function ctx() {
    const S = Store.st.settings;
    return { categories: (S.expCats || []).map(c => c.name), methods: S.methods || [], currencies: S.currencies || [], today: today() };
  }
  /* AIでまだ読み取っていない（かつ取引に登録されていない）領収書 */
  function pending() {
    return Store.rcs().filter(rc => !rc.txId && !(rc.ai && rc.ai.at) && ['new', 'review'].includes(Receipts.status(rc)))
      .sort((a, b) => String(a.created || a.id).localeCompare(String(b.created || b.id)));
  }
  /* AIで読み取り済みで、まだ取引に登録されていない領収書（一括確認の対象） */
  function readyForReview() { return Store.rcs().filter(rc => !rc.txId && rc.ai && rc.ai.at && rc.ai.isReceipt !== false); }

  /* ---- 読み取り結果を領収書に保存（既存のOCR結果と同じ形。入力フォームの自動入力にもそのまま使われる） ---- */
  function applyItem(rcId, item, via, meta) {
    const cur = Store.st.rc.get(rcId); if (!cur) return null;
    const at = nowIso();
    const next = Object.assign({}, cur, {
      ai: { via, model: (meta && meta.model) || null, at, fields: item.fields, notes: item.notes || null, issues: item.issues || [], isReceipt: item.isReceipt !== false },
      ocr: { text: (cur.ocr && cur.ocr.text) || '', fields: Object.assign({}, item.fields), via, at },
      ocrErr: null, aiErr: null,
    });
    if (next.status === 'new') next.status = 'review';
    Store.put('rc', next);
    (Receipts.waiters.get(rcId) || []).forEach(f => { try { f(next); } catch (e) { /* ignore */ } });
    Receipts.waiters.delete(rcId);
    return next;
  }

  /* ---- 画像の準備 ---- */
  function blobToB64(blob) {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
  }
  const canvasToBlob = (c, q) => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('画像を作成できませんでした'))), 'image/jpeg', q || 0.85));
  async function imageFor(rc) {
    const blob = Receipts.blobs.get(rc.id) || await Store.imageBlob(rc);
    if (!blob) throw new Error('画像を読み込めません');
    if ((rc.mime || blob.type || '').includes('pdf')) return { blob, mime: 'application/pdf' };
    const c = await Img.toCanvas(blob, 1600);
    return { blob: await canvasToBlob(c, 0.85), mime: 'image/jpeg', canvas: c };
  }
  /* ChatGPT 用: 画像の上に大きく番号（R1…）を書き込んだ「写し」を作る（元の画像は変更しない） */
  async function labeledFile(rc, label, batchId) {
    const im = await imageFor(rc);
    if (im.mime === 'application/pdf') return new File([im.blob], label + '.pdf', { type: 'application/pdf' });
    const src = im.canvas, band = Math.max(70, Math.round(src.width * 0.09));
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height + band;
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, band);
    g.fillStyle = '#000000'; g.font = 'bold ' + Math.round(band * 0.72) + 'px sans-serif'; g.textBaseline = 'middle';
    g.fillText(label, Math.round(band * 0.25), Math.round(band / 2));
    g.font = Math.round(band * 0.3) + 'px sans-serif'; g.fillStyle = '#555555';
    g.fillText(batchId, Math.round(band * 0.25) + g.measureText(label).width * 2.6, Math.round(band / 2));
    g.drawImage(src, 0, band);
    return new File([await canvasToBlob(c, 0.85)], label + '.jpg', { type: 'image/jpeg' });
  }

  /* ---- Claude API（中継サーバー経由） ---- */
  async function call(path, body) {
    const c = cfg();
    if (!c.proxyUrl) throw new Error('中継サーバーのURLを設定してください');
    const url = c.proxyUrl.replace(/\/+$/, '') + path;
    let res;
    // 海外のローミング回線などで応答が返らない場合でも、読み取り待ちが続かないよう時間で打ち切る（画像は端末に残る）
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), path === '/v1/extract' ? 75000 : 20000) : null;
    try {
      res = await fetch(url, { signal: ctl ? ctl.signal : undefined, method: body ? 'POST' : 'GET', headers: Object.assign(c.session && c.session.token ? { authorization: 'Bearer ' + c.session.token } : {}, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    } catch (e) { clearTimeout(timer); throw new Error(e && e.name === 'AbortError' ? '中継サーバーからの応答がありませんでした（時間切れ）。通信状態の良い場所でもう一度お試しください' : '中継サーバーに接続できませんでした（通信状態・URLを確認してください）'); }
    clearTimeout(timer);
    let j = null;
    try { j = await res.json(); } catch (e) { /* 下でエラー */ }
    if (!res.ok) {
      const err = new Error((j && j.message) || ('中継サーバーのエラー（' + res.status + '）')); err.code = j && j.error; err.data = j;
      if (err.code === 'login_required') setCfg({ session: null });
      throw err;
    }
    return j || {};
  }
  const status = () => call('/v1/status');


  /* ---- 本人認証（パスキー：Face ID / Touch ID）。AI読み取りを使うときだけ必要 ---- */
  const bufToB64u = b => { const u = new Uint8Array(b); let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const b64uToBuf = str => { const s = String(str).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(s + '='.repeat((4 - s.length % 4) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out.buffer; };
  const credJson = c => ({ id: c.id, rawId: bufToB64u(c.rawId), type: c.type, response: Object.assign({ clientDataJSON: bufToB64u(c.response.clientDataJSON) },
    c.response.attestationObject ? { attestationObject: bufToB64u(c.response.attestationObject) } : {},
    c.response.authenticatorData ? { authenticatorData: bufToB64u(c.response.authenticatorData), signature: bufToB64u(c.response.signature), userHandle: c.response.userHandle ? bufToB64u(c.response.userHandle) : null } : {}) });
  const passkeyAvailable = () => typeof window !== 'undefined' && !!window.PublicKeyCredential && !!(navigator.credentials && navigator.credentials.create);
  function saveSession(j) { setCfg({ session: { token: j.token, expires: j.expires } }); if (typeof drawBanner === 'function') drawBanner(); }
  const deviceName = () => /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Mac/.test(navigator.userAgent) ? 'Mac' : '端末';

  /* 初回のみ: この端末のパスキーを登録（登録コードが必要）。iCloud キーチェーンで Mac にも同期される */
  function openRegister() {
    return new Promise(resolve => {
      let opts = null, done = false;
      const code = inp('ai-setup-code', 'password', '', { placeholder: '登録コード（中継サーバーに設定した値）', autocomplete: 'off' });
      const msg = h('p', { class: 'note', id: 'ai-reg-msg' });
      const finish = v => { if (done) return; done = true; s.close(); resolve(v); };
      const stepBtn = btn('次へ', { cls: 'primary', id: 'ai-reg-next', onclick: async () => {
        msg.textContent = '確認中…';
        try { opts = await call('/v1/auth/register/options', { setupCode: code.value.trim() }); }
        catch (e) { msg.textContent = e.message; return; }
        msg.textContent = '「Face ID で登録」を押してください。';
        stepBtn.hidden = true; regBtn.hidden = false;
      } });
      const regBtn = btn('Face ID / Touch ID で登録', { cls: 'primary big', id: 'ai-reg-go', onclick: async () => {
        try {
          const cred = await navigator.credentials.create({ publicKey: {
            rp: { id: opts.rpId, name: 'MY FINANCE' }, user: { id: b64uToBuf(opts.userId), name: 'owner', displayName: 'MY FINANCE' },
            challenge: b64uToBuf(opts.challenge), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 120000,
            excludeCredentials: (opts.exclude || []).map(id => ({ type: 'public-key', id: b64uToBuf(id) })),
            authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }, attestation: 'none' } });
          const j = await call('/v1/auth/register/verify', { setupCode: code.value.trim(), credential: credJson(cred), name: deviceName() });
          saveSession(j); toast('この端末を登録し、ログインしました', 'ok'); finish(true);
        } catch (e) { msg.textContent = 'パスキーを登録できませんでした（' + (e.message || e.name) + '）。下の「登録コードでログイン」もお使いいただけます。'; }
      } });
      regBtn.hidden = true;
      const codeBtn = btn('登録コードでログイン（予備）', { cls: 'sm', id: 'ai-code-login', onclick: async () => {
        try { saveSession(await call('/v1/auth/code-login', { setupCode: code.value.trim() })); toast('ログインしました', 'ok'); finish(true); }
        catch (e) { msg.textContent = e.message; }
      } });
      const s = Sheet.open({ title: 'この端末を登録（初回のみ）', onClose: () => finish(false), body: h('div', { class: 'form' },
        h('p', { class: 'note', text: 'AI読み取りは、あなた本人だけが使えるよう Face ID / Touch ID（パスキー）で確認します。初回だけ、中継サーバーに設定した登録コードを入力してください。登録したパスキーは iCloud キーチェーンで Mac にも同期されます。' }),
        field('登録コード', code), msg, h('div', { class: 'btn-row' }, stepBtn, regBtn), codeBtn) });
    });
  }
  /* ログイン（30日有効）。Safari は操作の直後でないと Face ID を開けないため、準備ができてからボタンを押してもらう */
  function openLogin() {
    return new Promise(resolve => {
      let opts = null, done = false;
      const msg = h('p', { class: 'note', id: 'ai-login-msg', text: '準備しています…' });
      const finish = v => { if (done) return; done = true; s.close(); resolve(v); };
      const go = btn('Face ID / Touch ID で本人確認', { cls: 'primary big', id: 'ai-login-go', disabled: true, onclick: async () => {
        try {
          const cred = await navigator.credentials.get({ publicKey: { challenge: b64uToBuf(opts.challenge), rpId: opts.rpId, timeout: 120000, userVerification: 'required',
            allowCredentials: (opts.allow || []).map(id => ({ type: 'public-key', id: b64uToBuf(id) })) } });
          saveSession(await call('/v1/auth/login/verify', { credential: credJson(cred) }));
          toast('本人確認できました（30日間有効）', 'ok'); finish(true);
        } catch (e) { msg.textContent = '本人確認できませんでした（' + (e.message || e.name) + '）。'; refresh(); }
      } });
      const refresh = () => call('/v1/auth/login/options', {}).then(o => { opts = o; go.disabled = false; msg.textContent = 'ボタンを押して本人確認してください。'; },
        e => { msg.textContent = e.code === 'not_registered' ? 'この端末はまだ登録されていません。' : e.message; if (e.code === 'not_registered') regLink.hidden = false; });
      const regLink = btn('この端末を登録する', { cls: 'sm', id: 'ai-login-register', onclick: async () => { const ok = await openRegister(); finish(ok); } });
      regLink.hidden = true;
      const s = Sheet.open({ title: 'AI読み取りの本人確認', onClose: () => finish(false), body: h('div', { class: 'stack' },
        h('p', { class: 'note', text: 'AI読み取りはあなた本人だけが使えるようにしています（アプリの通常の利用にログインは不要です）。' }),
        msg, go, h('div', { class: 'btn-row' }, regLink, btn('登録コードでログイン（予備）', { cls: 'sm', id: 'ai-login-code', onclick: async () => { const ok = await openRegister(); finish(ok); } }))) });
      if (!passkeyAvailable()) msg.textContent = 'この環境ではパスキーを使えません。「登録コードでログイン」をお使いください。'; else refresh();
    });
  }
  /* 登録端末の一覧と失効（紛失した端末をこの画面から無効にする。その端末のログインもすべて無効になる） */
  async function openDevices() {
    const list = h('div', { class: 'tx-list', id: 'ai-device-list' });
    const draw = devs => {
      clear(list);
      if (!devs.length) { list.append(empty('登録されている端末はありません', '')); return; }
      devs.forEach(d => list.append(h('div', { class: 'tx-row static' },
        h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: d.name || '端末' }), h('span', { class: 'tx-sub', text: '登録 ' + fmtDate(localDate(new Date(d.createdAt).toISOString())) + (d.lastUsed ? ' / 最終利用 ' + fmtDate(localDate(new Date(d.lastUsed).toISOString())) : '') })),
        btn('削除', { cls: 'sm danger-text', onclick: async () => {
          if (!(await confirmDlg('この端末（' + (d.name || '端末') + '）を削除しますか？', { detail: 'この端末のパスキーとログインは使えなくなります。保存データには影響しません。', ok: '削除する', danger: true }))) return;
          try { const j = await call('/v1/auth/revoke', { deviceId: d.id }); draw(j.devices || []); toast('削除しました', 'ok'); } catch (e) { toast(e.message, 'err'); }
        } }))));
    };
    Sheet.open({ title: '登録端末の管理', body: h('div', { class: 'stack' }, h('p', { class: 'note', text: '紛失・買い替えた端末はここで削除してください。iCloud キーチェーンで同期されたパスキー（iPhone と Mac）は1台として表示されることがあります。' }), list) });
    try { draw((await call('/v1/auth/devices')).devices || []); } catch (e) { clear(list).append(h('p', { class: 'note warn-note', text: e.message })); }
  }
  async function logoutAll() {
    if (!(await confirmDlg('すべての端末のAI読み取りのログインを解除しますか？', { detail: '保存データには影響しません。次に使うときにもう一度本人確認が必要になります。', ok: '解除する' }))) return;
    try { await call('/v1/auth/logout-all', {}); } catch (e) { /* 期限切れでも端末側は解除する */ }
    setCfg({ session: null }); toast('ログインを解除しました', 'ok');
  }

  /* 指定した領収書をAPIでまとめて読み取る。失敗しても画像はそのまま（未処理のまま残る） */
  async function readWithApi(rcIds, opts) {
    opts = opts || {};
    const out = { done: 0, failed: 0, notReceipt: 0, errors: [], costUsd: 0, spentUsd: null, budgetUsd: null };
    const ids = rcIds.filter(id => Store.st.rc.get(id));
    for (let i = 0; i < ids.length; i += API_CHUNK) {
      const chunk = ids.slice(i, i + API_CHUNK), labels = chunk.map((_, k) => 'R' + (k + 1));
      if (opts.onProgress) opts.onProgress(i, ids.length);
      let items;
      try {
        items = [];
        for (let k = 0; k < chunk.length; k++) {
          const im = await imageFor(Store.st.rc.get(chunk[k]));
          items.push({ label: labels[k], mime: im.mime, data: await blobToB64(im.blob) });
        }
        const c = ctx();
        const resp = await call('/v1/extract', { items, context: { categories: c.categories, methods: c.methods, currencies: c.currencies } });
        out.costUsd += resp.costUsd || 0; out.spentUsd = resp.spentUsd; out.budgetUsd = resp.budgetUsd;
        const parsed = AiPrompt.parseResult({ batch: null, receipts: resp.receipts || [] }, Object.assign({ labels }, c));
        const byLabel = new Map(parsed.items.map(it => [it.label, it]));
        chunk.forEach((id, k) => {
          const it = byLabel.get(labels[k]);
          if (it) { applyItem(id, it, 'claude', resp); out.done++; if (!it.isReceipt) out.notReceipt++; }
          else { out.failed++; markErr(id, '読み取り結果がありませんでした'); }
        });
      } catch (e) {
        out.failed += chunk.length; out.errors.push(e.message);
        chunk.forEach(id => markErr(id, e.message));
        if (['budget_exceeded', 'daily_limit', 'login_required', 'locked', 'rate_limited', 'not_configured', 'upstream_auth', 'forbidden_origin'].includes(e.code)) break; // 続けても失敗するので止める
      }
    }
    return out;
  }
  function markErr(id, msg) { const rc = Store.st.rc.get(id); if (rc) Store.put('rc', Object.assign({}, rc, { aiErr: String(msg || '').slice(0, 200) })); }

  /* オンライン復帰時などに、本人の確認を取ってから未処理分をまとめて読み取る */
  async function readPendingWithConsent() {
    const list = pending();
    if (!list.length) { toast('未処理の領収書はありません'); return; }
    if (!online()) { toast('オフラインです。通信が回復してから読み取れます（画像は端末に保存されています）', 'warn'); return; }
    if (!loggedIn()) { const ok = await openLogin(); if (!ok) return; }
    const est = AiPrompt.estimate((cfg().lastModel) || 'claude-haiku-5-5');
    const ok = await confirmDlg('未処理の領収書 ' + list.length + ' 件を AI（Claude）で読み取りますか？', {
      detail: '領収書の画像を中継サーバー経由で Anthropic へ送信します。費用の目安: 約' + (est ? Math.max(1, Math.round(est.perReceiptJpy * list.length)) : '?') + '円（月の上限を超える場合は自動で止まります）', ok: '読み取る' });
    if (!ok) return;
    toast('読み取り中…（' + list.length + '件）');
    const r = await readWithApi(list.map(x => x.id), { onProgress: (i, n) => { if (i > 0) toast('読み取り中… ' + i + ' / ' + n + ' 件'); } });
    if (r.done) toast(r.done + '件を読み取りました' + (r.failed ? '（' + r.failed + '件は失敗・画像は保存済み）' : ''), r.failed ? 'warn' : 'ok');
    else toast('読み取れませんでした: ' + (r.errors[0] || '不明なエラー') + '（画像は保存されています）', 'err');
    if (r.done) openReview();
  }

  /* ---- ChatGPT Plus（半自動） ---- */
  function batches() { try { return JSON.parse(localStorage.getItem(BATCH_KEY) || '[]'); } catch (e) { return []; } }
  function saveBatches(list) { localStorage.setItem(BATCH_KEY, JSON.stringify(list.slice(-10))); }
  const openBatch = () => batches().filter(b => !b.imported && Date.now() - Date.parse(b.created) < 3 * 86400000).pop() || null;
  function newBatchId() { const d = today().replace(/-/g, '').slice(2); return 'K' + d + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(); }

  async function startChatgpt(rcIds) {
    const c = cfg();
    if (!c.consentChatgpt) {
      const ok = await confirmDlg('領収書の画像を ChatGPT に送って読み取りますか？', { detail: 'あなた自身の操作で、画像を ChatGPT（OpenAI）に共有します。ChatGPT の設定「データコントロール → すべての人のためにモデルを改善する」をオフにしておくことをおすすめします。', ok: '同意して進む' });
      if (!ok) return;
      setCfg({ consentChatgpt: nowIso() });
    }
    const ids = (rcIds || pending().map(r => r.id)).slice(0, CHATGPT_MAX);
    if (!ids.length) { toast('未処理の領収書はありません'); return; }
    const batchId = newBatchId(), labels = ids.map((_, i) => 'R' + (i + 1));
    toast('ChatGPT 用の画像を準備しています…');
    const files = [];
    for (let i = 0; i < ids.length; i++) {
      try { files.push(await labeledFile(Store.st.rc.get(ids[i]), labels[i], batchId)); }
      catch (e) { toast('画像を準備できませんでした（' + e.message + '）', 'err'); return; }
    }
    const prompt = AiPrompt.chatgptPrompt(Object.assign({ batchId, labels }, ctx()));
    const list = batches(); list.push({ id: batchId, created: nowIso(), items: ids.map((id, i) => ({ label: labels[i], rcId: id })), imported: false }); saveBatches(list);
    if (typeof drawBanner === 'function') drawBanner();
    openSendSheet({ batchId, files, prompt, count: ids.length, more: pending().length - ids.length });
  }

  /* 共有シートは「ボタンを押した直後」でないと開けない（iOSの制約）ため、準備完了後にこの画面で1回押してもらう */
  function openSendSheet({ batchId, files, prompt, count, more }) {
    const canShareFiles = typeof navigator !== 'undefined' && navigator.canShare && (() => { try { return navigator.canShare({ files }); } catch (e) { return false; } })();
    const copyPrompt = () => navigator.clipboard && navigator.clipboard.writeText(prompt).then(() => true, () => false);
    const body = h('div', { class: 'stack', id: 'gpt-send' },
      h('p', { text: count + '枚の領収書を ChatGPT に送る準備ができました（バッチ ' + batchId + '）。' + (more > 0 ? '残り' + more + '枚は次回送れます。' : '') }),
      h('ol', { class: 'steps' },
        h('li', { text: '下の「ChatGPTに送る」を押し、共有先で ChatGPT を選ぶ（指示文は自動でコピーされます）' }),
        h('li', { text: 'ChatGPT の入力欄に貼り付けて送信' }),
        h('li', { text: '回答の「コピー」を押してこのアプリに戻る → 「回答を取り込む」' })),
      canShareFiles
        ? btn('ChatGPTに送る（' + count + '枚）', { cls: 'primary big', id: 'gpt-share', icon: 'spark', onclick: async () => {
            copyPrompt();
            try { await navigator.share({ files, text: prompt, title: '領収書 ' + batchId }); toast('ChatGPT の回答をコピーしたら、このアプリに戻って取り込んでください', 'ok'); s.close(); openImport(); }
            catch (e) { if (e && e.name !== 'AbortError') { toast('共有できませんでした（' + e.message + '）。下の方法で送ってください', 'warn'); fallback.hidden = false; } }
          } })
        : null,
      h('div', { id: 'gpt-fallback', hidden: !!canShareFiles }));
    const fallback = body.querySelector('#gpt-fallback');
    fallback.append(
      h('p', { class: 'note', text: 'この端末では共有メニューを使えないため、画像を保存して ChatGPT に添付してください。' }),
      h('div', { class: 'btn-row' },
        btn('画像を保存（' + count + '枚）', { cls: 'sm', id: 'gpt-download', onclick: () => files.forEach((f, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(f), download: batchId + '_' + f.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)) }),
        btn('指示文をコピー', { cls: 'sm', id: 'gpt-copy', onclick: async () => toast((await copyPrompt()) ? '指示文をコピーしました' : 'コピーできませんでした。下の指示文を選択してコピーしてください', 'ok') }),
        h('a', { class: 'btn sm', href: 'https://chatgpt.com/', target: '_blank', rel: 'noopener', text: 'ChatGPTを開く' })),
      h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'gpt-prompt', text: prompt })));
    const footer = h('div', { class: 'btn-row' }, btn('回答を取り込む', { cls: 'primary', id: 'gpt-goto-import', onclick: () => { s.close(); openImport(); } }));
    const s = Sheet.open({ title: 'ChatGPTでまとめて読み取る', body, footer });
  }

  /* ChatGPT の回答を取り込む（クリップボードから1タップ、使えない場合は貼り付け欄） */
  function openImport() {
    const ta = h('textarea', { id: 'gpt-answer', class: 'inp', rows: 6, placeholder: 'ここに ChatGPT の回答を貼り付け' });
    const err = h('p', { class: 'note warn-note', hidden: true, id: 'gpt-import-err' });
    const run = text => {
      const r = importChatgpt(text);
      if (!r.ok) { err.textContent = r.error; err.hidden = false; return; }
      s.close();
      toast(r.applied + '件の読み取り結果を取り込みました' + (r.missing.length ? '（' + r.missing.join(', ') + ' は結果なし）' : ''), r.missing.length ? 'warn' : 'ok');
      openReview(r.rcIds);
    };
    const body = h('div', { class: 'stack' },
      h('p', { text: 'ChatGPT の回答をコピーしてから押してください。' }),
      btn('コピーした回答を取り込む', { cls: 'primary big', id: 'gpt-paste', icon: 'spark', onclick: async () => {
        try { const t = await navigator.clipboard.readText(); if (t && t.trim()) return run(t); } catch (e) { /* 貼り付け欄を使う */ }
        err.textContent = 'クリップボードを読めませんでした。下の欄に貼り付けて「取り込む」を押してください。'; err.hidden = false; ta.focus();
      } }),
      field('または、ここに貼り付け', ta), err);
    const footer = h('div', { class: 'btn-row' },
      btn('このバッチを破棄', { cls: 'sm', onclick: () => { const b = openBatch(); if (b) { saveBatches(batches().map(x => x.id === b.id ? Object.assign(x, { imported: true, discarded: true }) : x)); } s.close(); if (typeof drawBanner === 'function') drawBanner(); } }),
      btn('取り込む', { cls: 'primary', id: 'gpt-import', onclick: () => run(ta.value) }));
    const s = Sheet.open({ title: 'ChatGPTの回答を取り込む', body, footer });
  }

  /* 回答テキスト → バッチを特定 → 番号で元の領収書に自動で対応づけて保存 */
  function importChatgpt(text) {
    const pre = AiPrompt.extractJson(text);
    const list = batches();
    // 回答にバッチIDがあるのに見つからない場合は、別の領収書に誤って紐付けないよう取り込まない
    if (pre && pre.batch && !list.find(x => x.id === pre.batch)) return { ok: false, error: 'この回答（バッチ ' + pre.batch + '）に対応する読み取り依頼がこの端末にありません。送信した端末で取り込んでください。' };
    const b = (pre && pre.batch && list.find(x => x.id === pre.batch)) || openBatch();
    if (!b) return { ok: false, error: '対応する読み取り依頼（バッチ）が見つかりません。先に「ChatGPTでまとめて読み取る」から送ってください。' };
    const labels = b.items.map(x => x.label);
    const r = AiPrompt.parseResult(pre || text, Object.assign({ labels }, ctx()));
    if (!r.ok) return { ok: false, error: r.error };
    const rcIds = [];
    for (const it of r.items) {
      const m = b.items.find(x => x.label === it.label);
      const rc = m && Store.st.rc.get(m.rcId);
      if (rc && !rc.del && !rc.txId) { applyItem(m.rcId, it, 'chatgpt'); rcIds.push(m.rcId); } // 削除済み・登録済みの領収書は上書きしない
    }
    saveBatches(list.map(x => x.id === b.id ? Object.assign(x, { imported: nowIso() }) : x));
    if (typeof drawBanner === 'function') drawBanner();
    return { ok: rcIds.length > 0, applied: rcIds.length, rcIds, missing: r.missing, batch: b.id, error: rcIds.length ? null : '取り込める結果がありませんでした' };
  }

  /* ---- 一括確認・一括登録 ---- */
  function pickSheet(title, options, value, onPick) {
    const g = pickGrid('ai-pick', options, value, { onChange: v => { s.close(); onPick(v); } });
    const s = Sheet.open({ title, body: g });
  }
  function openReview(rcIds) {
    const S = Store.st.settings, txs = Store.txs();
    const cats = (S.expCats || []).map(c => c.name);
    const trips = Store.all('trip');
    const list = (rcIds ? rcIds.map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.txId) : readyForReview());
    if (!list.length) { toast('確認待ちの読み取り結果はありません'); return; }
    const rows = list.map(rc => {
      const f = (rc.ai && rc.ai.fields) || (rc.ocr && rc.ocr.fields) || {};
      if (f.payee) { const c = Ocr.correctPayee(f.payee, txs, S.payeeLearned); if (c && c.learned) f.payee = c.payee; } // 本人が以前に直した表記を反映
      const r = { rc, date: f.date || '', dateConfident: !!(f.date && f.dateConfident !== false), amount: f.amount != null ? f.amount : '', cur: f.cur && /^[A-Z]{3}$/.test(f.cur) ? f.cur : 'JPY', payee: f.payee || '', cat: cats.includes(f.cat) ? f.cat : '', method: METHOD_LABEL[f.method] && (S.methods || []).includes(METHOD_LABEL[f.method]) ? METHOD_LABEL[f.method] : '', desc: f.desc || '', notes: rc.ai && rc.ai.notes, isReceipt: !(rc.ai && rc.ai.isReceipt === false), on: true };
      if (!r.cat) { const sg = Ocr.suggestCat(r.payee, '', txs, 'exp'); if (sg && cats.includes(sg.cat)) r.cat = sg.cat; }
      r.time = f.time || null; r.taxRate = f.taxRate != null ? f.taxRate : null; r.tax = f.tax != null ? f.tax : null;
      r.tripId = undefined; r.projId = null; r.burden = 'self'; // tripId: undefined＝利用日から自動提案
      return r;
    });
    const needsReview = r => !r.date || !r.dateConfident || !(num(r.amount) > 0) || !r.cat || !r.isReceipt || !!r.notes;
    const box = h('div', { class: 'ai-review', id: 'ai-review' });
    const countEl = h('span');
    function rowEl(r, i) {
      const warn = [];
      if (!r.isReceipt) warn.push('領収書ではない可能性があります');
      if (!r.date) warn.push('日付を入力してください'); else if (!r.dateConfident) warn.push('日付は推定です。確認してください');
      if (!(num(r.amount) > 0)) warn.push('金額を入力してください');
      if (r.cur !== 'JPY' && !S.currencies.includes(r.cur)) warn.push(r.cur + ' は通貨の一覧にありません');
      const dup = num(r.amount) > 0 && r.date ? Calc.findDuplicates({ kind: 'exp', date: r.date, amount: num(r.amount), cur: r.cur, payee: r.payee }, txs) : [];
      if (dup.length) warn.push('同じ日付・金額の取引が登録済みです（重複の可能性）');
      if (r.notes) warn.push('AIのメモ: ' + r.notes);
      const valid = r.date && num(r.amount) > 0 && r.isReceipt;
      if (!valid) r.on = false;
      const chk = h('input', { type: 'checkbox', class: 'ai-check', checked: r.on && valid, disabled: !valid, onchange: e => { r.on = e.target.checked; updateCount(); } });
      const set = (k, v) => { r[k] = v; if (k === 'date') r.dateConfident = true; redraw(); };
      const dateEl = inp('air-date-' + i, 'date', r.date, { class: 'inp' + (!r.date || !r.dateConfident ? ' needs-review' : ''), onchange: e => set('date', e.target.value) });
      const amtEl = inp('air-amt-' + i, 'text', r.amount, { inputmode: 'decimal', class: 'inp' + (!(num(r.amount) > 0) ? ' needs-review' : ''), onchange: e => set('amount', e.target.value) });
      const payEl = inp('air-payee-' + i, 'text', r.payee, { placeholder: '支払先', onchange: e => { r.payee = e.target.value; } });
      const chip = (label, val, onclick) => h('button', { type: 'button', class: 'pick-btn' + (val ? ' on' : ''), onclick }, label);
      const trip = rowTrip(r);
      const proj = r.projId ? projs.find(p => p.id === r.projId) : null;
      return h('div', { class: 'ai-row' + (r.on && valid ? '' : ' off'), 'data-rc': r.rc.id },
        h('div', { class: 'ai-row-head' }, h('label', { class: 'check' }, chk, h('span', { text: '登録する' })),
          h('button', { type: 'button', class: 'rc-open', 'aria-label': '画像を表示', onclick: () => Receipts.view(r.rc) }, Receipts.thumb(r.rc))),
        h('div', { class: 'ai-row-grid' },
          field('利用日', dateEl), field('金額', h('div', { class: 'amt-row' }, amtEl, chip(r.cur, true, () => pickSheet('通貨', [...new Set([r.cur, ...S.currencies])].map(c => [c, c]), r.cur, v => set('cur', v))))),
          field('支払先', payEl)),
        h('div', { class: 'pick-grid' },
          chip(r.cat || 'カテゴリーを選ぶ', r.cat, () => pickSheet('カテゴリー', cats.map(c => [c, c]), r.cat, v => set('cat', v))),
          chip(r.method || '支払い方法（未選択）', r.method, () => pickSheet('支払い方法', [['', '未選択'], ...(S.methods || []).map(m => [m, m])], r.method, v => set('method', v)))),
        h('p', { class: 'note', text: [trip ? '遠征: ' + trip.name + (r.tripId === undefined ? '（利用日から自動提案）' : '') : '', proj ? 'プロジェクト: ' + proj.name : '', r.burden !== 'self' ? '負担区分: ' + burdenLabel(r.burden) : '', r.time ? '時刻 ' + r.time : '', r.taxRate != null ? '税率 ' + r.taxRate + '%' : ''].filter(Boolean).join(' / ') }),
        warn.length ? h('p', { class: 'note warn-note', text: '⚠ ' + warn.join(' / ') }) : null,
        h('div', { class: 'btn-row' }, btn('詳細を編集して登録', { cls: 'sm', onclick: () => { rows.splice(rows.indexOf(r), 1); redraw(); openTxForm('exp', null, { fromReceipt: Store.st.rc.get(r.rc.id) || r.rc }); } })));
    }
    function updateCount() { countEl.textContent = rows.filter(r => r.on).length + '件を登録'; }
    let onlyReview = false;
    const projs = Store.all('proj');
    const burdenLabel = v => (BURDENS.find(b => b[0] === v) || [v, v])[1];
    const rowTrip = r => r.tripId === undefined ? (r.date ? tripActiveOn(trips, r.date) : null) : (r.tripId ? trips.find(x => x.id === r.tripId) : null);
    /* 選択中の行にまとめて設定（カテゴリー・支払方法・遠征・プロジェクト・負担区分） */
    const bulkSet = (k, v) => { const sel = rows.filter(r => r.on); if (!sel.length) { toast('先に登録する行を選んでください', 'warn'); return; } sel.forEach(r => { r[k] = v; }); toast(sel.length + '件に設定しました', 'ok'); redraw(); };
    function bulkBar() {
      return h('div', { class: 'ai-bulk', id: 'ai-bulk' },
        h('span', { class: 'field-label', text: '選択中の行にまとめて設定' }),
        h('div', { class: 'pick-grid' },
          h('button', { type: 'button', class: 'pick-btn', id: 'ai-bulk-cat', onclick: () => pickSheet('カテゴリー', cats.map(c => [c, c]), '', v => bulkSet('cat', v)) }, 'カテゴリー'),
          h('button', { type: 'button', class: 'pick-btn', id: 'ai-bulk-method', onclick: () => pickSheet('支払い方法', [['', '未選択'], ...(S.methods || []).map(m => [m, m])], '', v => bulkSet('method', v)) }, '支払い方法'),
          h('button', { type: 'button', class: 'pick-btn', id: 'ai-bulk-trip', onclick: () => pickSheet('大会・遠征', [['', 'なし'], ...trips.map(t => [t.id, t.name])], '', v => bulkSet('tripId', v || null)) }, '大会・遠征'),
          h('button', { type: 'button', class: 'pick-btn', id: 'ai-bulk-proj', onclick: () => pickSheet('プロジェクト', [['', 'なし'], ...projs.map(p => [p.id, p.name])], '', v => bulkSet('projId', v || null)) }, 'プロジェクト'),
          h('button', { type: 'button', class: 'pick-btn', id: 'ai-bulk-burden', onclick: () => pickSheet('負担区分', BURDENS.map(b => [b[0], b[1]]), 'self', v => bulkSet('burden', v)) }, '負担区分')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-only-review', checked: onlyReview, onchange: e => { onlyReview = e.target.checked; redraw(); } }), h('span', { text: '要確認の行だけ表示' })));
    }
    function redraw() {
      clear(box);
      if (!rows.length) { box.append(empty('すべて処理しました', '')); updateCount(); return; }
      const nReview = rows.filter(needsReview).length;
      box.append(h('p', { class: 'note', text: 'AIの読み取り結果です（' + rows.length + '件・要確認 ' + nReview + '件）。⚠ の項目を確認し、まとめて登録してください。撮影日を利用日として自動入力することはありません。' }), bulkBar());
      rows.forEach((r, i) => { if (!onlyReview || needsReview(r)) box.append(rowEl(r, i)); });
      updateCount();
    }
    const footer = h('div', { class: 'btn-row' }, btn('', { cls: 'primary big', id: 'ai-register', onclick: () => register() }));
    footer.querySelector('#ai-register').append(countEl);
    const s = Sheet.open({ title: '読み取り結果の確認・一括登録', body: box, footer, wide: true });
    redraw();

    async function register() {
      const targets = rows.filter(r => r.on);
      if (!targets.length) { toast('登録する領収書を選んでください', 'err'); return; }
      const regBtn = footer.querySelector('#ai-register'); regBtn.disabled = true;
      let n = 0, rateMissing = 0;
      for (const r of targets) {
        const amount = num(r.amount);
        if (!(amount > 0) || !r.date) continue;
        const latest = Store.st.rc.get(r.rc.id);
        if (!latest || latest.del || latest.txId) continue; // 別の画面ですでに登録済み（二重登録防止）
        let rate = 1, jpy = amount, missing = false, fxSource;
        if (r.cur !== 'JPY') {
          const fx = await FX.getRate(r.date, r.cur).catch(() => null);
          rate = (fx && fx.rate) || S.rates[r.cur] || 0;
          fxSource = fx ? { src: 'frankfurter.app (ECB)', asOf: fx.asOf, provisional: !!fx.provisional, at: nowIso() } : rate > 0 ? { src: '前回の入力値', provisional: true, at: nowIso() } : undefined;
          jpy = rate > 0 ? Math.round(amount * rate) : 0;
          if (!(rate > 0)) { missing = true; rate = 0; rateMissing++; }
        }
        const trip = rowTrip(r);
        const o = Object.assign(txDefaults('exp'), {
          id: uid('t'), date: r.date, payee: r.payee.trim(), desc: r.desc, amount, cur: r.cur, rate, jpy, rateMissing: missing || undefined,
          cat: r.cat, method: r.method, tripId: trip ? trip.id : null, projId: r.projId || null, burden: r.burden || 'self', memo: '', receiptIds: [r.rc.id], billed: null, selfJpy: null, settle: null,
          time: r.time || undefined, taxRate: r.taxRate != null ? r.taxRate : undefined, taxAmt: r.tax != null ? r.tax : undefined,
          src: 'receipt-ai', srcRef: (Store.st.rc.get(r.rc.id).ai || {}).via || null, fxSource,
        });
        if (Calc.isAdv(o)) o.settle = { status: 'unfiled' };
        Store.put('tx', o);
        if (typeof learnFromCorrection === 'function') learnFromCorrection([r.rc.id], o);
        const rc = Store.st.rc.get(r.rc.id);
        if (rc) Store.put('rc', Object.assign({}, rc, { txId: o.id, status: 'review' }));
        n++;
      }
      for (const r of targets) rows.splice(rows.indexOf(r), 1);
      toast(n + '件を登録しました' + (rateMissing ? '（' + rateMissing + '件は為替レート未確定。後で修正できます）' : ''), rateMissing ? 'warn' : 'ok');
      regBtn.disabled = false;
      if (!rows.length) s.close(); else redraw();
    }
  }

  /* ---- ホーム上部の案内（オンライン復帰時・ChatGPTの回答待ち） ---- */
  function banners() {
    const out = [], c = cfg();
    const b = openBatch();
    if (b) out.push(h('div', { class: 'banner info', id: 'ai-banner-import' }, h('span', { text: 'ChatGPT に送った領収書（' + b.items.length + '枚）の回答を取り込めます' }), h('button', { type: 'button', class: 'link', text: '取り込む', onclick: openImport })));
    if (apiConfigured(c) && online()) {
      const n = pending().length;
      if (n) out.push(h('div', { class: 'banner info', id: 'ai-banner-pending' }, h('span', { text: '未処理の領収書が ' + n + ' 件あります。AIで読み取りますか？' }), h('button', { type: 'button', class: 'link', id: 'ai-read-pending', text: '読み取る', onclick: readPendingWithConsent })));
    }
    const rv = readyForReview().length;
    // ホームでは「やること」に表示するため重複させない
    if (rv && !/^#?(home)?$/.test(location.hash.replace(/\?.*/, ''))) out.push(h('div', { class: 'banner info', id: 'ai-banner-review' }, h('span', { text: 'AIの読み取り結果 ' + rv + ' 件が登録待ちです' }), h('button', { type: 'button', class: 'link', text: '確認して登録', onclick: () => openReview() })));
    return out;
  }

  /* ---- 領収書画面のボタン ---- */
  function receiptActions() {
    const c = cfg(), n = pending().length, rv = readyForReview().length;
    const row = h('div', { class: 'btn-row', id: 'ai-actions' });
    if (c.mode === 'chatgpt') row.append(btn('ChatGPTでまとめて読み取る' + (n ? '（' + Math.min(n, CHATGPT_MAX) + '件）' : ''), { cls: 'sm primary', icon: 'spark', id: 'ai-gpt-start', onclick: () => startChatgpt() }), btn('回答を取り込む', { cls: 'sm', id: 'ai-gpt-import', onclick: openImport }));
    if (c.mode === 'api') row.append(btn('未処理をAIで読み取る' + (n ? '（' + n + '件）' : ''), { cls: 'sm primary', icon: 'spark', id: 'ai-api-start', onclick: () => apiConfigured() ? readPendingWithConsent() : toast('設定画面で中継サーバーのURLと送信への同意を設定してください', 'warn') }));
    if (rv) row.append(btn('読み取り結果を確認して登録（' + rv + '件）', { cls: 'sm', id: 'ai-review-open', onclick: () => openReview() }));
    return row.childNodes.length ? row : null;
  }

  /* ---- 設定画面 ---- */
  function settingsSection() {
    const box = h('div', { class: 'stack', id: 'ai-settings' });
    function draw() {
      const c = cfg();
      clear(box);
      box.append(
        h('p', { class: 'note', text: 'どの方法でも、撮影した画像はまず端末内に保存されます。オフライン時は端末内OCRで読み取り、画像は「未処理」に残して、通信が回復してからAIでまとめて読み取れます。' }),
        pickGrid('ai-mode', MODES, c.mode, { onChange: v => { setCfg({ mode: v }); draw(); if (typeof drawBanner === 'function') drawBanner(); } }));
      if (c.mode === 'device') box.append(h('p', { class: 'note', text: '画像を外部に送らず、端末内の文字認識（Tesseract.js）だけで読み取ります。精度は低めです。' }));
      if (c.mode === 'chatgpt') box.append(
        h('p', { class: 'note', text: '追加費用なし（ChatGPT Plus の範囲内）。未処理の領収書（1回最大' + CHATGPT_MAX + '枚）に番号を付けて ChatGPT へまとめて共有し、回答を貼り付けるだけで、元の画像と自動で対応づけて取り込みます。' }),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-consent-gpt', checked: !!c.consentChatgpt, onchange: e => setCfg({ consentChatgpt: e.target.checked ? nowIso() : null }) }),
          h('span', { text: '領収書の画像を自分の操作で ChatGPT（OpenAI）に送ることに同意します' })),
        h('p', { class: 'note', text: 'おすすめ: ChatGPT の「設定 → データコントロール → すべての人のためにモデルを改善する」をオフにしてください。中国本土では ChatGPT を利用できません（画像は保存され、後でまとめて読み取れます）。' }));
      if (c.mode === 'api') {
        const url = inp('ai-proxy-url', 'url', c.proxyUrl, { placeholder: 'https://keihi-ai-proxy.xxxx.workers.dev' });
        const stEl = h('div', { id: 'ai-status' });
        const est = AiPrompt.estimate('claude-haiku-5-5');
        const loginState = loggedIn(c) ? 'ログイン中（' + fmtDate(new Date(c.session.expires).toISOString().slice(0, 10)) + ' まで有効）' : '未ログイン（AI読み取りを使うときに Face ID / Touch ID で本人確認します）';
        box.append(
          h('p', { class: 'note', text: '撮影するだけで自動で読み取ります（Claude Haiku 5.5）。APIキーはこのアプリやGitHubには保存せず、あなた専用の中継サーバーにだけ保存します。中継サーバーの用意と Anthropic の契約（前払い、または Claude の上位プランに含まれる API クレジット）が必要です。設定しなくても他の機能はすべて使えます。手順: worker/README.md' }),
          field('中継サーバーのURL', url),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-consent-api', checked: !!c.consentApi, onchange: e => setCfg({ consentApi: e.target.checked ? nowIso() : null }) }),
            h('span', { text: '領収書の画像を中継サーバー経由で Anthropic（Claude API）に送って読み取ることに同意します' })),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-auto', checked: c.autoOnCapture, onchange: e => setCfg({ autoOnCapture: e.target.checked }) }),
            h('span', { text: 'オンライン時は撮影後すぐに読み取る（オフライン時の分は、通信回復後に確認してからまとめて読み取ります）' })),
          h('p', { class: 'note', id: 'ai-login-state', text: '本人確認: ' + loginState }),
          h('div', { class: 'btn-row' },
            btn('保存', { cls: 'sm primary', id: 'ai-save', onclick: () => { setCfg({ proxyUrl: url.value.trim() }); toast('保存しました', 'ok'); draw(); } }),
            btn(loggedIn(c) ? '本人確認をやり直す' : '本人確認（ログイン）', { cls: 'sm', id: 'ai-login', onclick: async () => { setCfg({ proxyUrl: url.value.trim() }); if (await openLogin()) draw(); } }),
            btn('この端末を登録（初回）', { cls: 'sm', id: 'ai-register', onclick: async () => { setCfg({ proxyUrl: url.value.trim() }); if (await openRegister()) draw(); } }),
            btn('接続・利用額を確認', { cls: 'sm', id: 'ai-test', onclick: async () => {
              setCfg({ proxyUrl: url.value.trim() });
              stEl.textContent = '確認中…';
              try {
                const j = await status(); setCfg({ lastModel: j.model });
                clear(stEl).append(h('p', { class: 'note' + (j.ok ? '' : ' warn-note'), text: (j.ok ? '接続できました。' : '接続できましたが設定が不足しています: ' + (j.problems || []).join(' / ')) +
                  ' モデル: ' + (j.modelName || j.model) + ' / 今月の利用額: $' + (j.spentUsd || 0).toFixed(4) + '（上限 $' + j.budgetUsd + '）/ 今月 ' + (j.monthReceipts || 0) + '枚 / 登録端末 ' + ((j.devices || []).length) + '台' }));
              } catch (e) { clear(stEl).append(h('p', { class: 'note warn-note', text: (e.code === 'login_required' ? '本人確認が必要です。「本人確認（ログイン）」を押してください。' : '接続できませんでした: ' + e.message) })); }
            } }),
            loggedIn(c) ? btn('登録端末の管理', { cls: 'sm', id: 'ai-devices', onclick: () => openDevices() }) : null,
            loggedIn(c) ? btn('すべての端末をログアウト', { cls: 'sm danger-text', id: 'ai-logout', onclick: async () => { await logoutAll(); draw(); } }) : null),
          stEl,
          est ? h('div', { class: 'note' }, h('p', { text: '費用の目安（' + est.name + '・1ドル＝' + est.usdJpy + '円換算）: 1枚 約' + est.perReceiptJpy.toFixed(2) + '〜' + est.perReceiptJpyHigh.toFixed(2) + '円（上限1ドルで月' + est.receiptsPerDollar + '枚以上）' }),
            h('p', { text: est.monthly.map(m => '月' + m.count + '枚 約' + m.jpy + '〜' + m.jpyHigh + '円').join(' / ') }),
            h('p', { text: '料金は前払い制（または上位プランの API クレジット）で、自動チャージはオフのまま使います。中継サーバーの月上限（初期値1ドル）を超える読み取りは、同時に送っても自動で止まります。中国本土・香港では Claude API を利用できないため、画像を保存して後でまとめて読み取ってください。' })) : null);
      }
    }
    draw();
    return section('領収書の読み取り方法（AI）', null, box);
  }

  return { cfg, setCfg, apiConfigured, loggedIn, openLogin, openRegister, logoutAll, shouldAutoRead, pending, readyForReview, applyItem, readWithApi, readPendingWithConsent, startChatgpt, openImport, importChatgpt, openReview, banners, receiptActions, settingsSection, status, MODES };
})();
