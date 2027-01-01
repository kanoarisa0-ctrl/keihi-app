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
  const CFG_KEY = 'kh_ai_cfg', BATCH_KEY = 'kh_ai_batches', RUN_KEY = 'kh_ai_gpt_run', SHARE_LOG_KEY = 'kh_ai_share_log';
  const GPT_CHUNKS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], GPT_CHUNK_DEFAULT = 3, API_CHUNK = 1; // 1回1枚（中継サーバーの無料枠のCPU時間制限内に収めるため）
  const METHOD_LABEL = { cash: '現金', card: 'クレジットカード', emoney: '電子決済' };
  // device は「AIを使わない」（手入力。端末内OCRは任意の補助で、自動実行は初期設定でオフ）
  const MODES = [['device', '手入力（AIを使わない）'], ['chatgpt', 'ChatGPT Plus（半自動）'], ['api', 'Claude API（自動）']];

  /* ---- 設定（この端末の localStorage。APIキーは保存しない。中継サーバー用のアクセストークンのみ） ---- */
  function cfg() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch (e) { /* 既定値 */ }
    return Object.assign({ mode: 'device', proxyUrl: '', session: null, consentApi: null, consentChatgpt: null, autoOnCapture: true, deviceOcr: false }, c);
  }
  function setCfg(patch) { const c = Object.assign(cfg(), patch); localStorage.setItem(CFG_KEY, JSON.stringify(c)); return c; }
  /* ChatGPT の送り方は「共有で送る」（写真アプリに画像を増やさず ChatGPT へ直接）を基本にする（v2.14.2、2026-12-16 本人指示・K-37）。
     以前の「共有できませんでしたか？」で写真に保存する方式に切り替わっていた端末は、一度だけ共有に戻す（以後は本人の選択を記憶する）。
     1回の枚数は送り方に関係なく1つの値で記憶する（以前は送り方ごとに別。共有の値が無ければ写真の方式の値を引き継ぐ） */
  (function migrateGptVia() {
    try {
      if (typeof localStorage === 'undefined') return;
      const c = cfg(); if (c.gptViaV >= 2) return;
      const patch = { gptViaV: 2 };
      if (c.gptVia === 'photos') patch.gptVia = 'share';
      if (!GPT_CHUNKS.includes(Number(c.gptChunk)) && GPT_CHUNKS.includes(Number(c.gptChunkPhotos))) patch.gptChunk = Number(c.gptChunkPhotos);
      setCfg(patch);
    } catch (e) { /* 設定を読めなくても既定値（共有）で動く */ }
  })();
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  function apiConfigured(c) { c = c || cfg(); return c.mode === 'api' && !!c.proxyUrl && !!c.consentApi; }
  /* 本人確認済み（ログイン中）か。ログインは AI 読み取りを使うときだけ必要で、アプリの通常利用には不要 */
  function loggedIn(c) { c = c || cfg(); return !!(c.session && c.session.token && c.session.expires > Date.now()); }
  function shouldAutoRead() { const c = cfg(); return apiConfigured(c) && loggedIn(c) && c.autoOnCapture && online(); }
  /* 端末内OCR（Tesseract.js）を撮影時に自動で実行するか。精度が低く、直すより手入力の方が早いことが多いため初期設定はオフ */
  const deviceOcrAuto = () => !!cfg().deviceOcr;

  function ctx() {
    const S = Store.st.settings;
    return { categories: (S.expCats || []).map(c => c.name), methods: S.methods || [], currencies: S.currencies || [], today: today() };
  }
  /* AIでまだ読み取っていない（かつ取引に登録されていない）領収書 */
  function pending() {
    const k = SendGuard.index(); // 会社のものは、読み取りの対象に数えない
    return Store.rcs().filter(rc => !rc.txId && !rc.shot && k(rc) !== 'company' && !(rc.ai && rc.ai.at) && ['new', 'review'].includes(Receipts.status(rc)))
      .sort((a, b) => String(a.created || a.id).localeCompare(String(b.created || b.id)));
  }
  /* 手入力で登録済みの取引に付いている、AIでまだ読み取っていない領収書のうち、支払先などが空いているもの（後からAIで補完できる） */
  function fillCandidates() {
    const k = SendGuard.index();
    return Store.rcs().filter(rc => {
      if (!rc.txId || (rc.ai && rc.ai.at) || k(rc) === 'company') return false;
      const t = Store.st.tx.get(rc.txId);
      return !!(t && !t.del && t.kind === 'exp' && (!t.payee || !t.cat || !t.date || !(t.amount > 0)));
    }).sort((a, b) => String(a.created || a.id).localeCompare(String(b.created || b.id)));
  }
  /* 取引の空いている項目だけをAIの結果で埋める案。手入力済みの値は変えず、AIと食い違う場合は知らせるだけ */
  const FILL_KEYS = [['payee', '支払先'], ['date', '利用日'], ['amount', '金額'], ['cat', 'カテゴリー'], ['method', '支払い方法'], ['desc', '内容'], ['time', '時刻'], ['taxRate', '税率']];
  function fillPlan(tx, f, cats, methods) {
    const props = {}, conflicts = [];
    const val = { payee: f.payee, date: f.date, amount: f.amount, cat: f.cat && cats.includes(f.cat) ? f.cat : null, method: METHOD_LABEL[f.method] && methods.includes(METHOD_LABEL[f.method]) ? METHOD_LABEL[f.method] : null, desc: f.desc, time: f.time, taxRate: f.taxRate };
    const emptyV = v => v == null || v === '' || v === 0;
    for (const [k] of FILL_KEYS) {
      const v = val[k]; if (emptyV(v)) continue;
      if (emptyV(tx[k])) { if (k === 'amount' && f.cur && f.cur !== tx.cur) continue; props[k] = v; }
      else if (k === 'amount' && Math.abs(Number(tx.amount) - Number(v)) > 0.009 && (!f.cur || f.cur === tx.cur)) conflicts.push('金額（入力 ' + money(tx.amount, tx.cur) + ' / AI ' + money(v, f.cur || tx.cur) + '）');
      else if (k === 'date' && tx.date !== v) conflicts.push('利用日（入力 ' + fmtDate(tx.date) + ' / AI ' + fmtDate(v) + '）');
      // 修正候補として見せるだけ（手入力の値は変えない）。店名は表記ゆれ（大文字小文字・記号・支店名の有無）を違いとしない
      else if (k === 'payee' && (() => { const n = x => String(x).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); const a = n(tx.payee), b = n(v); return a && b && !a.includes(b) && !b.includes(a); })()) conflicts.push('支払先（入力 ' + tx.payee + ' / AI ' + v + '）');
      else if ((k === 'cat' || k === 'method') && tx[k] !== v) conflicts.push((k === 'cat' ? 'カテゴリー' : '支払い方法') + '（入力 ' + tx[k] + ' / AI ' + v + '）');
    }
    if (f.cur && tx.cur && f.cur !== tx.cur) conflicts.push('通貨（入力 ' + tx.cur + ' / AI ' + f.cur + '）');
    return { props, conflicts };
  }
  /* 読み取りに失敗した結果（経費の書類と判定されなかった・金額も日付も支払先も読めなかった）。「取り込み済み」に数えず、
     修正された回答の取り込み・再読み取り・手入力を受け付ける（2026-12-21〜） */
  const aiFailed = rc => !!(rc && rc.ai && rc.ai.at && AiPrompt.isFailed(rc.ai.isReceipt, rc.ai.fields));
  const liveTxOf = rc => { const t = rc && rc.txId && Store.st.tx.get(rc.txId); return t && !t.del ? t : null; };
  /* AIで読み取り済みで、まだ取引に登録されていない領収書（一括確認の対象） */
  function readyForReview() { return Store.rcs().filter(rc => !rc.txId && !rc.keep && rc.ai && rc.ai.at && !aiFailed(rc)); }
  /* AIで読み取り済みで、登録済みの取引への補完がまだ確認されていない領収書 */
  function readyForFill() { return Store.rcs().filter(rc => rc.txId && rc.ai && rc.ai.at && rc.ai.forFill && !rc.ai.filled && !aiFailed(rc) && !!liveTxOf(rc)); }
  /* 読み取りに失敗し、まだ保存（登録・補完）していない領収書 */
  function failedRcs() { return Store.rcs().filter(rc => !rc.del && !rc.keep && aiFailed(rc) && (!rc.txId || (rc.ai.forFill && !rc.ai.filled && !!liveTxOf(rc)))); }
  /* 再読み取りのため、失敗した結果を外して「未処理」に戻す（結果は aiPrev に残す。画像・取引には触れない） */
  function requeue(ids) {
    let n = 0;
    for (const id of ids || []) {
      const rc = Store.st.rc.get(id);
      if (!rc || rc.del || !aiFailed(rc)) continue;
      const next = Object.assign({}, rc, { aiPrev: rc.ai });
      delete next.ai;
      Store.put('rc', next); n++;
    }
    return n;
  }

  /* ---- 読み取り結果を領収書に保存（既存のOCR結果と同じ形。入力フォームの自動入力にもそのまま使われる） ---- */
  function applyItem(rcId, item, via, meta) {
    const cur = Store.st.rc.get(rcId); if (!cur) return null;
    const at = nowIso();
    const next = Object.assign({}, cur, {
      // forFill: 登録済みの取引に付いた領収書を読み取った（＝空欄の補完が目的）。補完の確認が済むと filled に日時が入る
      // batch・label: ChatGPT の回答を取り込んだバッチと番号。prev: 修正された回答で置き換えた場合の前の結果（1つ前だけ）
      ai: { via, model: (meta && meta.model) || null, at, fields: item.fields, notes: item.notes || null, issues: item.issues || [], isReceipt: item.isReceipt !== false, forFill: !!cur.txId || undefined,
        batch: (meta && meta.batch) || undefined, label: (meta && meta.label) || undefined,
        prev: meta && meta.replace && cur.ai ? { at: cur.ai.at, via: cur.ai.via, fields: cur.ai.fields, notes: cur.ai.notes || null, isReceipt: cur.ai.isReceipt } : undefined },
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
  // ChatGPT へ共有する画像の大きさ。std: 長辺1600px、small: 長辺1280px（共有できない原因が容量の場合に使う）。
  // ChatGPT は受け取った画像を内部で縮小して読む（短辺768px程度）ため、長辺1280〜1600pxなら読み取りに必要な細かさは残る。
  // 標準は読み取り精度を優先して画質を下げない（v2.7.0。共有の失敗は容量ではなく枚数が原因と判明したため）。
  // 「小さめ」だけ、1枚が maxKB を超えるときに画質を minQ まで下げる
  const IMG_SIZES = { std: { side: 1600, q: 0.85 }, small: { side: 1280, q: 0.78, minQ: 0.7, maxKB: 240 } };
  async function imageFor(rc, size) {
    // 外部へ渡す画像はすべてここを通る。個人のものと確かめていない画像は渡さない
    if (!rc || !SendGuard.allowed(rc.id)) throw new Error('個人のものと確かめていないため、外部の AI へ送りません');
    const z = IMG_SIZES[size] || IMG_SIZES.std;
    const blob = Receipts.blobs.get(rc.id) || await Store.imageBlob(rc);
    if (!blob) throw new Error('画像を読み込めません');
    if ((rc.mime || blob.type || '').includes('pdf')) return { blob, mime: 'application/pdf' };
    const c = await Img.toCanvas(blob, z.side);
    return { blob: await canvasToBlob(c, z.q), mime: 'image/jpeg', canvas: c, q: z.q, minQ: z.minQ, maxKB: z.maxKB };
  }
  /* ChatGPT 用: 画像の上に大きく番号（R1…）を書き込んだ「写し」を作る（元の画像は変更しない） */
  async function labeledFile(rc, label, batchId, size) {
    const im = await imageFor(rc, size);
    if (im.mime === 'application/pdf') return SendGuard.track(new File([im.blob], label + '.pdf', { type: 'application/pdf' }), rc.id);
    const src = im.canvas, band = Math.max(70, Math.round(src.width * 0.09));
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height + band;
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, band);
    g.fillStyle = '#000000'; g.font = 'bold ' + Math.round(band * 0.72) + 'px sans-serif'; g.textBaseline = 'middle';
    g.fillText(label, Math.round(band * 0.25), Math.round(band / 2));
    g.font = 'bold ' + Math.round(band * 0.4) + 'px sans-serif'; g.fillStyle = '#333333'; // バッチIDも ChatGPT が読める大きさで（別のバッチの画像の取り違え防止）
    g.fillText(batchId, Math.round(band * 0.25) + g.measureText(label).width * 2.6, Math.round(band / 2));
    g.drawImage(src, 0, band);
    let out = await canvasToBlob(c, im.q);
    if (im.maxKB && out.size > im.maxKB * 1024) { const b2 = await canvasToBlob(c, im.minQ); if (b2.size < out.size) out = b2; }
    return SendGuard.track(new File([out], label + '.jpg', { type: 'image/jpeg' }), rc.id);
  }

  /* ---- Claude API（中継サーバー経由） ---- */
  async function call(path, body) {
    const c = cfg();
    if (!c.proxyUrl) throw new Error('中継サーバーのURLを設定してください');
    const url = c.proxyUrl.replace(/\/+$/, '') + path;
    let res;
    // 海外のローミング回線などで応答が返らない場合でも、読み取り待ちが続かないよう時間で打ち切る（画像は端末に残る）
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), /^\/v1\/(extract|link\/fencing\/read)/.test(path) ? 75000 : 20000) : null;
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
  function openLogin(why) {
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
      const s = Sheet.open({ title: why ? '本人確認' : 'AI読み取りの本人確認', onClose: () => finish(false), body: h('div', { class: 'stack' },
        h('p', { class: 'note', text: why || 'AI読み取りはあなた本人だけが使えるようにしています（アプリの通常の利用にログインは不要です）。' }),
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
          if (!(await confirmDlg('この端末（' + (d.name || '端末') + '）を削除しますか？', { detail: 'この端末のパスキーとログインは使えなくなり、AI 読み取りと同期が止まります。同じパスキーを使うほかの端末（iCloud キーチェーンで共有した iPhone と Mac など）も一緒に止まります。もう一度使うには、登録コードでの登録が必要です。保存データには影響しません。', ok: '削除する', danger: true }))) return;
          try { const j = await call('/v1/auth/revoke', { deviceId: d.id }); draw(j.devices || []); toast('削除しました', 'ok'); } catch (e) { toast(e.message, 'err'); }
        } }))));
    };
    Sheet.open({ title: '登録端末の管理', body: h('div', { class: 'stack' }, h('p', { class: 'note', text: '紛失・買い替えた端末はここで削除してください。削除すると、その端末からの AI 読み取りと同期が止まります（その端末に保存済みのデータは、ここからは消せません）。iCloud キーチェーンで同期されたパスキー（iPhone と Mac）は1台として表示されることがあります。' }), list) });
    try { draw((await call('/v1/auth/devices')).devices || []); } catch (e) { clear(list).append(h('p', { class: 'note warn-note', text: e.message })); }
  }
  async function logoutAll() {
    if (!(await confirmDlg('すべての端末のAI読み取りのログインを解除しますか？', { detail: '保存データには影響しません。次に使うときにもう一度本人確認が必要になります。', ok: '解除する' }))) return;
    // 失敗を「解除しました」と出さない（なくした端末のログインが残っているのに、本人が済んだと思ってしまう。2026-12-31）
    try { await call('/v1/auth/logout-all', {}); }
    catch (e) {
      if (e.code === 'login_required') return toast('この端末の本人確認の期限が切れていたため、ほかの端末は解除していません。本人確認をしてから、もう一度押してください', 'err');
      return toast('ほかの端末のログインは解除していません。' + e.message, 'err'); // この端末のログインは残し、もう一度押せるようにする
    }
    setCfg({ session: null }); toast('ログインを解除しました', 'ok');
  }

  /* 指定した領収書をAPIでまとめて読み取る。失敗しても画像はそのまま（未処理のまま残る） */
  async function readWithApi(rcIds, opts) { const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {}; try { return await readWithApi0(rcIds, opts); } finally { rel(); } } /* 処理中は更新で読み込み直さない */
  async function readWithApi0(rcIds, opts) {
    opts = opts || {};
    const out = { done: 0, failed: 0, notReceipt: 0, errors: [], costUsd: 0, spentUsd: null, budgetUsd: null };
    // 同じ領収書を同時に2回送らない（撮影直後の自動読み取り中に「AI自動読み取り」を押した場合など。二重の費用を防ぐ）
    out.busy = rcIds.filter(id => inflight.has(id)).length;
    const ids = SendGuard.split(rcIds).ok.filter(id => !inflight.has(id)); // 会社のもの・未確認は送らない
    out.held = rcIds.length - out.busy - ids.length;
    if (out.held && !ids.length) out.errors.push('個人のものと確かめていないため送りませんでした');
    ids.forEach(id => inflight.add(id));
    try { await readChunks(ids, opts, out); } finally { ids.forEach(id => inflight.delete(id)); }
    return out;
  }
  const inflight = new Set();
  const isReading = id => inflight.has(id);
  async function readChunks(ids, opts, out) {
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
          if (it) { applyItem(id, it, 'claude', resp); out.done++; if (AiPrompt.isFailed(it.isReceipt, it.fields)) { out.notReceipt++; (out.failedIds = out.failedIds || []).push(id); } }
          else { out.failed++; markErr(id, '読み取り結果がありませんでした'); }
        });
      } catch (e) {
        out.failed += chunk.length; out.errors.push(e.message);
        chunk.forEach(id => markErr(id, e.message));
        if (['budget_exceeded', 'daily_limit', 'login_required', 'locked', 'rate_limited', 'not_configured', 'upstream_auth', 'upstream_billing', 'upstream_rate_limit', 'forbidden_origin'].includes(e.code)) break; // 続けても失敗するので止める（残りは未処理のまま）
      }
    }
  }
  /* ---- カード利用明細を Claude API で読み取る（2026-12-16〜）----
     無料プランの CPU 時間の制限のため1ページずつ送り、結果を1つの明細にまとめる（回答は ChatGPT と同じ形 → 同じ取り込み・照合・重複防止を通る）。
     1ページでも失敗したら何も返さない（読めなかったページの行が抜けたまま照合・新規登録しないため。ChatGPT でも読み取れる） */
  async function readStatement(o) {
    const rel = typeof holdUpdate === 'function' ? holdUpdate() : () => {};
    const out = { ok: false, lines: [], card_last4: null, costUsd: 0, spentUsd: null, budgetUsd: null, overlap: 0, error: null, code: null };
    try {
      if (!o.cleared) { out.error = '送る前の確認が済んでいません'; return out; }
      const jobs = (o.images || []).map(f => ({ img: f })).concat(AiPrompt.splitStatementText(o.text).map(t => ({ text: t })));
      if (!jobs.length) { out.error = '読み取る明細がありません'; return out; }
      const imgPages = [], textLines = [];
      for (let k = 0; k < jobs.length; k++) {
        if (o.onProgress) o.onProgress(k, jobs.length);
        const j = jobs[k], body = { context: { card: o.card || '' } };
        if (j.img) { const c = await Img.toCanvas(j.img, 1600); body.items = [{ label: 'P' + (k + 1), mime: 'image/jpeg', data: await blobToB64(await canvasToBlob(c, 0.85)) }]; }
        else body.text = j.text;
        const resp = await call('/v1/extract-statement', body);
        out.costUsd += resp.costUsd || 0; out.spentUsd = resp.spentUsd; out.budgetUsd = resp.budgetUsd;
        const st = resp.statement || {};
        if (!out.card_last4 && st.card_last4) out.card_last4 = st.card_last4;
        (j.img ? imgPages : textLines).push(Array.isArray(st.lines) ? st.lines : []);
      }
      const m = AiPrompt.mergeStatementPages(imgPages);
      out.lines = m.lines.concat(...textLines); out.overlap = m.overlap; out.ok = true;
      return out;
    } catch (e) { out.error = e.message; out.code = e.code || null; return out; }
    finally { rel(); }
  }

  function markErr(id, msg) { const rc = Store.st.rc.get(id); if (rc) Store.put('rc', Object.assign({}, rc, { aiErr: String(msg || '').slice(0, 200) })); }

  /* 今月の利用額（中継サーバーが数えた額）。上限の8割を超えたら知らせる */
  const spentNote = r => r && r.spentUsd != null && r.budgetUsd ? '。今月の利用額 $' + Number(r.spentUsd).toFixed(3) + '／上限 $' + r.budgetUsd + (r.spentUsd >= r.budgetUsd * 0.8 ? '（上限が近づいています）' : '') : '';
  /* オンライン復帰時などに、本人の確認を取ってから未処理分をまとめて読み取る */
  async function readPendingWithConsent(ids) {
    let list = Array.isArray(ids) ? ids.map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del) : pending();
    if (!list.length) { toast('未処理の領収書はありません'); return; }
    if (!online()) { toast('オフラインです。通信が回復してから読み取れます（画像は端末に保存されています）', 'warn'); return; }
    list = (await SendGuard.clear(list.map(rc => rc.id))).map(id => Store.st.rc.get(id));
    if (!list.length) return;
    if (!loggedIn()) { const ok = await openLogin(); if (!ok) return; }
    const est = AiPrompt.estimate((cfg().lastModel) || 'claude-haiku-5-5');
    const ok = await confirmDlg('未処理の領収書 ' + list.length + ' 件を AI（Claude）で読み取りますか？', {
      detail: '領収書の画像を中継サーバー経由で Anthropic へ送信します。費用の目安: 約' + (est ? Math.max(1, Math.round(est.perReceiptJpy * list.length)) : '?') + '円（月の上限を超える場合は自動で止まります）', ok: '読み取る' });
    if (!ok) return;
    toast('読み取り中…（' + list.length + '件）');
    const r = await readWithApi(list.map(x => x.id), { onProgress: (i, n) => { if (i > 0) toast('読み取り中… ' + i + ' / ' + n + ' 件'); } });
    if (r.done) toast(r.done + '件を読み取りました' + (r.failed ? '（' + r.failed + '件は失敗・画像は保存済み）' : '') + (r.notReceipt ? '（' + r.notReceipt + '件は書類の内容を読み取れませんでした。再読み取り・手入力できます）' : '') + spentNote(r), r.failed || r.notReceipt ? 'warn' : 'ok');
    else toast('読み取れませんでした: ' + (r.errors[0] || '不明なエラー') + '（画像は保存されています）', 'err');
    if (r.done && r.notReceipt === r.done) openFailed(r.failedIds);
    else if (r.done) openReview();
  }

  /* 1枚だけAIで読み取る（入力画面の「AIで読み取る」）。設定がなければ方法を案内する */
  async function readOne(rcId) {
    if (!apiConfigured()) {
      // 未設定はエラーにせず、その場で使える ChatGPT を案内する
      if (await confirmDlg('AI自動読み取り（Claude API）はまだ設定されていません', { detail: 'この領収書は ChatGPT で読み取れます（追加費用なし）。自動読み取りを使うには、設定 → 領収書の読み取り方法 で設定します。', ok: 'ChatGPTで読み取る', cancel: '閉じる' })) await startChatgpt([rcId]);
      return { done: 0 };
    }
    if (!online()) { toast('オフラインです。通信が回復してから読み取れます（画像は保存されています）', 'warn'); return { done: 0 }; }
    if (!(await SendGuard.clear([rcId])).length) return { done: 0 };
    if (!loggedIn()) { const ok = await openLogin(); if (!ok) return { done: 0 }; }
    if (isReading(rcId)) { toast('AIで読み取り中です。結果はこの画面に入力されます'); return { done: 0, busy: true }; }
    toast('AIで読み取っています…');
    const r = await readWithApi([rcId]);
    if (r.done && r.notReceipt) toast('書類の内容を読み取れませんでした。手入力するか、ChatGPT で読み取ってください（画像は保存されています）', 'warn');
    if (!r.done) toast('読み取れませんでした: ' + (r.errors[0] || '不明なエラー') + '（画像は保存されています）', 'err');
    return r;
  }

  /* 未処理の領収書・補完できる登録済みの取引を一覧から選んで、AIでまとめて読み取る */
  function openPicker(opts) {
    opts = opts || {};
    const un = pending(), fl = fillCandidates(), fd = failedRcs(), c = cfg();
    const kd = SendGuard.index(), all = un.concat(fl, fd), okOf = l => l.filter(r => kd(r) === 'ok');
    if (!un.length && !fl.length && !fd.length) { toast('AIで読み取る領収書はありません', 'ok'); return; }
    const sel = new Set(okOf(un.concat(fl)).filter(r => !opts.ids || opts.ids.includes(r.id)).map(r => r.id)); // 個人のものと確かめた画像だけを、はじめから選ぶ
    const countEl = h('span'), gptEl = h('span');
    const est = AiPrompt.estimate(c.lastModel || 'claude-haiku-5-5');
    const costEl = h('p', { class: 'note', id: 'ai-pick-cost' }), newEl = h('p', { class: 'note warn-note', id: 'ai-pick-new' });
    const nCom = Store.rcs().filter(rc => !rc.keep && !(rc.ai && rc.ai.at) && kd(rc) === 'company').length;
    const upd = () => {
      const n = sel.size;
      countEl.textContent = 'Claudeで読み取る（' + n + '枚）';
      const k = gptChunk(), times = Math.ceil(n / k);
      gptEl.textContent = 'ChatGPTで読み取る（' + n + '枚' + (times > 1 ? '・' + k + '枚ずつ' + times + '回に分けて' : '') + '）';
      costEl.textContent = '';
      if (est && n) costEl.textContent += ' Claude の費用の目安: 約' + Math.max(1, Math.round(est.perReceiptJpy * n)) + '円（月の上限を超える分は自動で止まります）';
      claudeBtn.disabled = gptBtn.disabled = !n;
      const nu = all.filter(r => sel.has(r.id) && kd(r) !== 'ok').length; newEl.textContent = nu ? '選んだうちの ' + nu + '枚には「個人のもの」の印が付きます。' : '';
    };
    const row = (rc, t) => kd(rc) === 'company' ? null : h('label', { class: 'pick-row', 'data-rc': rc.id },
      h('input', { type: 'checkbox', class: 'ai-pick-chk', checked: sel.has(rc.id), onchange: e => { if (e.target.checked) sel.add(rc.id); else sel.delete(rc.id); upd(); } }),
      Receipts.thumb(rc),
      h('span', { class: 'tx-main' },
        h('span', { class: 'tx-payee', text: t ? (t.payee || '支払先なし') + (t.amount > 0 ? ' ' + money(t.amount, t.cur) : '') : '未登録の領収書' }), kd(rc) === 'ok' ? pill('個人のもの', 'ok') : pill('未確認', 'warn'),
        h('span', { class: 'tx-sub', text: (t ? '登録済み ' + (t.date ? fmtDate(t.date) : '') + '・空欄を補完' : '撮影 ' + fmtDate(localDate(rc.created || nowIso()))) + (rc.aiErr ? ' · 前回の読み取り失敗: ' + rc.aiErr : '') })));
    const listBox = h('div', { class: 'stack', id: 'ai-picker' });
    const draw = () => {
      clear(listBox);
      if (un.length) listBox.append(h('h3', { class: 'sub', text: '未処理（未登録）' + un.length + '件' }), h('div', { class: 'pick-list' }, un.map(rc => row(rc, null))));
      if (fl.length) listBox.append(h('h3', { class: 'sub', text: '登録済み・支払先などが空欄 ' + fl.length + '件（手入力済みの項目は変えません）' }), h('div', { class: 'pick-list' }, fl.map(rc => row(rc, Store.st.tx.get(rc.txId)))));
      if (fd.length) listBox.append(h('h3', { class: 'sub', id: 'ai-pick-failed', text: '前回の読み取りに失敗 ' + fd.length + '件（選ぶと読み取り直します）' }), h('div', { class: 'pick-list' }, fd.map(rc => row(rc, rc.txId ? Store.st.tx.get(rc.txId) : null))));
    };
    const claudeBtn = btn('', { cls: 'primary big', id: 'ai-pick-claude', icon: 'spark', onclick: async () => {
      if (!apiConfigured()) { if (await confirmDlg('Claude API はまだ設定されていません', { detail: '設定画面で中継サーバーのURLと送信への同意を設定すると使えます。今は「ChatGPTに送る」も使えます。', ok: '設定を開く' })) { s.close(); location.hash = 'config'; } return; }
      s.close(); SendGuard.mark([...sel], 'personal'); requeue([...sel]); await readPendingWithConsent([...sel]);
    } });
    claudeBtn.append(countEl);
    const gptBtn = btn('', { cls: 'big', id: 'ai-pick-gpt', onclick: () => { s.close(); SendGuard.mark([...sel], 'personal'); startRun([...sel]); } });
    gptBtn.append(gptEl);
    const body = h('div', { class: 'stack' },
      h('p', { class: 'note', text: '読み取る領収書を選んでください。画像はあなたが選んだ方法でだけ送信されます。' }),
      h('p', { class: 'note warn-note', id: 'ai-pick-warn', text: '「未確認」の画像は、はじめは選ばれていません。会社へ請求する領収書や、会社名・取引先・同僚の名前が写った画像は選ばないでください。' }),
      h('div', { class: 'btn-row' },
        btn('個人のものをすべて選択', { cls: 'sm', id: 'ai-pick-all', onclick: () => { okOf(all).forEach(r => sel.add(r.id)); draw(); upd(); } }),
        btn('選択を解除', { cls: 'sm', id: 'ai-pick-none', onclick: () => { sel.clear(); draw(); upd(); } })),
      listBox, nCom ? h('p', { class: 'note', id: 'ai-pick-company', text: '会社の領収書 ' + nCom + '枚は、ここに出ません（送りません）。印は領収書の「画像」の画面で変えられます。' }) : null, newEl, costEl);
    const s = Sheet.open({ title: 'AIでまとめて読み取る', body, footer: h('div', { class: 'btn-row' }, gptBtn, claudeBtn), wide: true });
    draw(); upd();
  }

  /* ---- ChatGPT Plus（半自動） ---- */
  function batches() { try { return JSON.parse(localStorage.getItem(BATCH_KEY) || '[]'); } catch (e) { return []; } }
  // 取り込みが済んでいないバッチは件数に関係なく残す（消すと回答を取り込めなくなる）。済んだものは直近50件だけ残す
  function saveBatches(list) { const n = list.length; localStorage.setItem(BATCH_KEY, JSON.stringify(list.filter((b, i) => !b.imported || i >= n - 50))); }
  // 回答待ちのバッチ（一括読み取り中のものは日数で切らない。海外遠征中に数日空いても続きから取り込めるように）
  // 一括読み取りでまだ送っていない回（先に準備した次の回）は、回答待ちに数えない
  const openBatch = () => batches().filter(b => !b.imported && !b.discarded && !(b.run && !b.sent) && (b.run || Date.now() - Date.parse(b.created) < 3 * 86400000)).pop() || null;
  function newBatchId() { const d = today().replace(/-/g, '').slice(2); return 'K' + d + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(); }
  // 送り方: share＝共有メニューで ChatGPT へ直接（少ない枚数向け）／photos＝番号付き画像を写真に保存し、ChatGPT 側で添付（大量向け。共有メニューの枚数制限を受けない）
  const gptVia = () => cfg().gptVia === 'photos' ? 'photos' : 'share';
  const CHUNK_KEY = () => 'gptChunk';
  const gptChunk = () => { const v = Number(cfg().gptChunk); return GPT_CHUNKS.includes(v) ? v : GPT_CHUNK_DEFAULT; };
  const AHEAD_MAX = 50; // 写真に保存する方式で、一度にまとめて保存する最大枚数（端末のメモリを使いすぎないため）
  const redrawBanner = () => { if (typeof drawBanner === 'function') drawBanner(); };

  async function ensureGptConsent() {
    if (cfg().consentChatgpt) return true;
    const ok = await confirmDlg('領収書の画像を ChatGPT に送って読み取りますか？', { detail: 'あなた自身の操作で、画像を ChatGPT（OpenAI）に共有します。ChatGPT の設定「データコントロール → すべての人のためにモデルを改善する」をオフにしておくことをおすすめします。', ok: '同意して進む' });
    if (ok) setCfg({ consentChatgpt: nowIso() });
    return ok;
  }

  /* 1枚（入力画面から）の ChatGPT 読み取り。複数枚は一括読み取り（startRun）で小分けにして送る */
  async function startChatgpt(rcIds) {
    if (!rcIds || rcIds.length !== 1) return startRun(rcIds);
    if (!(await ensureGptConsent())) return;
    if (!(await SendGuard.clear(rcIds)).length) return;
    requeue(rcIds);
    const ids = rcIds;
    const batchId = newBatchId(), labels = ids.map((_, i) => 'R' + (i + 1));
    toast('ChatGPT 用の画像を準備しています…');
    const files = [];
    for (let i = 0; i < ids.length; i++) {
      try { files.push(await labeledFile(Store.st.rc.get(ids[i]), labels[i], batchId)); }
      catch (e) { toast('画像を準備できませんでした（' + e.message + '）', 'err'); return; }
    }
    const prompt = AiPrompt.chatgptPrompt(Object.assign({ batchId, labels }, ctx()));
    const fill = ids.filter(id => { const rc = Store.st.rc.get(id); return rc && rc.txId; });
    const list = batches(); list.push({ id: batchId, created: nowIso(), items: ids.map((id, i) => ({ label: labels[i], rcId: id })), fill: fill.length ? fill : undefined, imported: false }); saveBatches(list);
    redrawBanner();
    openSendSheet({ batchId, files, prompt, count: ids.length, more: 0, rcIds: ids });
  }

  /* ---- ChatGPT 一括読み取り（枚数の上限なし。選んだ領収書を少しずつのバッチに分けて順番に送る）----
     進行状況は localStorage（kh_ai_gpt_run）に保存し、アプリを閉じても続きから再開できる。
     各バッチは従来どおり ID と番号（R1…）で元の領収書に対応づける。状態は毎回領収書の実データから数えるので、
     手入力で登録した分・削除した分も二重に送ったり数え漏らしたりしない */
  function getRun() { try { const r = JSON.parse(localStorage.getItem(RUN_KEY) || 'null'); return r && Array.isArray(r.rcIds) ? r : null; } catch (e) { return null; } }
  function saveRun(r) { if (r) localStorage.setItem(RUN_KEY, JSON.stringify(r)); else localStorage.removeItem(RUN_KEY); }
  const runBatches = run => batches().filter(b => b.run === run.id);
  // 回答待ちのバッチ（作った順）。写真に保存する方式では、先の回の分もまとめて作って保存するため複数になる
  const openBatches = run => runBatches(run).filter(b => !b.imported && !b.discarded);
  const currentBatch = run => openBatches(run)[0] || null;
  /* 「回答待ち」に数えるか。共有で送る方式に戻した後は、写真に保存しただけの回は「送信待ち」に数え、共有で送り直せるようにする
     （バッチの番号はそのまま。写真から添付して送った回答もそのまま取り込める） */
  const photoSaved = b => !!b.sent && !!b.via && b.via !== 'share';
  const sentNow = b => !!b.sent && !(gptVia() === 'share' && photoSaved(b));
  function runState(run) {
    const st = { total: run.rcIds.length, held: [], queued: [], waiting: [], read: [], registered: [], gone: [], skipped: [] };
    const open = openBatches(run), cur = open[0] || null, where = new Map();
    for (const b of open) for (const x of b.items) if (!where.has(x.rcId)) where.set(x.rcId, b);
    const fill = new Set(run.fill || []), k = SendGuard.index();
    for (const id of run.rcIds) {
      const rc = Store.st.rc.get(id);
      const tx = rc && rc.txId && Store.st.tx.get(rc.txId);
      if (!rc || rc.del || (fill.has(id) && (!tx || tx.del))) st.gone.push(id);
      else if (fill.has(id) ? !!(rc.ai && rc.ai.filled) : !!rc.txId) st.registered.push(id);
      else if (aiFailed(rc)) st.skipped.push(id); // 読み取り失敗（未登録の件数には数えない。再読み取り・修正された回答の取り込みができる）
      else if (rc.ai && rc.ai.at) st.read.push(id);
      else if (where.has(id) && sentNow(where.get(id))) st.waiting.push(id);
      else if (k(rc) !== 'ok') st.held.push(id); // 会社のもの・未確認。送らない
      else st.queued.push(id);
    }
    st.remaining = st.total - st.registered.length - st.gone.length - st.skipped.length - st.held.length;
    st.cur = cur; st.open = open;
    st.free = st.queued.filter(id => !where.has(id)); // どのバッチにもまだ入っていない領収書
    // バッチの領収書がすべて別の方法で登録・削除された場合は、そのバッチを片付けて次へ進めるようにする
    const live = new Set(st.queued.concat(st.waiting));
    const dead = open.filter(b => !b.items.some(x => live.has(x.rcId) && where.get(x.rcId) === b));
    if (dead.length) {
      const ids = new Set(dead.map(b => b.id));
      saveBatches(batches().map(b => ids.has(b.id) ? Object.assign(b, { discarded: nowIso() }) : b));
      return runState(run);
    }
    return st;
  }
  async function startRun(rcIds) {
    if (!(await ensureGptConsent())) return;
    const want = rcIds || pending().map(r => r.id);
    if (!want.length && !getRun()) { toast('未処理の領収書はありません'); return; }
    const ids = await SendGuard.clear(want);
    if (!ids.length && want.length) return;
    requeue(ids); // 読み取りに失敗した領収書を選んだ場合は、送信待ちに戻して読み取り直す
    let run = getRun();
    if (run) { // 実行中の一括読み取りがあれば、新しく選んだ分を後ろに加える（同じ領収書は重ねない）
      const have = new Set(run.rcIds);
      for (const id of ids) if (!have.has(id)) { run.rcIds.push(id); const rc = Store.st.rc.get(id); if (rc && rc.txId) run.fill.push(id); }
      saveRun(run);
    } else {
      if (!ids.length) { toast('未処理の領収書はありません'); return; }
      run = { id: 'run_' + Date.now().toString(36), created: nowIso(), rcIds: ids.slice(), fill: ids.filter(id => { const rc = Store.st.rc.get(id); return rc && rc.txId; }) };
      saveRun(run);
    }
    redrawBanner();
    openGptRun();
  }
  /* まだ共有・保存していないバッチを取り消す（その領収書は送信待ちに戻る）。共有・保存済みのバッチは残し、後から回答を取り込めるようにする */
  function discardUnsent(run, alsoId) {
    const ids = new Set(openBatches(run).filter(b => !b.sent || b.id === alsoId).map(b => b.id));
    if (!ids.size) return;
    saveBatches(batches().map(b => ids.has(b.id) ? Object.assign(b, { discarded: nowIso() }) : b));
    ids.forEach(id => runFiles.delete(id));
  }
  /* ChatGPT から戻ったときの自動再開（v2.14.2）。送った直後に印を付け、アプリに戻った（または iPhone がアプリを閉じていて起動し直した）ときに
     一括読み取りの画面を自動で開く。「続ける」を押す・画面を探す手間を省く。入力画面などを開いている間は開かない（印は残し、次に戻ったときに開く） */
  const RETURN_KEY = 'kh_ai_gpt_return', RETURN_TTL = 6 * 3600000;
  function expectReturn(batchId) { try { localStorage.setItem(RETURN_KEY, JSON.stringify({ batch: batchId, at: Date.now() })); } catch (e) { /* 保存できなくても続行 */ } }
  const clearReturn = () => { try { localStorage.removeItem(RETURN_KEY); } catch (e) { /* 無視 */ } };
  function resumeRun() {
    let r = null; try { r = JSON.parse(localStorage.getItem(RETURN_KEY) || 'null'); } catch (e) { /* 壊れた印は消す */ }
    if (!r) return false;
    const run = getRun();
    if (!run || !(Date.now() - r.at < RETURN_TTL)) { clearReturn(); return false; }
    if (runSheet) { clearReturn(); return false; } // すでに画面が出ている
    if ((typeof Sheet !== 'undefined' && Sheet.stack.length) || document.querySelector('.dlg-wrap')) return false;
    clearReturn(); openGptRun();
    return true;
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(resumeRun, 400); });
  /* 送る準備ができた後に「会社のもの」「未確認」になった画像の写しを捨て、まだ送っていない回は作り直す */
  function dropHeld() {
    const k = SendGuard.index(), bad = b => b.items.some(x => k(Store.st.rc.get(x.rcId)) !== 'ok'), list = batches(); let n = 0;
    for (const b of list) if (!b.imported && !b.discarded && bad(b)) { runFiles.delete(b.id); if (b.run && !b.sent) { b.discarded = nowIso(); n++; } }
    if (n) saveBatches(list);
  }
  function endRun() {
    const run = getRun(); if (!run) return;
    discardUnsent(run);
    saveRun(null); runFiles.clear(); clearReturn(); waitingBatches(); redrawBanner();
  }
  function markSent(batchIds, how) {
    const ids = new Set([].concat(batchIds));
    let changed = false;
    const via = how || 'share';
    // 写真に保存した回を、あとから共有で送った場合も「共有済み」に改める（共有で送る方式に戻したとき）
    saveBatches(batches().map(b => { if (ids.has(b.id) && (!b.sent || (via === 'share' && b.via && b.via !== 'share'))) { changed = true; return Object.assign(b, { sent: b.sent || nowIso(), via }); } return b; }));
    if (changed) redrawBanner();
  }

  /* ---- 回答待ちのバッチの管理（v2.11.0）----
     バッチの状態は「バッチの印（取り込み済み・破棄）」だけでなく、毎回、元の領収書の実データから判定する。
     別の端末（同期）・手入力・別のバッチで読み取りや登録が済んだ領収書は、回答待ちに数えない。
     回答待ちの領収書が1枚も無くなったバッチは自動で片付ける（バッチの印だけ。領収書・取引には触れない） */
  /* 画像1枚ごとの状態（2026-12-21〜 保存済み・取り込み済み（未保存）・読み取り失敗を区別する） */
  function itemState(b, x) {
    const rc = Store.st.rc.get(x.rcId);
    if (!rc || rc.del) return 'gone';
    const fill = (b.fill || []).includes(x.rcId), tx = rc.txId && Store.st.tx.get(rc.txId);
    if (fill) { if (!tx || tx.del) return 'gone'; if (rc.ai && rc.ai.filled) return 'registered'; }
    else if (rc.txId) return 'registered';
    const answered = (b.doneLabels || []).includes(x.label) || !!(rc.ai && rc.ai.at && rc.ai.at >= (b.created || ''));
    if (answered) return aiFailed(rc) ? 'failed' : 'read';
    if (rc.keep) return 'kept';
    if (b.imported) return 'resent'; // 回答に無かった番号（一括読み取りでは次の回で送り直す）・再読み取りに回した画像
    return 'waiting';
  }
  const ITEM_LABEL = { waiting: '回答待ち', read: '取り込み済み・未保存', failed: '読み取り失敗', registered: '保存済み', gone: '削除済み', kept: '保管のみ', resent: '送り直し' };
  function batchInfo(b) {
    const items = b.items.map(x => Object.assign({}, x, { state: itemState(b, x) }));
    return Object.assign({}, b, { kind: 'receipt', items, live: items.filter(x => x.state === 'waiting') });
  }
  /* 回答待ちのバッチ（領収書）。一括読み取りでまだ送っていない回は「送信待ち」なので含めない */
  function waitingBatches() {
    const run = getRun(), list = batches(), out = [], resolved = [];
    for (const b of list) {
      if (b.imported || b.discarded) continue;
      if (b.run && run && b.run === run.id && !sentNow(b)) continue;
      const bi = batchInfo(b);
      if (!bi.live.length) resolved.push(b.id); else out.push(bi);
    }
    if (resolved.length) { const ids = new Set(resolved); saveBatches(list.map(b => ids.has(b.id) ? Object.assign(b, { discarded: nowIso(), resolved: true }) : b)); }
    return out;
  }
  /* 破棄: バッチの印だけを変える。元の領収書の画像・登録済みの取引は削除しない（未処理の領収書は「未処理」に残る） */
  function discardBatches(ids) {
    const set = new Set(ids); let n = 0;
    saveBatches(batches().map(b => { if (set.has(b.id) && !b.imported && !b.discarded) { n++; runFiles.delete(b.id); return Object.assign(b, { discarded: nowIso(), by: 'user' }); } return b; }));
    redrawBanner();
    return n;
  }
  /* 再送: 回答待ちの領収書だけで新しい依頼を作り直す（古いバッチは破棄。番号が変わるので古い回答は取り込まない） */
  async function resendBatches(ids) {
    const set = new Set(ids), rcIds = [];
    for (const b of waitingBatches()) if (set.has(b.id)) for (const x of b.live) if (!rcIds.includes(x.rcId)) rcIds.push(x.rcId);
    if (!rcIds.length) { toast('再送する領収書がありません'); return false; }
    discardBatches(ids);
    requeue(rcIds);
    const run = getRun();
    if (run) { // 一括読み取りの途中なら、その領収書は送信待ちに戻り、次の回で送られる
      const have = new Set(run.rcIds); for (const id of rcIds) if (!have.has(id)) run.rcIds.push(id); saveRun(run); openGptRun(); return true;
    }
    if (rcIds.length === 1) await startChatgpt(rcIds); else await startRun(rcIds);
    return true;
  }

  /* 共有の記録（ChatGPT が共有先に出ない原因が「枚数」か「容量」か「指示文の同時共有」かを実機で切り分けるため）。この端末にだけ保存 */
  function shareLog() { try { return JSON.parse(localStorage.getItem(SHARE_LOG_KEY) || '[]'); } catch (e) { return []; } }
  function addShareLog(e) { const l = shareLog(); l.push(Object.assign({ at: nowIso() }, e)); localStorage.setItem(SHARE_LOG_KEY, JSON.stringify(l.slice(-30))); }
  function markLastShare(reason) { const l = shareLog(); if (l.length) { l[l.length - 1].reason = reason; localStorage.setItem(SHARE_LOG_KEY, JSON.stringify(l)); } }
  const mb = n => n < 104858 ? Math.max(1, Math.round(n / 1024)) + 'KB' : (n / 1048576).toFixed(1) + 'MB';
  /* 記録から原因を推定する（純粋な関数）。ng = 「ChatGPT が共有先に表示されなかった」と本人が答えた共有 */
  function shareDiag(log) {
    log = log || shareLog();
    // 写真に保存した記録（mode: 'save'）は ChatGPT への共有ではないので数えない（数えると「共有できた枚数」が大きく出る）
    const ok = log.filter(e => e.mode !== 'save' && (e.result === 'ok' || e.reason === 'sent-anyway')), ng = log.filter(e => e.reason === 'not-listed');
    const maxN = ok.reduce((m, e) => Math.max(m, e.n), 0), maxB = ok.reduce((m, e) => Math.max(m, e.bytes), 0);
    const out = { ok: ok.length, ng: ng.length, maxN, maxB, cause: null, lines: [] };
    if (ok.length) out.lines.push('共有できた最大: ' + maxN + '枚・最大 ' + mb(maxB));
    if (ng.length) out.lines.push('ChatGPT が表示されなかった: ' + ng.map(e => e.n + '枚・' + mb(e.bytes) + (e.text ? '' : '（画像のみ）')).join(' / '));
    if (ng.some(e => e.n > maxN && e.bytes <= maxB)) out.cause = 'count';
    else if (ng.some(e => e.n <= maxN && e.bytes > maxB)) out.cause = 'size';
    else if (ng.some(e => e.text) && ok.some(e => !e.text && e.n >= Math.min(...ng.map(x => x.n)))) out.cause = 'text';
    out.lines.push(out.cause === 'count' ? '判定: 容量が小さくても枚数が多いと表示されません → 原因は「枚数」の可能性が高いです。1回の枚数を ' + Math.max(1, maxN) + '枚以下にしてください。'
      : out.cause === 'size' ? '判定: 同じ枚数でも容量が大きいと表示されません → 原因は「画像の容量」の可能性が高いです。「画像の大きさ: 小さめ」をお使いください。'
      : out.cause === 'text' ? '判定: 指示文を一緒に共有すると表示されない可能性があります。「画像だけ共有」をお使いください。'
      : '判定: まだ記録が足りません。共有できなかったときに「ChatGPTが表示されなかった」と答えると、枚数・容量のどちらが原因か判定できます。');
    return out;
  }

  const runFiles = new Map(); // バッチID → { files, size, bytes, prompt }（画像の写しはメモリ上だけ。再起動後は同じ番号で作り直す）
  let preparing = null, runSheet = null;
  async function prepareFiles(b) {
    const size = cfg().gptSize === 'small' ? 'small' : 'std';
    const k = SendGuard.index(), items = b.items.filter(x => { const rc = Store.st.rc.get(x.rcId); return rc && !rc.del && k(rc) === 'ok'; });
    const files = [];
    for (const it of items) files.push(await labeledFile(Store.st.rc.get(it.rcId), it.label, b.id, size));
    const prompt = AiPrompt.chatgptPrompt(Object.assign({ batchId: b.id, labels: items.map(x => x.label) }, ctx()));
    const v = { files, size, bytes: files.reduce((s, f) => s + f.size, 0), prompt };
    runFiles.set(b.id, v);
    return v;
  }
  const wantSize = () => cfg().gptSize === 'small' ? 'small' : 'std';
  /* 送るバッチを作り、画像の写しを用意する。共有の方式は1回分、写真に保存する方式は先の回の分も（最大 AHEAD_MAX 枚）まとめて */
  function needsPrep(run) {
    const st = runState(run), photos = gptVia() === 'photos';
    const stale = b => { const f = runFiles.get(b.id); return !f || f.size !== wantSize(); };
    // 共有の方式では、今の回を送ったら次の回の画像も先に用意しておく（回答を取り込んだらすぐ「ChatGPTに送る」を押せるように。v2.14.2）
    if (!photos) return (!st.cur && st.free.length > 0) || (st.cur && stale(st.cur)) || (st.cur && sentNow(st.cur) && ((st.open.length === 1 && st.free.length > 0) || (st.open[1] && stale(st.open[1]))));
    const unsent = st.open.filter(b => !b.sent);
    return (st.free.length > 0 && unsent.reduce((n, b) => n + b.items.length, 0) < AHEAD_MAX) || unsent.some(stale);
  }
  async function prepare(run, only) {
    // 準備中に送り方・枚数が変わった場合は、今の準備が終わってから新しい条件でもう一度準備する
    if (preparing) return preparing.then(() => { const r = getRun(); return r && (only || needsPrep(r)) ? prepare(r, only) : null; });
    preparing = (async () => {
      try {
        const st = runState(run), photos = gptVia() === 'photos', k = gptChunk();
        const free = st.free.slice(), list = batches(), made = [];
        const rf = new Set(run.fill || []);
        const make = () => { const ids = free.splice(0, k), fill = ids.filter(id => rf.has(id)); const b = { id: newBatchId(), created: nowIso(), run: run.id, items: ids.map((id, i) => ({ label: 'R' + (i + 1), rcId: id })), fill: fill.length ? fill : undefined, imported: false }; list.push(b); made.push(b); };
        if (!only) {
          if (!photos) { if ((!st.cur || (sentNow(st.cur) && st.open.length === 1)) && free.length) make(); }
          else { let n = st.open.filter(b => !b.sent).reduce((m, b) => m + b.items.length, 0); while (free.length && n < AHEAD_MAX) { n += Math.min(k, free.length); make(); } }
          if (made.length) saveBatches(list);
        }
        const open = openBatches(run);
        const targets = only ? open.filter(b => b.id === only) : photos ? open.filter(b => !b.sent) : open.slice(0, open[0] && sentNow(open[0]) ? 2 : 1);
        for (const b of targets) { const have = runFiles.get(b.id); if (!have || have.size !== wantSize()) await prepareFiles(b); }
      } catch (e) { toast('画像を準備できませんでした（' + e.message + '）', 'err'); }
      finally { preparing = null; }
    })();
    return preparing;
  }
  /* 今のバッチを取り消し、その領収書を送信待ちに戻す（ChatGPT が共有先に出ないときに、より少ない枚数で分け直す） */
  function resplit(run, fewer) {
    const cur = currentBatch(run); if (!cur) return;
    discardUnsent(run, cur.id);
    if (fewer) { const n = cur.items.length, next = n <= 3 ? n - 1 : Math.floor(n / 2); setCfg({ [CHUNK_KEY()]: GPT_CHUNKS.filter(v => v <= Math.max(1, next)).pop() || 1 }); }
  }

  function openGptRun() {
    const run0 = getRun();
    if (!run0) { toast('進行中の一括読み取りはありません'); return; }
    if (runSheet) { const old = runSheet; runSheet = null; old.close(); }
    const box = h('div', { class: 'stack', id: 'gpt-run' });
    const footer = h('div', { class: 'btn-row' }, btn('一括読み取りを終了', { cls: 'sm', id: 'gpt-run-end', onclick: async () => {
      const st = runState(getRun() || run0);
      if (st.remaining > 0 && !(await confirmDlg('一括読み取りを終了しますか？', { detail: 'まだ登録していない ' + st.remaining + '枚は「未処理」に残ります（画像は消えません）。あとで続きから選び直せます。', ok: '終了する' }))) return;
      endRun(); s.close();
    } }));
    const s = Sheet.open({ title: 'ChatGPTでまとめて読み取る', body: box, footer, wide: true, onClose: () => { if (runSheet === s) runSheet = null; redrawBanner(); } });
    runSheet = s;
    const draw = () => {
      if (runSheet !== s) return;
      const run = getRun(); if (!run) { s.close(); return; }
      dropHeld();
      const st = runState(run);
      clear(box);
      const stat = (k, l, v, cls) => h('div', { class: 'prog-item' + (cls ? ' ' + cls : ''), 'data-k': k }, h('b', { text: String(v) }), h('span', { text: l }));
      box.append(h('div', { class: 'prog-grid', id: 'gpt-prog' },
        stat('total', '全体', st.total), stat('queued', '送信待ち', st.queued.length), stat('waiting', '回答待ち', st.waiting.length),
        stat('read', '確認待ち', st.read.length), stat('registered', '登録済み', st.registered.length), stat('remaining', '未登録', st.remaining, 'em')));
      if (st.skipped.length || st.gone.length) box.append(h('p', { class: 'note', id: 'gpt-skipped', text: (st.skipped.length ? '読み取り失敗: ' + st.skipped.length + '枚（取り込み済みには数えません。修正された回答の取り込み・再読み取りができます） ' : '') + (st.gone.length ? '削除済み: ' + st.gone.length + '枚' : '') }));
      // 経費の書類ではない画像は「保管のみ」にすると、未処理の件数から外れる（画像は残す。領収書の一覧から戻せる）
      const notKept = st.skipped.filter(id => { const rc = Store.st.rc.get(id); return rc && !rc.keep && !rc.txId; });
      if (st.skipped.length) box.append(h('div', { class: 'btn-row', id: 'gpt-failed-acts' },
        btn('もう一度読み取る（' + st.skipped.length + '枚）', { cls: 'sm', id: 'gpt-retry-failed', onclick: () => { const n = requeue(st.skipped); toast(n + '枚を送信待ちに戻しました', 'ok'); draw(); kick(); } }),
        btn('修正された回答を取り込む', { cls: 'sm', id: 'gpt-import-fixed', onclick: () => { s.close(); openImport(); } }),
        notKept.length ? h('button', { type: 'button', class: 'btn sm', id: 'gpt-keep', text: notKept.length + '枚を「保管のみ」にする', onclick: () => {
          notKept.forEach(id => { const rc = Store.st.rc.get(id); if (rc && !rc.del && !rc.txId) Store.put('rc', Object.assign({}, rc, { keep: nowIso() })); });
          toast(notKept.length + '枚を「保管のみ」にしました', 'ok'); draw();
        } }) : null));
      const unk = SendGuard.split(st.held).unknown;
      if (st.held.length) box.append(h('p', { class: 'note warn-note', id: 'gpt-held', text: '送らない画像: ' + st.held.length + '枚（会社のもの ' + (st.held.length - unk.length) + '枚・未確認 ' + unk.length + '枚）' }),
        unk.length ? btn('未確認の画像を確かめる（' + unk.length + '枚）', { cls: 'sm', id: 'gpt-held-ask', onclick: async () => { await SendGuard.clear(unk); draw(); kick(); } }) : null);
      if (st.remaining === 0 && unk.length) return; // 確かめるまで終わりにしない
      if (st.remaining === 0) {
        box.append(h('p', { class: 'ok-note', id: 'gpt-run-done', text: 'すべての領収書の読み取りと登録が終わりました。' + (st.skipped.length ? '（読み取りに失敗した ' + st.skipped.length + '枚は「読み取り失敗」から読み取り直せます）' : '') }));
        endRun();
        footer.querySelector('#gpt-run-end').textContent = '閉じる';
        return;
      }
      // 1回に送る枚数と画像の大きさ（端末に保存。次のバッチから使う）
      const chunkSeg = seg('gpt-chunk', GPT_CHUNKS.map(v => [String(v), v + '枚']), String(gptChunk()), v => {
        setCfg({ [CHUNK_KEY()]: Number(v) });
        discardUnsent(run); // まだ共有・保存していない分を、新しい枚数で作り直す
        draw(); kick();
      });
      const viaSeg = seg('gpt-via', [['share', '共有で送る'], ['photos', '写真に保存して添付']], gptVia(), v => { setCfg({ gptVia: v }); discardUnsent(run); draw(); kick(); });
      const photos = gptVia() === 'photos';
      const sizeSeg = seg('gpt-size', [['std', '標準'], ['small', '小さめ']], cfg().gptSize === 'small' ? 'small' : 'std', v => { setCfg({ gptSize: v }); draw(); kick(); });
      const opts = (h('div', { class: 'run-opts', id: 'gpt-opts' },
        h('div', {}, h('span', { class: 'lbl', text: '送り方' }), viaSeg),
        h('div', {}, h('span', { class: 'lbl', text: photos ? 'ChatGPT で1回に添付する枚数' : '1回に送る枚数' }), chunkSeg),
        h('div', {}, h('span', { class: 'lbl', text: '画像の大きさ' }), sizeSeg),
        h('p', { class: 'note', text: photos ? '番号付きの画像を写真に保存し、ChatGPT の「＋ → 写真」から添付します（写真アプリに画像が増えます。直接共有できないときの代わりの方法です。先の回の分も最大' + AHEAD_MAX + '枚まとめて保存）。' : '画像は写真アプリに保存せず、ChatGPT に直接共有します（この送り方と枚数は記憶され、次の回も同じ方法で進みます）。共有先に ChatGPT が出ないときは枚数を減らしてください。' })));
      // 操作ボタンを画面の上の方に置くため、設定は進捗と操作の下に表示する
      const cur = st.cur;
      if (cur && photos) box.append(photoBox(run, st, cur));
      else if (cur) {
        const f = runFiles.get(cur.id);
        const labels = cur.items.map(x => x.label);
        const shared = cur.sent && !photoSaved(cur); // 写真に保存しただけの回は、共有で送る方式ではまだ送っていない扱い
        const batchBox = h('div', { class: 'card stack', id: 'gpt-batch', 'data-batch': cur.id },
          h('p', { id: 'gpt-batch-info', text: 'バッチ ' + cur.id + '（' + labels[0] + (labels.length > 1 ? '〜' + labels[labels.length - 1] : '') + '・' + cur.items.length + '枚' + (f ? '・' + mb(f.bytes) : '') + '）' + (shared ? ' — 共有済み・回答待ち' : cur.sent ? ' — 写真に保存済み（共有で送れます）' : '') }));
        if (!f) batchBox.append(h('p', { class: 'note', id: 'gpt-preparing', text: '画像を準備しています…' }));
        else {
          const shareText = cfg().gptShareText !== false;
          const canShareFiles = typeof navigator !== 'undefined' && navigator.canShare && (() => { try { return navigator.canShare({ files: f.files }); } catch (e) { return false; } })();
          const copyPrompt = () => navigator.clipboard ? navigator.clipboard.writeText(f.prompt).then(() => true, () => false) : Promise.resolve(false);
          batchBox.append(h('ol', { class: 'steps' },
            h('li', { text: '「ChatGPTに送る」→ 共有先で ChatGPT を選ぶ（指示文は自動でコピーされます' + (shareText ? '' : '。ChatGPT の入力欄に貼り付けてください') + '）' }),
            h('li', { text: 'ChatGPT で送信 → 回答の「コピー」を押してこのアプリに戻る' }),
            h('li', { text: '「コピーした回答を取り込む」を押す → 次のバッチが自動で準備されます' })));
          if (canShareFiles) batchBox.append(btn((shared ? 'もう一度共有する' : 'ChatGPTに送る') + '（' + f.files.length + '枚）', { cls: (shared ? '' : 'primary ') + 'big', id: 'gpt-share', icon: 'spark', onclick: async () => {
            if (!SendGuard.still(f.files)) return; copyPrompt();
            const entry = { n: f.files.length, bytes: f.bytes, size: f.size, text: shareText, batch: cur.id };
            try {
              await navigator.share(shareText ? { files: f.files, text: f.prompt, title: '領収書 ' + cur.id } : { files: f.files, title: '領収書 ' + cur.id });
              addShareLog(Object.assign(entry, { result: 'ok' })); markSent(cur.id); expectReturn(cur.id);
              toast('ChatGPT の回答をコピーしたら、このアプリに戻って「コピーした回答を取り込む」を押してください', 'ok'); draw(); kick();
            } catch (e) {
              const cancel = e && e.name === 'AbortError';
              addShareLog(Object.assign(entry, { result: cancel ? 'cancel' : 'error', msg: e && e.message }));
              if (cancel) shareTrouble(run, cur, draw, kick, f, shareText); else { toast('共有できませんでした（' + (e && e.message) + '）。下の「画像を保存」から送ってください', 'warn'); fb.open = true; }
            }
          } }));
          const fb = h('details', { id: 'gpt-fallback', open: !canShareFiles },
            h('summary', { text: canShareFiles ? '共有メニューを使わずに送る' : 'この端末では共有メニューを使えません。画像を保存して ChatGPT に添付してください' }),
            h('div', { class: 'btn-row' },
              btn('画像を保存（' + f.files.length + '枚）', { cls: 'sm', id: 'gpt-download', onclick: () => { if (!SendGuard.still(f.files)) return; markSent(cur.id); f.files.forEach((fl, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(fl), download: cur.id + '_' + fl.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)); setTimeout(draw, 50); } }),
              btn('指示文をコピー', { cls: 'sm', id: 'gpt-copy', onclick: async () => toast((await copyPrompt()) ? '指示文をコピーしました' : 'コピーできませんでした。下の指示文を選択してコピーしてください', 'ok') }),
              h('a', { class: 'btn sm', href: 'https://chatgpt.com/', target: '_blank', rel: 'noopener', text: 'ChatGPTを開く' })),
            h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'gpt-prompt', text: f.prompt })));
          batchBox.append(fb);
        }
        batchBox.append(h('div', { class: 'btn-row' },
          // 1タップで取り込み（クリップボードを読めない端末・失敗時は貼り付け画面へ）
          btn('コピーした回答を取り込む', { cls: shared ? 'primary big' : '', id: 'gpt-paste-run', icon: 'spark', onclick: () => { markSent(cur.id); return pasteImport(); } }),
          btn('貼り付けて取り込む', { cls: 'sm', id: 'gpt-goto-import', onclick: () => { markSent(cur.id); s.close(); openImport(); } }),
          cur.items.length > 1 ? btn('枚数を減らして分け直す', { cls: 'sm', id: 'gpt-resplit', onclick: () => { resplit(run, true); draw(); kick(); } }) : null));
        box.append(batchBox);
      }
      if (cur && st.open.length > 1) box.append(h('p', { class: 'note', id: 'gpt-open-list', text: '回答待ち・準備済みのバッチ: ' + st.open.map(b => b.id + '（' + b.items.length + '枚' + (b.sent ? '・保存済み' : '') + '）').join('、') }));
      if (st.read.length) box.append(btn('読み取り結果を確認して登録（' + st.read.length + '件）', { cls: cur ? '' : 'primary big', id: 'gpt-review', onclick: () => { s.close(); const r = getRun(); openReview(r ? runState(r).read : st.read, { onClose: () => { if (getRun()) openGptRun(); } }); } }));
      box.append(opts);
      const d = shareDiag();
      if (d.ok || d.ng) box.append(h('details', { id: 'gpt-share-log' }, h('summary', { text: '共有の記録（枚数・容量の調査）' }), d.lines.map(t => h('p', { class: 'note', text: t }))));
    };
    const kick = () => { const run = getRun(); if (run && needsPrep(run)) prepare(run).then(draw); };
    const pasteImport = async () => {
      let t = '';
      try { t = await navigator.clipboard.readText(); } catch (e) { /* 貼り付け画面へ */ }
      if (!t || !t.trim()) { s.close(); openImport(); return; }
      const r = await importWithConfirm(t);
      if (!r) return;
      if (r.kind === 'statement') { s.close(); routeStatement(t); return; }
      if (!r.ok) { toast(r.error, 'err'); return; }
      toast(r.applied + '件を取り込みました' + (r.mismatch && r.mismatch.length ? '（' + r.mismatch.join(', ') + ' は別のバッチの画像だったため取り込まず、送り直します）' : '') + (r.missing.length ? '（' + r.missing.join(', ') + ' は結果がなかったため、送り直します）' : '。次へ進みます') + failNote(r), r.missing.length || r.failed.length || (r.mismatch && r.mismatch.length) ? 'warn' : 'ok');
      draw(); kick();
    };
    /* 写真に保存して ChatGPT 側で添付する方式の画面 */
    function photoBox(run, st, cur) {
      const unsent = st.open.filter(b => !b.sent);
      const ready = unsent.filter(b => runFiles.get(b.id));
      const files = [].concat(...ready.map(b => runFiles.get(b.id).files));
      const bytes = ready.reduce((n, b) => n + runFiles.get(b.id).bytes, 0);
      const labels = cur.items.map(x => x.label);
      const box2 = h('div', { class: 'card stack', id: 'gpt-batch', 'data-batch': cur.id });
      // 共有メニューで ChatGPT に送れる端末なら、1回ずつ写真から選ぶ手間のない「共有で送る」に戻せるようにする（v2.14.2）
      const canShareNow = typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
      if (canShareNow) {
        const okBefore = shareLog().some(e => e.mode !== 'save' && (e.result === 'ok' || e.reason === 'sent-anyway'));
        box2.append(h('div', { class: 'stack', id: 'gpt-back-share-box' },
          h('p', { class: 'note', text: (okBefore ? 'この端末では「共有で送る」で ChatGPT に送れています。' : '') + '今は「写真に保存して添付」の方式です（毎回、ChatGPT で写真を選んで添付します）。「共有で送る」なら、画像と指示文が1回の操作で ChatGPT に渡ります。保存済みの番号はそのまま使えます。' }),
          btn('共有で送る方式に戻す', { cls: okBefore ? 'primary' : 'sm', id: 'gpt-back-share', onclick: () => { setCfg({ gptVia: 'share' }); discardUnsent(run); draw(); kick(); } })));
      }
      const saveAll = async () => { // 共有メニューの「画像を保存」で写真に保存（画像だけを渡すと「n枚の画像を保存」が出る）
        if (!SendGuard.still(files)) return;
        const entry = { n: files.length, bytes, size: wantSize(), text: false, batch: ready.map(b => b.id).join(','), mode: 'save' };
        try {
          await navigator.share({ files });
          addShareLog(Object.assign(entry, { result: 'ok' })); markSent(ready.map(b => b.id), 'photos');
          toast('保存しました。「指示文をコピーしてChatGPTを開く」へ進んでください', 'ok'); draw(); kick();
        } catch (e) {
          addShareLog(Object.assign(entry, { result: e && e.name === 'AbortError' ? 'cancel' : 'error', msg: e && e.message }));
          toast('共有メニューで「' + files.length + '枚の画像を保存」（または「画像を保存」）を選んでください。出ない場合は下の「ファイルに保存」をお使いください', 'warn');
        }
      };
      const download = list => { list.forEach((fl, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(fl.f), download: fl.b + '_' + fl.f.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)); };
      if (unsent.length) {
        box2.append(h('p', { id: 'gpt-batch-info', text: '① 番号付きの画像を写真に保存（' + unsent.reduce((n, b) => n + b.items.length, 0) + '枚・' + unsent.length + '回分' + (ready.length === unsent.length ? '・' + mb(bytes) : '') + '）' }));
        if (ready.length < unsent.length) box2.append(h('p', { class: 'note', id: 'gpt-preparing', text: '画像を準備しています…（' + ready.length + '/' + unsent.length + '回分）' }));
        else {
          const canShare = typeof navigator !== 'undefined' && navigator.canShare && (() => { try { return navigator.canShare({ files }); } catch (e) { return false; } })();
          if (canShare) box2.append(btn('写真に保存（' + files.length + '枚）', { cls: 'primary big', id: 'gpt-save', icon: 'stack', onclick: saveAll }));
          box2.append(h('details', { id: 'gpt-fallback', open: !canShare }, h('summary', { text: canShare ? '写真に保存できないとき' : 'この端末では写真に保存できません。ファイルに保存して ChatGPT で添付してください' }),
            btn('ファイルに保存（' + files.length + '枚）', { cls: 'sm', id: 'gpt-download', onclick: () => { if (!SendGuard.still(files)) return; download([].concat(...ready.map(b => runFiles.get(b.id).files.map(f => ({ f, b: b.id }))))); markSent(ready.map(b => b.id), 'files'); setTimeout(() => { draw(); kick(); }, 50); } })));
        }
        if (!cur.sent) { box2.append(h('p', { class: 'note', text: '保存すると、ChatGPT で添付する手順が表示されます。' })); return box2; }
      }
      const f = runFiles.get(cur.id);
      const prompt = f ? f.prompt : AiPrompt.chatgptPrompt(Object.assign({ batchId: cur.id, labels }, ctx()));
      box2.append(
        h('p', { id: 'gpt-cur-info', text: '今回: バッチ ' + cur.id + '（' + labels[0] + (labels.length > 1 ? '〜' + labels[labels.length - 1] : '') + '・' + labels.length + '枚）' }),
        btn('指示文をコピーしてChatGPTを開く', { cls: 'primary big', id: 'gpt-open', icon: 'spark', onclick: () => {
          if (navigator.clipboard) navigator.clipboard.writeText(prompt).catch(() => {});
          expectReturn(cur.id);
          window.open('https://chatgpt.com/', '_blank', 'noopener');
        } }),
        h('ol', { class: 'steps' },
          h('li', { text: 'ChatGPT で「＋」→「写真」→ 帯に「' + cur.id + '」と書かれた ' + labels[0] + (labels.length > 1 ? '〜' + labels[labels.length - 1] : '') + ' の' + labels.length + '枚を選ぶ（保存した順に並んでいます）' }),
          h('li', { text: '入力欄に貼り付けて（指示文はコピー済み）送信 → 回答の「コピー」を押してこのアプリに戻る' }),
          h('li', { text: '「コピーした回答を取り込む」→ 次の回へ' })),
        h('p', { class: 'note', text: 'ChatGPT アプリが開かないときは、ホーム画面から ChatGPT を開いてください。別のバッチの画像を添付しても、帯の番号で見分けて取り込みません。' }),
        h('div', { class: 'btn-row' },
          btn('コピーした回答を取り込む', { cls: 'primary big', id: 'gpt-paste-run', icon: 'spark', onclick: pasteImport }),
          btn('貼り付けて取り込む', { cls: 'sm', id: 'gpt-goto-import', onclick: () => { s.close(); openImport(); } }),
          f ? btn('今回の画像をもう一度保存', { cls: 'sm', id: 'gpt-resave', onclick: async () => { if (!SendGuard.still(f.files)) return; try { await navigator.share({ files: f.files }); } catch (e) { download(f.files.map(x => ({ f: x, b: cur.id }))); } } })
            : btn('今回の画像をもう一度用意', { cls: 'sm', id: 'gpt-reprep', onclick: () => prepare(run, cur.id).then(draw) })),
        h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'gpt-prompt', text: prompt })));
      return box2;
    }
    draw(); kick();
  }
  /* 共有が「キャンセル」で終わったとき（v2.14.2、CHANGELOG 不具合 67）。
     iPhone の共有メニューは、ChatGPT に送れた場合でも閉じ方によって「キャンセル」を返すことがあり、以前はここで
     「写真に保存して添付する方法」が一番目立つ「おすすめ」だったため、押すと一括読み取り全体が手動の方式に切り替わっていた。
     そのため、まず「送れていた」「もう一度共有する」を出し、方式の切り替えは最後の手段にする（切り替えても後から戻せる） */
  function shareTrouble(run, cur, redraw, kick, f, shareText) {
    const choose = (reason, fn) => () => { markLastShare(reason); if (fn) fn(); s.close(); redraw(); kick(); };
    const okN = shareLog().filter(e => e.mode !== 'save' && (e.result === 'ok' || e.reason === 'sent-anyway')).reduce((m, e) => Math.max(m, e.n || 0), 0);
    const msg = h('p', { class: 'note', id: 'gpt-trouble-msg', hidden: true });
    // 写真に保存する方式は、直接共有できなかった（もう一度共有しても完了しない）ときだけの代替手段として出す（写真アプリに画像が増えるため。2026-12-16 本人指示）
    const photosAlt = h('div', { class: 'stack', id: 'gpt-trouble-photos-box', hidden: !!f },
      h('p', { class: 'note', text: '直接共有できない場合の代わりの方法です（番号付きの画像が写真アプリに保存されます）。' }),
      btn('写真に保存して ChatGPT で添付する方法に切り替える（あとで戻せます）', { cls: 'sm', id: 'gpt-trouble-photos', onclick: choose('not-listed', () => { setCfg({ gptVia: 'photos' }); discardUnsent(run); }) }));
    const retry = f ? btn('もう一度共有する（' + f.files.length + '枚）', { id: 'gpt-trouble-retry', icon: 'spark', onclick: async () => {
      if (!SendGuard.still(f.files)) return;
      const entry = { n: f.files.length, bytes: f.bytes, size: f.size, text: shareText, batch: cur.id, retry: true };
      if (navigator.clipboard) navigator.clipboard.writeText(f.prompt).catch(() => {});
      try {
        await navigator.share(shareText ? { files: f.files, text: f.prompt, title: '領収書 ' + cur.id } : { files: f.files, title: '領収書 ' + cur.id });
        addShareLog(Object.assign(entry, { result: 'ok' })); markSent(cur.id); expectReturn(cur.id);
        toast('ChatGPT の回答をコピーしたら、このアプリに戻って「コピーした回答を取り込む」を押してください', 'ok');
        s.close(); redraw(); kick();
      } catch (e) {
        addShareLog(Object.assign(entry, { result: e && e.name === 'AbortError' ? 'cancel' : 'error', msg: e && e.message }));
        msg.hidden = false; msg.textContent = '共有が完了しませんでした。ChatGPT が共有先に出ない場合は、下の方法をお試しください。';
        photosAlt.hidden = false;
      }
    } }) : null;
    const body = h('div', { class: 'stack', id: 'gpt-trouble' },
      h('p', { text: '共有が完了しなかったようです。ChatGPT に画像は届きましたか？' }),
      okN >= cur.items.length ? h('p', { class: 'note', id: 'gpt-trouble-okn', text: 'この端末では ' + okN + '枚まで ChatGPT に共有できています。一時的な失敗のことが多いので、まず「もう一度共有する」をお試しください。' }) : null,
      btn('ChatGPT に送れていた（回答を待つ）', { cls: 'primary', id: 'gpt-trouble-sent', onclick: choose('sent-anyway', () => { markSent(cur.id); expectReturn(cur.id); }) }),
      retry, msg,
      h('p', { class: 'lbl', text: 'ChatGPT が共有先に表示されなかったとき' }),
      cur.items.length > 1 ? btn('枚数を減らして分け直す', { id: 'gpt-trouble-fewer', onclick: choose('not-listed', () => resplit(run, true)) }) : null,
      btn('同じ枚数で画像を小さくする', { id: 'gpt-trouble-small', onclick: choose('not-listed', () => { setCfg({ gptSize: 'small' }); runFiles.delete(cur.id); }) }),
      btn('画像だけ共有する（指示文は貼り付け）', { id: 'gpt-trouble-notext', onclick: choose('not-listed', () => setCfg({ gptShareText: false })) }),
      photosAlt,
      btn('自分で閉じた（何もしない）', { cls: 'sm', id: 'gpt-trouble-no', onclick: choose('user-cancel') }));
    const s = Sheet.open({ title: '共有できませんでしたか？', body });
  }

  /* 共有シートは「ボタンを押した直後」でないと開けない（iOSの制約）ため、準備完了後にこの画面で1回押してもらう */
  function openSendSheet({ batchId, files, prompt, count, more, rcIds }) {
    const still = () => { if (rcIds.every(SendGuard.allowed)) return true; toast('会社のものと印が付いたため、送りません', 'warn'); s.close(); return false; };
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
            if (!still()) return; copyPrompt();
            try { await navigator.share({ files, text: prompt, title: '領収書 ' + batchId }); toast('ChatGPT の回答をコピーしたら、このアプリに戻って取り込んでください', 'ok'); s.close(); openImport(); }
            catch (e) { if (e && e.name !== 'AbortError') { toast('共有できませんでした（' + e.message + '）。下の方法で送ってください', 'warn'); fallback.hidden = false; } }
          } })
        : null,
      h('div', { id: 'gpt-fallback', hidden: !!canShareFiles }));
    const fallback = body.querySelector('#gpt-fallback');
    fallback.append(
      h('p', { class: 'note', text: 'この端末では共有メニューを使えないため、画像を保存して ChatGPT に添付してください。' }),
      h('div', { class: 'btn-row' },
        btn('画像を保存（' + count + '枚）', { cls: 'sm', id: 'gpt-download', onclick: () => still() && files.forEach((f, i) => setTimeout(() => { const a = h('a', { href: URL.createObjectURL(f), download: batchId + '_' + f.name }); document.body.appendChild(a); a.click(); a.remove(); }, i * 300)) }),
        btn('指示文をコピー', { cls: 'sm', id: 'gpt-copy', onclick: async () => toast((await copyPrompt()) ? '指示文をコピーしました' : 'コピーできませんでした。下の指示文を選択してコピーしてください', 'ok') }),
        h('a', { class: 'btn sm', href: 'https://chatgpt.com/', target: '_blank', rel: 'noopener', text: 'ChatGPTを開く' })),
      h('details', {}, h('summary', { text: '指示文を表示' }), h('pre', { class: 'prompt-text', id: 'gpt-prompt', text: prompt })));
    const footer = h('div', { class: 'btn-row' }, btn('回答を取り込む', { cls: 'primary', id: 'gpt-goto-import', onclick: () => { s.close(); openImport(); } }));
    const s = Sheet.open({ title: 'ChatGPTでまとめて読み取る', body, footer });
  }

  /* ChatGPT の回答を取り込む（クリップボードから1タップ、使えない場合は貼り付け欄） */
  /* カード利用明細の回答（kind: card_statement・バッチ S…）は、カード請求額の画面の取り込みへ回す（回答待ちの領収書のバッチには触れない） */
  function routeStatement(text) {
    Sheet.closeAll();
    toast('カード利用明細の回答です。カード請求額の画面で取り込みます', 'ok');
    if (typeof CardUI === 'undefined') return;
    CardUI.pendingAnswer = text;
    if (location.hash.replace(/\?.*/, '') === '#card') route(true); else location.hash = 'card';
  }
  /* prefill: カード請求額の画面に貼り付けられた領収書の回答を、そのまま取り込む */
  function openImport(prefill) {
    const run = async (text, showErr) => {
      const r = await importWithConfirm(text);
      if (!r) { showErr('置き換えをやめました。取り込み済みの結果はそのままです。'); return; }
      if (r.kind === 'statement') { s.close(); routeStatement(text); return; }
      if (r.kind === 'shots') { s.close(); if (typeof Shots !== 'undefined') { const e = Shots.importAnswer(text); if (e) toast(e, 'err'); } return; }
      if (!r.ok) { showErr(r.error); return; }
      s.close();
      // 入力画面から送った領収書は、その画面に直接入力する（確認画面へ移動しない）
      const formRc = Receipts.formRc && Receipts.formRc();
      if (formRc && r.rcIds.every(id => formRc.includes(id))) { toast('ChatGPT の読み取り結果を入力しました。内容を確認して保存してください', 'ok'); return; }
      // 一括読み取りのバッチは、進行画面に戻って次のバッチへ（結果の確認・登録は最後にまとめてできる）
      if (r.run && getRun() && getRun().id === r.run) {
        toast(r.applied + '件を取り込みました' + (r.missing.length ? '（' + r.missing.join(', ') + ' は結果がなかったため、次のバッチで送り直します）' : '。次のバッチを準備します') + failNote(r), r.missing.length || r.failed.length ? 'warn' : 'ok');
        openGptRun(); return;
      }
      toast(r.applied + '件の読み取り結果を取り込みました' + (r.missing.length ? '（' + r.missing.join(', ') + ' は結果なし）' : '') + (r.replaced.length ? '（' + r.replaced.join(', ') + ' は修正された回答で置き換え）' : '') + failNote(r), r.missing.length || r.failed.length ? 'warn' : 'ok');
      openReview(r.rcIds);
    };
    const o = answerSheet({ title: 'ChatGPTの回答を取り込む', taId: 'gpt-answer', errId: 'gpt-import-err', pasteId: 'gpt-paste', importId: 'gpt-import', run: (t, e) => run(t, e),
      intro: 'ChatGPT の回答の「コピー」を押してから、下のボタンを押してください（領収書かカード明細かは自動で見分け、番号が一致する依頼に取り込みます）。' });
    const s = o.sheet;
    if (typeof prefill === 'string' && prefill) run(prefill, o.showErr); // ボタンから直接呼ばれたとき（引数がクリックのイベント）は貼り付けない
  }


  /* 回答テキスト → バッチを特定 → 番号で元の領収書に自動で対応づけて保存
     2026-12-21〜（K-39）「取り込み」と「支出の保存」を分けて扱う。同じバッチの回答でも、
     - 支出として保存済み（登録・補完の確認済み）の画像は取り込まない（二重登録の防止）
     - 読み取りに失敗した画像は、修正された回答で取り込み直せる
     - 取り込み済み・未保存の画像は、内容が違えば置き換えられる（opts.overwrite が無ければ置き換えずに確認を求める: needConfirm）
     状態は画像ごとに、元の領収書のデータから判定する */
  function importChatgpt(text, opts) {
    opts = opts || {};
    // 領収書かカード利用明細かを先に判定する（明細の lines を領収書と誤認しない）
    const kind = AiPrompt.classifyAnswer(text);
    if (kind.type === 'shots') return { ok: false, kind: 'shots', batch: kind.batch, error: 'これはスクリーンショットのまとめ取り込みの回答です（バッチ ' + (kind.batch || '番号なし') + '）。' };
    if (kind.type === 'statement') return { ok: false, kind: 'statement', batch: kind.batch, error: 'これはカード利用明細の回答です（バッチ ' + (kind.batch || '番号なし') + '）。カード請求額の画面で取り込みます。' };
    const pre = AiPrompt.extractJson(text);
    const list = batches();
    // 回答にバッチIDがあるのに見つからない場合は、別の領収書に誤って紐付けないよう取り込まない
    if (pre && pre.batch && !list.find(x => x.id === pre.batch)) return { ok: false, error: 'この回答（バッチ ' + pre.batch + '）に対応する読み取り依頼がこの端末にありません。送信した端末で取り込んでください。' };
    // 回答にバッチIDが無い場合は、回答待ちのバッチが1つだけで、件数がそのバッチ以下のときだけ対応づける（別の領収書に紐付けない）
    if (pre && !pre.batch) {
      const open = list.filter(x => !x.imported && !x.discarded && !(x.run && !x.sent));
      if (open.length > 1) return { ok: false, error: '回答にバッチ番号（K…）が無く、回答待ちのバッチが ' + open.length + ' 件あるため、どの領収書の回答か判定できません。ChatGPT に「batch を含めた JSON で答え直して」と頼んでから取り込んでください。' };
    }
    const b = (pre && pre.batch && list.find(x => x.id === pre.batch)) || openBatch();
    if (b && pre && Array.isArray(pre.receipts) && pre.receipts.length > b.items.length) return { ok: false, error: '回答の件数（' + pre.receipts.length + '件）がバッチ ' + b.id + ' の枚数（' + b.items.length + '枚）より多いため、別の領収書の回答が混ざっている可能性があります。このバッチの回答だけを取り込んでください。' };
    if (!b) return { ok: false, error: '対応する読み取り依頼（バッチ）が見つかりません。先に「ChatGPTでまとめて読み取る」から送ってください。' };
    // 枚数を変えて分け直した（または本人が破棄した）依頼の回答は、番号が別の領収書を指す恐れがあるため取り込まない。
    // 回答待ちが無くなって自動で片付けた依頼（resolved）は、保存前の画像の修正のために取り込める
    if (b.discarded && !b.imported && !b.resolved) return { ok: false, error: 'この回答（バッチ ' + b.id + '）の依頼は、枚数を変えて分け直したため取り込めません。新しいバッチを ChatGPT に送って、その回答を取り込んでください。' };
    const labels = b.items.map(x => x.label);
    const r = AiPrompt.parseResult(pre || text, Object.assign({ labels }, ctx()));
    if (!r.ok) return { ok: false, error: r.error };
    const mismatch = [], saved = [], same = [], keptOld = [], gone = [], plan = [];
    // ChatGPT 側で画像を添付する方式では別のバッチの画像を添付する恐れがあるため、画像の帯に印字されたバッチIDも確かめる
    const normB = v => String(v || '').trim().toUpperCase();
    const onImage = new Map();
    if (pre && Array.isArray(pre.receipts)) for (const x of pre.receipts) if (x && x.label && /^K\d{6}-[0-9A-Z]{4}$/.test(normB(x.image_batch))) onImage.set(normB(x.label).replace(/\s+/g, ''), normB(x.image_batch));
    const sig = (isR, f, notes) => JSON.stringify([isR !== false, f || {}, notes || null]);
    for (const it of r.items) {
      const ib = onImage.get(normB(it.label));
      if (ib && ib !== normB(b.id)) { mismatch.push(it.label); continue; }
      const m = b.items.find(x => x.label === it.label);
      const rc = m && Store.st.rc.get(m.rcId);
      const fill = !!m && (b.fill || []).includes(m.rcId);
      const tx = rc && rc.txId && Store.st.tx.get(rc.txId);
      // 削除済みの領収書・取引は取り込まない
      if (!rc || rc.del || (rc.txId && (!tx || tx.del))) { gone.push(it.label); continue; }
      // 支出として保存済み: 新規登録した（または別の方法で登録した）・補完を確認した → 二重登録を防ぐため取り込まない
      if ((!fill && rc.txId) || (fill && rc.ai && rc.ai.filled)) { saved.push(it.label); continue; }
      const cur = rc.ai && rc.ai.at ? rc.ai : null;
      if (cur && sig(cur.isReceipt, cur.fields, cur.notes) === sig(it.isReceipt, it.fields, it.notes)) { same.push(it.label); continue; }
      const curOk = !!cur && !aiFailed(rc), nowFailed = AiPrompt.isFailed(it.isReceipt, it.fields);
      if (curOk && nowFailed) { keptOld.push(it.label); continue; } // 読み取れた結果を、読み取れなかった回答で置き換えない
      plan.push({ it, m, rc, replace: curOk });
    }
    const repl = plan.filter(p => p.replace);
    if (repl.length && !opts.overwrite) {
      const show = f => [f.date ? fmtDate(f.date) : '利用日なし', f.amount != null ? money(f.amount, f.cur || 'JPY') : '金額なし', f.payee || '支払先なし'].join(' / ');
      return { ok: false, needConfirm: true, batch: b.id, overwrite: repl.map(p => ({ label: p.it.label, rcId: p.m.rcId, before: show(p.rc.ai.fields || {}), after: show(p.it.fields || {}) })),
        error: '取り込み済み（未保存）の読み取り結果を置き換える確認が必要です。' };
    }
    const rcIds = [], failed = [];
    for (const p of plan) {
      applyItem(p.m.rcId, p.it, 'chatgpt', { batch: b.id, label: p.it.label, replace: p.replace });
      rcIds.push(p.m.rcId);
      if (AiPrompt.isFailed(p.it.isReceipt, p.it.fields)) failed.push(p.it.label);
    }
    // 回答に無かった番号が残っていれば、そのバッチは未処理分だけ回答待ちとして残す（一括読み取りの回は、残りを次の回で送り直すので取り込み済みにする）
    const done0 = new Set(b.doneLabels || []);
    const doneNow = [...new Set([...done0].concat(r.items.filter(it => b.items.some(x => x.label === it.label) && !mismatch.includes(it.label)).map(it => it.label)))];
    const leftOpen = !b.imported && !b.run && r.missing.some(l => { const x = b.items.find(y => y.label === l); return x && itemState(b, x) === 'waiting'; });
    if (rcIds.length || !b.imported) saveBatches(list.map(x => x.id === b.id ? Object.assign(x, leftOpen ? { doneLabels: doneNow, partial: nowIso() } : { imported: x.imported || nowIso(), doneLabels: undefined }) : x));
    // 回答を待っていた回を取り込んだら、戻ったときの自動再開の印は不要
    try { const ret = JSON.parse(localStorage.getItem('kh_ai_gpt_return') || 'null'); if (ret && ret.batch === b.id) clearReturn(); } catch (e) { clearReturn(); }
    // 共有の方式で次の回を先に準備していた場合、結果の無かった番号を先に送り直せるよう、まだ送っていない次の回を作り直す
    if (b.run && gptVia() === 'share' && (r.missing.length || mismatch.length)) { const run = getRun(); if (run && run.id === b.run) discardUnsent(run); }
    if (typeof drawBanner === 'function') drawBanner();
    let error = null;
    if (!rcIds.length) {
      error = mismatch.length && !saved.length && !same.length ? '添付された画像が別のバッチ（帯の番号が ' + b.id + ' ではない）のものでした。帯に「' + b.id + '」と書かれた画像を添付して読み取り直してください。'
        : saved.length && !same.length && !keptOld.length ? 'この回答（バッチ ' + b.id + '）の書類はすでに取り込み済みで、支出として保存されています。二重登録を防ぐため、もう一度は取り込みません。'
        : same.length ? 'この回答（バッチ ' + b.id + '）はすでに取り込み済みです（内容は同じです）。' + (saved.length ? '保存済みの ' + saved.join(', ') + ' は二重登録を防ぐため取り込みません。' : '') + '保存前の結果は「読み取り結果を確認して登録」から登録できます。'
        : keptOld.length ? 'この回答では ' + keptOld.join(', ') + ' を読み取れていなかったため、取り込み済みの結果をそのまま残しました。'
        : '取り込める結果がありませんでした';
    }
    return { ok: rcIds.length > 0, applied: rcIds.length, rcIds, failed, saved, same, keptOld, replaced: repl.map(p => p.it.label), missing: r.missing, mismatch, batch: b.id, run: b.run || null, error };
  }
  /* 置き換えの確認つきの取り込み（画面から使う）。キャンセルした場合は null */
  async function importWithConfirm(text) {
    const r = importChatgpt(text);
    if (!r.needConfirm) return r;
    const ok = await confirmDlg('取り込み済みの読み取り結果を、修正された回答で置き換えますか？', {
      detail: r.overwrite.map(o => o.label + ': ' + o.before + ' → ' + o.after).join('\n') + '\nまだ支出として保存していない結果だけを置き換えます（保存済みの支出は変えません）。前の結果は記録に残ります。', ok: '置き換える' });
    if (!ok) return null;
    return importChatgpt(text, { overwrite: true });
  }
  const failNote = r => r && r.failed && r.failed.length ? '（' + r.failed.join(', ') + ' は読み取りに失敗しました。修正された回答の取り込み・再読み取り・手入力ができます）' : '';

  /* ---- 一括確認・一括登録 ---- */
  function pickSheet(title, options, value, onPick) {
    const g = pickGrid('ai-pick', options, value, { onChange: v => { s.close(); onPick(v); } });
    const s = Sheet.open({ title, body: g });
  }
  /* 請求書・精算書・振込明細・返金の書類の表示と登録時のメモ（2026-12-21〜）。発行日・支払期限は利用日にしない。
     請求書は読み取っただけでは支払済みにしない（支払状況をメモと警告で示す。支払い方法は空のまま） */
  const DOC_LABEL = { e_receipt: '電子領収書', invoice: '請求書', expense_report: '遠征費精算書', payment_statement: '支払明細書・支払証明書', bank_transfer: '振込明細', refund: '返金の書類' };
  const PAID_LABEL = { paid: '支払済み', unpaid: '未払い', unknown: '支払い未確認' };
  const AMT_LABEL = { deposit: '予納金', total_cost: '遠征費総額', additional: '追加請求額', refund: '返金額', paid: '支払済み額', billed: '請求額' };
  function docInfo(f) {
    const extra = f.issueDate || f.dueDate || f.event || f.amounts || f.breakdown || f.periodFrom;
    if (!f.docType && !extra) return null;
    const type = f.docType || 'receipt', cur = f.cur || 'JPY';
    const bill = (AiPrompt.BILL_DOCS || []).includes(type);
    const head = (DOC_LABEL[type] || '領収書') + (f.stage === 'deposit' ? '（予納金）' : f.stage === 'final' ? '（遠征後の最終請求）' : '') + (f.paid ? '・' + PAID_LABEL[f.paid] : '');
    const lines = [head];
    if (f.event) lines.push('大会: ' + f.event + (f.eventNo ? '（' + f.eventNo + '）' : ''));
    else if (f.eventNo) lines.push('大会番号: ' + f.eventNo);
    if (f.periodFrom) lines.push('期間: ' + fmtDate(f.periodFrom) + (f.periodTo ? '〜' + fmtDate(f.periodTo) : ''));
    if (f.issueDate) lines.push('発行日: ' + fmtDate(f.issueDate));
    if (f.dueDate) lines.push('支払期限: ' + fmtDate(f.dueDate));
    if (f.amounts) lines.push(Object.keys(f.amounts).map(k => AMT_LABEL[k] + ' ' + money(f.amounts[k], cur)).join('・'));
    if (f.breakdown) lines.push('内訳: ' + f.breakdown.map(x => x.item + ' ' + money(x.amount, cur)).join('、'));
    const warn = [];
    if (bill) warn.push((DOC_LABEL[type]) + 'です。' + (f.paid === 'paid' ? '支払済みの記載があります。' : '「未払い」として登録します。読み取っただけでは支払済みにしません（支払い方法は空のまま。振込明細・カード明細と照合すると支払済みになります）。'));
    if (type === 'bank_transfer' || type === 'payment_statement') warn.push('支払いの証明です。同じ支払いを請求書から登録済みなら、二重に登録しないでください');
    if (type === 'refund') warn.push('返金の書類です。支出としては登録しません（元の支出に返金として記録します）');
    if (!f.date && (f.issueDate || f.periodFrom)) warn.push('利用日が書かれていません（発行日・支払期限は利用日ではありません）');
    const memo = lines.join(' / ').slice(0, 400);
    return { type, f, lines, warn, memo, refund: type === 'refund' };
  }
  /* 読み取りに失敗した画像の一覧と操作（再読み取り・修正された回答の取り込み・手入力・保管のみ） */
  function openFailed(ids, opts) {
    opts = opts || {};
    const list = (ids ? ids.map(id => Store.st.rc.get(id)) : failedRcs()).filter(rc => rc && !rc.del && aiFailed(rc));
    if (!list.length) { toast('読み取りに失敗した画像はありません', 'ok'); if (opts.onClose) opts.onClose(); return; }
    const sel = list.map(rc => rc.id);
    const why = rc => rc.ai.isReceipt === false ? '経費の書類ではないと判定されました' : '金額・利用日・支払先を読み取れませんでした';
    const box = h('div', { class: 'stack', id: 'ai-failed' },
      h('p', { class: 'note', text: '次の ' + list.length + '枚は読み取りに失敗しました。取り込み済みには数えていません（画像は保存されています）。ChatGPT に読み取り直してもらった回答を取り込むか、もう一度読み取るか、手入力してください。' }),
      h('div', { class: 'pick-list' }, list.map(rc => h('div', { class: 'pick-row ai-failed-row', 'data-rc': rc.id },
        h('button', { type: 'button', class: 'rc-open', 'aria-label': '画像を表示', onclick: () => Receipts.view(rc) }, Receipts.thumb(rc)),
        h('span', { class: 'tx-main' },
          h('span', { class: 'tx-payee', text: '読み取り失敗' + (rc.ai.batch ? '（' + rc.ai.batch + ' ' + (rc.ai.label || '') + '）' : '') }),
          h('span', { class: 'tx-sub', text: why(rc) + (rc.ai.notes ? ' · AIのメモ: ' + rc.ai.notes : '') + (rc.txId ? ' · 登録済みの取引の補完' : '') })),
        h('div', { class: 'btn-row' },
          rc.txId ? null : btn('手入力する', { cls: 'sm', onclick: () => { s.close(); openTxForm('exp', null, { fromReceipt: Store.st.rc.get(rc.id) || rc }); } }),
          rc.txId ? null : btn('保管のみ', { cls: 'sm', onclick: () => { const x = Store.st.rc.get(rc.id); if (x && !x.del && !x.txId) Store.put('rc', Object.assign({}, x, { keep: nowIso() })); toast('「保管のみ」にしました（領収書の一覧から戻せます）', 'ok'); s.close(); const rest = sel.filter(id => id !== rc.id); if (rest.length) openFailed(rest, opts); } }))))));
    const footer = h('div', { class: 'btn-row' },
      btn('修正された回答を取り込む', { cls: 'primary', id: 'ai-failed-import', onclick: () => { s.close(); openImport(); } }),
      btn('ChatGPTで再読み取り（' + sel.length + '枚）', { cls: 'sm', id: 'ai-failed-gpt', icon: 'spark', onclick: () => { s.close(); requeue(sel); startRun(sel); } }),
      apiConfigured() ? btn('AI自動で再読み取り', { cls: 'sm', id: 'ai-failed-api', onclick: () => { s.close(); requeue(sel); readPendingWithConsent(sel); } }) : null);
    const s = Sheet.open({ title: '読み取りに失敗した画像', body: box, footer, wide: true, onClose: opts.onClose });
    return s;
  }
  function openReview(rcIds, opts) {
    opts = opts || {};
    const S = Store.st.settings; let txs = Store.txs();
    const cats = (S.expCats || []).map(c => c.name);
    const trips = Store.all('trip');
    const liveTx = rc => { const t = rc.txId && Store.st.tx.get(rc.txId); return t && !t.del ? t : null; };
    const list0 = (rcIds ? rcIds.map(id => Store.st.rc.get(id)).filter(rc => rc && !rc.del && (!rc.txId || (liveTx(rc) && rc.ai && rc.ai.at && rc.ai.forFill && !rc.ai.filled))) : readyForReview().concat(readyForFill()));
    // 読み取りに失敗した画像は登録の対象にせず、別の画面（再読み取り・修正された回答の取り込み・手入力）へ案内する
    const failedHere = list0.filter(aiFailed), list = list0.filter(rc => !aiFailed(rc));
    if (!list.length && failedHere.length) { openFailed(failedHere.map(rc => rc.id), { onClose: opts.onClose }); return; }
    if (!list.length) { toast('確認待ちの読み取り結果はありません'); if (opts.onClose) opts.onClose(); return; }
    const rows = list.map(rc => {
      const f = Object.assign({}, (rc.ai && rc.ai.fields) || (rc.ocr && rc.ocr.fields) || {});
      const tx = rc.txId ? liveTx(rc) : null;
      if (tx) { // 登録済みの取引への補完（空いている項目だけ）
        if (f.payee) { const c = Ocr.correctPayee(f.payee, txs, S.payeeLearned); if (c && c.learned) f.payee = c.payee; }
        const plan = fillPlan(tx, f, cats, S.methods || []);
        return { rc, fill: true, tx, props: plan.props, use: Object.fromEntries(Object.keys(plan.props).map(k => [k, true])), conflicts: plan.conflicts, notes: rc.ai && rc.ai.notes, isReceipt: !(rc.ai && rc.ai.isReceipt === false), on: true };
      }
      if (f.payee) { const c = Ocr.correctPayee(f.payee, txs, S.payeeLearned); if (c && c.learned) f.payee = c.payee; } // 本人が以前に直した表記を反映
      const r = { rc, date: f.date || '', dateConfident: !!(f.date && f.dateConfident !== false), amount: f.amount != null ? f.amount : '', cur: f.cur && /^[A-Z]{3}$/.test(f.cur) ? f.cur : 'JPY', payee: f.payee || '', cat: cats.includes(f.cat) ? f.cat : '', method: METHOD_LABEL[f.method] && (S.methods || []).includes(METHOD_LABEL[f.method]) ? METHOD_LABEL[f.method] : '', desc: f.desc || '', notes: rc.ai && rc.ai.notes, isReceipt: !(rc.ai && rc.ai.isReceipt === false), on: true };
      if (!r.cat) { const sg = Ocr.suggestCat(r.payee, '', txs, 'exp'); if (sg && cats.includes(sg.cat)) r.cat = sg.cat; }
      r.time = f.time || null; r.taxRate = f.taxRate != null ? f.taxRate : null; r.tax = f.tax != null ? f.tax : null;
      r.doc = docInfo(f); // 請求書・精算書・振込明細・返金の書類の情報（領収書なら null）
      r.tripId = undefined; r.projId = null; r.burden = 'self'; // tripId: undefined＝利用日から自動提案
      if (r.doc) planDoc(r, f);
      return r;
    });
    // 同じ回に読み取った請求書と振込明細: 振込明細はその請求書（登録後）を支払済みにする（新しい支出を作らない）
    for (const r of rows) if (!r.fill && r.doc && Billing.PAY_DOCS.includes(r.doc.type) && !r.mode) {
      const sib = rows.find(x => x !== r && !x.fill && x.billDoc && !x.mode && x.cur === r.cur && Math.abs(num(x.amount) - num(r.amount)) <= 1 && (Billing.sim(x.payee, r.payee) >= 0.3 || (x.tripId && x.tripId === r.tripId)));
      if (sib) { r.mode = 'pay'; r.payRow = sib; }
    }
    /* 請求書・振込明細・返金の書類（K-40）: 請求書は「未払い」の支出として登録（利用日は遠征期間の初日）、
       振込明細・支払証明は未払いの請求を支払済みに（新しい支出は作らない）、返金の書類は元の支出に返金を記録する */
    function planDoc(r, f) {
      const type = r.doc.type;
      r.billDoc = Billing.BILL_DOCS.includes(type);
      const bt = Billing.tripFor(f, trips);
      if (bt) r.tripId = bt.id;
      if (r.billDoc && !r.date) { const d = Billing.defaultDate(f, bt); if (d) { r.date = d; r.dateConfident = true; r.dateFrom = f.periodFrom ? 'period' : 'trip'; } }
      const p = { amount: num(r.amount), cur: r.cur, payee: r.payee, event: f.event, tripId: bt ? bt.id : null, date: r.date, amounts: f.amounts };
      if (Billing.PAY_DOCS.includes(type)) { r.cands = Billing.payCands(p, txs); const b = Billing.best(r.cands); if (b) { r.mode = 'pay'; r.target = b.id; } }
      else if (type === 'refund') { r.cands = Billing.refundCands(p, txs); const b = Billing.best(r.cands); r.mode = 'refund'; r.target = b ? b.id : null; r.on = !!b; }
      if (r.billDoc && !r.mode) { // 同じ請求書の二重登録の防止（予納金・追加請求・最終精算書）: 既定では登録しない（本人がチェックすれば登録できる）
        r.same = Billing.sameBill({ amount: num(r.amount), stage: f.stage === 'deposit' ? 'deposit' : f.stage === 'final' ? 'final' : 'other', issue: f.issueDate, tripId: bt ? bt.id : null, payee: r.payee, event: f.event }, txs);
        if (r.same) r.on = false;
      }
      if (r.billDoc && f.stage === 'final' && !(num(r.amount) > 0) && f.amounts && f.amounts.refund > 0) { r.cands = Billing.depositCands(p, txs); const b = Billing.best(r.cands); r.mode = 'refundDue'; r.target = b ? b.id : null; r.on = !!b; }
    }
    const txLabel = t => fmtDate(t.date) + ' ' + (t.payee || '（支払先なし）') + ' ' + yen(Calc.eff(t)) + (t.bill ? '（' + Billing.STAGE_LABEL[t.bill.stage] + (Billing.isUnpaid(t) ? '・未払い' : '') + '）' : '');
    const validOf = r => r.mode === 'pay' ? !!(r.target || r.payRow) && r.isReceipt
      : r.mode === 'refund' ? !!r.target && num(r.amount) > 0
      : r.mode === 'refundDue' ? !!r.target
      : !!(r.date && num(r.amount) > 0 && r.isReceipt && !(r.doc && r.doc.refund));
    function docAction(r, i, redraw) {
      if (!r.doc) return null;
      const pick = (title, cands, onPick) => pickSheet(title, cands.map(c => [c.id, txLabel(c.t)]), r.target || '', v => { onPick(v); redraw(); });
      const box = (text, ...btns) => h('div', { class: 'doc-act', id: 'air-act-' + i, 'data-mode': r.mode || '' }, h('p', { class: 'note', text }), btns.some(Boolean) ? h('div', { class: 'btn-row' }, btns) : null);
      const tgt = r.target && Store.st.tx.get(r.target);
      if (r.mode === 'pay') return box(r.payRow ? '→ この回の請求書（' + (r.payRow.payee || '支払先なし') + ' ' + money(num(r.payRow.amount), r.payRow.cur) + '）を登録して「支払済み」にします。新しい支出は作りません（二重計上なし）'
          : '→ 未払いの請求「' + (tgt ? txLabel(tgt) : '') + '」を「支払済み」にします（支払日 ' + (r.date ? fmtDate(r.date) : '未入力') + '）。新しい支出は作りません（二重計上なし）',
        r.cands && r.cands.length > 1 ? btn('ほかの請求を選ぶ', { cls: 'sm', id: 'air-pick-' + i, onclick: () => pick('支払済みにする請求', r.cands, v => { r.target = v; r.payRow = null; }) }) : null,
        btn('新しい支出として登録', { cls: 'sm', id: 'air-new-' + i, onclick: () => { r.mode = null; r.target = null; r.payRow = null; redraw(); } }));
      if (Billing.PAY_DOCS.includes(r.doc.type) && r.cands && r.cands.length) return box('未払いの請求に同じ金額のものがあります。この書類で支払済みにできます。',
        btn('未払いの請求を支払済みにする', { cls: 'sm', id: 'air-pick-' + i, onclick: () => pick('支払済みにする請求', r.cands, v => { r.target = v; r.mode = 'pay'; r.on = true; }) }));
      if (r.mode === 'refund') return box(tgt ? '→ 「' + txLabel(tgt) + '」に返金 ' + money(num(r.amount), r.cur) + ' を記録します（支出は作りません。元の金額は変えません）' : '返金の元の支出が見つかりません。元の支出を登録してから取り込むか、取引の詳細で返金を入力してください。',
        r.cands && r.cands.length ? btn('返金の元の支出を選ぶ', { cls: 'sm', id: 'air-pick-' + i, onclick: () => pick('返金の元の支出', r.cands, v => { r.target = v; r.on = true; }) }) : null);
      if (r.mode === 'refundDue') return box(tgt ? '→ 予納金の支出「' + txLabel(tgt) + '」に返金予定 ' + money(r.doc.f.amounts.refund, r.cur) + ' と精算書を記録します（追加の支払いはありません）' : '予納金の支出が見つかりません。先に予納金の請求書を登録してください。',
        r.cands && r.cands.length ? btn('予納金の支出を選ぶ', { cls: 'sm', id: 'air-pick-' + i, onclick: () => pick('予納金の支出', r.cands, v => { r.target = v; r.on = true; }) }) : null);
      if (r.billDoc) {
        const fc = Billing.finalCheck(r.doc.f, num(r.amount), txs, rowTrip(r) && rowTrip(r).id);
        const same = r.same;
        const lines = [r.doc.f.paid === 'paid' ? '支払済みとして登録します' : '「未払い」として登録します' + (r.doc.f.dueDate ? '（支払期限 ' + fmtDate(r.doc.f.dueDate) + '）' : ''), r.dateFrom ? '利用日は' + (r.dateFrom === 'period' ? '遠征期間' : '遠征') + 'の初日です（発行日・支払期限・支払日は別に記録します）' : ''].filter(Boolean).join('。');
        return box((same ? '⚠ 同じ請求が登録済みです（' + txLabel(same) + '）。二重に登録しないよう、既定では登録しません。 ' : '') + (fc ? '⚠ ' + fc.warn + '。 ' : '') + lines, fc ? btn('追加請求額（' + money(fc.fix, r.cur) + '）にする', { cls: 'sm', id: 'air-fix-final-' + i, onclick: () => { r.amount = fc.fix; redraw(); } }) : null);
      }
      return null;
    }
    // 補完する空欄も食い違いも無い取引は、確認不要として処理済みにする
    for (const r of rows.filter(x => x.fill && !Object.keys(x.props).length && !x.conflicts.length && x.isReceipt && !x.notes)) {
      const rc = Store.st.rc.get(r.rc.id); if (rc) Store.put('rc', Object.assign({}, rc, { ai: Object.assign({}, rc.ai, { filled: nowIso() }) }));
      recordAccuracy(r.rc.id, r.tx); rows.splice(rows.indexOf(r), 1);
    }
    if (!rows.length) { toast('補完が必要な項目はありませんでした', 'ok'); return; }
    const needsReview = r => r.fill ? (!!r.conflicts.length || !r.isReceipt || !!r.notes) : (!r.date || !r.dateConfident || !(num(r.amount) > 0) || !r.cat || !r.isReceipt || !!r.notes || !!r.doc || dupOf(r).length > 0 || twiceOf(r));
    const dupOf = r => num(r.amount) > 0 && r.date ? Calc.findDuplicates({ kind: 'exp', date: r.date, amount: num(r.amount), cur: r.cur, payee: r.payee }, txs) : [];
    /* 同じ領収書を2回撮った・2つの画像で同じ支払いを読んだときの二重登録の防止: この回のほかの行とも比べる */
    const asTx = x => ({ id: x.rc.id, kind: 'exp', date: x.date, amount: num(x.amount), cur: x.cur, payee: x.payee });
    const twiceOf = r => !r.fill && !r.mode && !!r.date && num(r.amount) > 0 && Calc.findDuplicates(asTx(r), rows.filter(x => x !== r && !x.fill && !x.mode).map(asTx)).length > 0;
    const FILL_LABEL = Object.fromEntries(FILL_KEYS);
    const showVal = (k, v, cur) => k === 'amount' ? money(v, cur) : k === 'date' ? fmtDate(v) : k === 'taxRate' ? v + '%' : String(v);
    function fillRowEl(r) {
      const t = r.tx, keys = Object.keys(r.props);
      const warn = [];
      if (!r.isReceipt) warn.push('領収書ではない可能性があります');
      if (r.conflicts.length) warn.push('手入力の値とAIの結果が違います（手入力のまま変更しません）: ' + r.conflicts.join(' / '));
      if (r.notes) warn.push('AIのメモ: ' + r.notes);
      const chk = h('input', { type: 'checkbox', class: 'ai-check', checked: r.on, onchange: e => { r.on = e.target.checked; updateCount(); } });
      return h('div', { class: 'ai-row ai-fill' + (r.on ? '' : ' off'), 'data-rc': r.rc.id, 'data-tx': t.id },
        h('div', { class: 'ai-row-head' }, h('label', { class: 'check' }, chk, h('span', { text: keys.length ? '登録済みの取引に補完' : '確認済みにする' })),
          h('button', { type: 'button', class: 'rc-open', 'aria-label': '画像を表示', onclick: () => Receipts.view(r.rc) }, Receipts.thumb(r.rc))),
        h('p', { class: 'note', text: '登録済み: ' + (t.date ? fmtDate(t.date) : '利用日なし') + ' / ' + (t.amount > 0 ? money(t.amount, t.cur) : '金額なし') + ' / ' + (t.payee || '支払先なし') + (t.cat ? ' / ' + t.cat : '') }),
        keys.length ? h('div', { class: 'stack' }, keys.map(k => h('label', { class: 'check' },
          h('input', { type: 'checkbox', class: 'ai-fill-key', 'data-k': k, checked: r.use[k], onchange: e => { r.use[k] = e.target.checked; } }),
          h('span', { text: FILL_LABEL[k] + ': ' + showVal(k, r.props[k], t.cur) })))) : h('p', { class: 'note', text: '補完できる空欄はありませんでした。' }),
        warn.length ? h('p', { class: 'note warn-note', text: '⚠ ' + warn.join(' / ') }) : null);
    }
    const box = h('div', { class: 'ai-review', id: 'ai-review' });
    const countEl = h('span');
    function rowEl(r, i) {
      const warn = [];
      if (!r.isReceipt) warn.push('領収書ではない可能性があります');
      if (!r.date) warn.push('日付を入力してください'); else if (!r.dateConfident) warn.push('日付は推定です。確認してください');
      if (!(num(r.amount) > 0)) warn.push('金額を入力してください');
      if (r.cur !== 'JPY' && !S.currencies.includes(r.cur)) warn.push(r.cur + ' は通貨の一覧にありません');
      const dup = r.mode ? [] : dupOf(r);
      if (dup.length) warn.push('同じ日付・金額の取引が登録済みです（重複の可能性）');
      if (twiceOf(r)) warn.push('この一覧に、日付・金額・支払先が同じ行がほかにもあります。同じ領収書なら、片方のチェックを外してください');
      if (r.doc) warn.push(...r.doc.warn);
      if (r.notes) warn.push('AIのメモ: ' + r.notes);
      const valid = validOf(r);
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
        h('div', { class: 'ai-row-head' }, h('label', { class: 'check' }, chk, h('span', { text: r.mode ? '反映する' : '登録する' })),
          h('button', { type: 'button', class: 'rc-open', 'aria-label': '画像を表示', onclick: () => Receipts.view(r.rc) }, Receipts.thumb(r.rc))),
        h('div', { class: 'ai-row-grid' },
          field('利用日', dateEl), field('金額', h('div', { class: 'amt-row' }, amtEl, chip(r.cur, true, () => pickSheet('通貨', [...new Set([r.cur, ...S.currencies])].map(c => [c, c]), r.cur, v => set('cur', v))))),
          field('支払先', payEl)),
        h('div', { class: 'pick-grid' },
          chip(r.cat || 'カテゴリーを選ぶ', r.cat, () => pickSheet('カテゴリー', cats.map(c => [c, c]), r.cat, v => set('cat', v))),
          chip(r.method || '支払い方法（未選択）', r.method, () => pickSheet('支払い方法', [['', '未選択'], ...(S.methods || []).map(m => [m, m])], r.method, v => set('method', v)))),
        r.doc ? h('p', { class: 'note doc-info', 'data-doc': r.doc.type, text: r.doc.lines.join(' / ') }) : null,
        docAction(r, i, redraw),
        r.doc && !r.date && (r.doc.f.periodFrom || r.doc.f.issueDate) ? h('div', { class: 'btn-row' },
          r.doc.f.periodFrom ? btn('期間の初日（' + fmtDate(r.doc.f.periodFrom) + '）を利用日にする', { cls: 'sm', id: 'air-use-period-' + i, onclick: () => { r.on = true; set('date', r.doc.f.periodFrom); } }) : null,
          r.doc.f.issueDate ? btn('発行日（' + fmtDate(r.doc.f.issueDate) + '）を利用日にする', { cls: 'sm', id: 'air-use-issue-' + i, onclick: () => { r.on = true; set('date', r.doc.f.issueDate); } }) : null) : null,
        h('p', { class: 'note', text: [trip ? '遠征: ' + trip.name + (r.tripId === undefined ? '（利用日から自動提案）' : '') : '', proj ? 'プロジェクト: ' + proj.name : '', r.burden !== 'self' ? '負担区分: ' + burdenLabel(r.burden) : '', r.time ? '時刻 ' + r.time : '', r.taxRate != null ? '税率 ' + r.taxRate + '%' : ''].filter(Boolean).join(' / ') }),
        warn.length ? h('p', { class: 'note warn-note', text: '⚠ ' + warn.join(' / ') }) : null,
        h('div', { class: 'btn-row' }, btn('詳細を編集して登録', { cls: 'sm', onclick: () => { rows.splice(rows.indexOf(r), 1); redraw(); openTxForm('exp', null, { fromReceipt: Store.st.rc.get(r.rc.id) || r.rc }); } })));
    }
    function updateCount() { const n = rows.filter(r => r.on).length, nf = rows.filter(r => r.on && r.fill).length; countEl.textContent = (n - nf ? (n - nf) + '件を登録' : '') + (n - nf && nf ? '・' : '') + (nf ? nf + '件を補完' : '') || '0件を登録'; }
    // 確認が必要な行だけを表示する（問題のない行は一覧に出さず、そのまま登録される）
    let onlyReview = rows.some(needsReview) && rows.some(r => !needsReview(r));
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
      clear(box); txs = Store.txs(); // 開いた後に登録した分とも比べる
      if (!rows.length) { box.append(empty('すべて処理しました', '')); updateCount(); return; }
      const nReview = rows.filter(needsReview).length;
      box.append(h('p', { class: 'note', text: 'AIの読み取り結果です（' + rows.length + '件・要確認 ' + nReview + '件）。⚠ の項目を確認し、まとめて登録してください。撮影日を利用日として自動入力することはありません。手入力済みの項目は上書きしません。' }), bulkBar());
      const nFail = failedRcs().length;
      if (nFail) box.append(h('div', { class: 'banner warn', id: 'ai-review-failed' }, h('span', { text: '読み取りに失敗した画像が ' + nFail + '枚あります（登録の対象外）' }), h('button', { type: 'button', class: 'link', id: 'ai-review-failed-open', text: '再読み取り・修正', onclick: () => openFailed() })));
      rows.forEach((r, i) => { if (!onlyReview || needsReview(r)) box.append(r.fill ? fillRowEl(r) : rowEl(r, i)); });
      const hidden = onlyReview ? rows.filter(r => !needsReview(r)) : [];
      if (hidden.length) box.append(h('p', { class: 'note', id: 'ai-hidden-ok', text: '確認が不要な ' + hidden.length + ' 件は表示を省略しています（チェックしたまま登録されます）: ' + hidden.map(r => r.fill ? (r.tx.payee || Object.values(r.props)[0] || '補完') : ((r.payee || '支払先なし') + ' ' + money(num(r.amount), r.cur))).join('、') }));
      updateCount();
    }
    const footer = h('div', { class: 'btn-row' }, btn('', { cls: 'primary big', id: 'ai-register', onclick: () => register() }));
    footer.querySelector('#ai-register').append(countEl);
    const s = Sheet.open({ title: '読み取り結果の確認・一括登録', body: box, footer, wide: true, onClose: opts.onClose });
    redraw();

    async function register() {
      const targets = rows.filter(r => r.on);
      if (!targets.length) { toast('登録する領収書を選んでください', 'err'); return; }
      const regBtn = footer.querySelector('#ai-register'); regBtn.disabled = true;
      let n = 0, rateMissing = 0, nf = 0, nTwin = 0;
      for (const r of targets.filter(x => x.fill)) {
        const t = Store.st.tx.get(r.tx.id), rc = Store.st.rc.get(r.rc.id);
        if (!t || t.del || !rc) continue;
        const patch = {};
        for (const k of Object.keys(r.props)) {
          // 確認中に本人が別の画面で入力した項目は上書きしない
          if (r.use[k] && (t[k] == null || t[k] === '' || t[k] === 0)) patch[k] = r.props[k];
        }
        if (patch.amount != null) { if (t.cur === 'JPY') { patch.jpy = patch.amount; patch.rate = 1; } else if (t.rate > 0) patch.jpy = Math.round(patch.amount * t.rate); }
        if (Object.keys(patch).length) { Store.put('tx', Object.assign({}, t, patch)); nf++; }
        Store.put('rc', Object.assign({}, rc, { ai: Object.assign({}, rc.ai, { filled: nowIso() }) }));
        recordAccuracy(r.rc.id, t); // 補完前の値（本人の入力）とだけ比べる（AIが埋めた値で一致率を水増ししない）
      }
      const savedByRc = new Map(), kept = [], nDoc = { pay: 0, refund: 0, refundDue: 0 };
      /* 振込明細・返金の書類: 新しい支出は作らず、既存の支出を支払済みにする・返金を記録する（K-40） */
      function applyDoc(r) {
        const rcId = r.rc.id, tid = r.target || (r.payRow && savedByRc.get(r.payRow.rc.id));
        const t = tid && Store.st.tx.get(tid);
        if (!t || t.del) return false;
        if (r.mode === 'pay') {
          for (const x of Billing.groupOf(t, Store.txs())) { const o = Billing.markPaid(x, r.date || null, 'transfer', x.id === t.id ? rcId : null); if (x.id === t.id && r.method && !o.method) o.method = r.method; Store.put('tx', o); }
        } else if (r.mode === 'refund') {
          if (Fin.locked(t)) { toast('精算を申請済みの支出には返金を自動で記録しません（取引の詳細で確認してください）', 'warn'); return false; }
          Store.put('tx', Billing.addRefund(t, num(r.amount), r.date || null, rcId));
        } else if (r.mode === 'refundDue') Store.put('tx', Billing.addRefundDue(t, r.doc.f, rcId));
        else return false;
        const rc = Store.st.rc.get(rcId); if (rc) Store.put('rc', Object.assign({}, rc, { txId: t.id, status: 'review' }));
        nDoc[r.mode]++;
        return true;
      }
      // 振込明細は、同じ回の請求書を登録した後に処理する
      for (const r of targets.filter(x => !x.fill).sort((a, b) => (a.mode === 'pay' ? 1 : 0) - (b.mode === 'pay' ? 1 : 0))) {
        const latest = Store.st.rc.get(r.rc.id);
        if (!latest || latest.del || latest.txId) continue; // 別の画面ですでに登録済み（二重登録防止）
        if (r.mode) { if (!applyDoc(r)) { r.on = false; kept.push(r); } continue; }
        const amount = num(r.amount);
        if (!(amount > 0) || !r.date) continue;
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
          cat: r.cat, method: r.method, card: ((typeof Fin !== 'undefined' && Fin.cardForMethod(S, r.method)) || {}).id || undefined, tripId: trip ? trip.id : null, projId: r.projId || null, burden: r.burden || 'self', memo: r.doc ? r.doc.memo : '', receiptIds: [r.rc.id], billed: null, selfJpy: null, settle: null,
          time: r.time || undefined, taxRate: r.taxRate != null ? r.taxRate : undefined, taxAmt: r.tax != null ? r.tax : undefined,
          src: 'receipt-ai', srcRef: (Store.st.rc.get(r.rc.id).ai || {}).via || null, fxSource,
        });
        if (Calc.isAdv(o)) o.settle = { status: 'unfiled' };
        if (r.billDoc) { // 請求書・精算書: 読み取っただけでは支払済みにしない（K-40）。発行日・支払期限・期間・内訳は bill に残す
          const f = r.doc.f;
          if (f.paid !== 'paid') o.payStatus = 'unpaid';
          if (f.dueDate) o.dueDate = f.dueDate;
          o.bill = Billing.fromFields(f, r.rc.id);
        }
        // 二重計上の防止: カード明細から（領収書なしで）登録済みの同じ支出があれば、新しく作らずに領収書をそちらへ紐付ける
        const twin = typeof Fin !== 'undefined' ? Fin.findCardTwin(o, Store.txs()) : null;
        const saved = twin ? Fin.mergeTwin(twin, o) : o;
        if (twin && o.bill) Object.assign(saved, { bill: o.bill, dueDate: o.dueDate || saved.dueDate, paidDate: saved.paidDate || twin.date, paidVia: 'card' }); // カードで支払済み
        Store.put('tx', saved);
        savedByRc.set(r.rc.id, saved.id);
        if (typeof learnFromCorrection === 'function') learnFromCorrection([r.rc.id], saved);
        recordAccuracy(r.rc.id, o);
        const rc = Store.st.rc.get(r.rc.id);
        if (rc) Store.put('rc', Object.assign({}, rc, { txId: saved.id, status: 'review' }));
        if (twin) nTwin++; else n++;
      }
      for (const r of targets) if (!kept.includes(r)) rows.splice(rows.indexOf(r), 1);
      const docMsg = [nDoc.pay ? nDoc.pay + '件の請求を支払済みにしました' : '', nDoc.refund ? '返金を' + nDoc.refund + '件記録しました' : '', nDoc.refundDue ? '返金予定を' + nDoc.refundDue + '件記録しました' : '', kept.length ? kept.length + '件は反映先が無いため残しました' : ''].filter(Boolean).join('・');
      toast((n || !(nf || nTwin || docMsg) ? n + '件を登録しました' : '') + (nf ? (n ? '・' : '') + nf + '件の取引を補完しました' : '') + (nTwin ? (n || nf ? '・' : '') + nTwin + '件はカード明細から登録済みの支出に紐付けました（二重計上なし）' : '') + (docMsg ? (n || nf || nTwin ? '・' : '') + docMsg : '') + (rateMissing ? '（' + rateMissing + '件は為替レート未確定。後で修正できます）' : ''), rateMissing || kept.length ? 'warn' : 'ok');
      regBtn.disabled = false;
      if (!rows.length) s.close(); else redraw();
    }
  }

  /* ---- 読み取り精度の記録（実際の領収書で、AIの結果と本人が確認・登録した値が一致したか） ----
     画像や金額は外部に送らず、この端末の領収書データ（rc.ai.check）に一致/不一致だけを記録する */
  function recordAccuracy(rcId, tx) {
    const rc = Store.st.rc.get(rcId);
    if (!rc || !rc.ai || !rc.ai.fields || !tx || (rc.ai.check && rc.ai.check.at)) return;
    const f = rc.ai.fields, chk = {};
    const has = v => v != null && v !== '' && v !== 0;
    if (has(tx.amount)) chk.amount = f.amount != null && Math.abs(Number(f.amount) - Number(tx.amount)) < 0.01;
    if (has(tx.date)) chk.date = f.date === tx.date;
    if (has(tx.payee)) { const a = norm(f.payee || ''), b = norm(tx.payee); chk.payee = !!a && (a === b || (a.length >= 2 && b.includes(a)) || (b.length >= 2 && a.includes(b))); }
    if (has(tx.cur)) chk.cur = (f.cur || null) === tx.cur;
    if (!Object.keys(chk).length) return;
    Store.put('rc', Object.assign({}, rc, { ai: Object.assign({}, rc.ai, { check: Object.assign(chk, { txCur: tx.cur, at: nowIso() }) }) }));
  }
  const ACC_KEYS = [['amount', '金額'], ['date', '利用日'], ['payee', '店舗名'], ['cur', '通貨']];
  function accuracyStats() {
    const groups = new Map();
    const add = (key, c) => { const g = groups.get(key) || { n: 0 }; g.n++; for (const [k] of ACC_KEYS) if (c[k] != null) { g[k] = g[k] || { n: 0, ok: 0 }; g[k].n++; if (c[k]) g[k].ok++; } groups.set(key, g); };
    const VIA = { claude: 'Claude API', chatgpt: 'ChatGPT' };
    for (const rc of Store.rcs()) {
      const c = rc.ai && rc.ai.check; if (!c) continue;
      add((VIA[rc.ai.via] || rc.ai.via || 'AI') + '（全体）', c);
      add((VIA[rc.ai.via] || rc.ai.via || 'AI') + '・' + (c.txCur || '?'), c);
    }
    return [...groups].map(([k, g]) => Object.assign({ key: k }, g)).sort((a, b) => a.key.localeCompare(b.key, 'ja'));
  }
  function accuracyEl() {
    const st = accuracyStats();
    if (!st.length) return h('p', { class: 'note', id: 'ai-accuracy', text: '読み取り精度: まだ記録がありません。AIで読み取った領収書を確認して登録すると、実際の領収書での一致率（金額・利用日・店舗名・通貨）がここに表示されます。' });
    const pct = x => x ? Math.round(x.ok / x.n * 100) + '%（' + x.ok + '/' + x.n + '）' : '—';
    return h('div', { class: 'note', id: 'ai-accuracy' }, h('p', { text: '読み取り精度（実際の領収書で、AIの結果があなたの確認後の値と一致した割合。通貨別）' }),
      h('table', { class: 'acc-table' }, h('tr', {}, h('th', { text: '' }), ACC_KEYS.map(([, l]) => h('th', { text: l }))),
        st.map(g => h('tr', {}, h('td', { text: g.key + ' ' + g.n + '枚' }), ACC_KEYS.map(([k]) => h('td', { text: pct(g[k]) }))))));
  }

  /* ---- ホーム上部の案内（オンライン復帰時・ChatGPTの回答待ち） ---- */
  function banners() {
    const out = [], c = cfg();
    const b = openBatch(), run = getRun();
    if (run) {
      const st = runState(run);
      out.push(h('div', { class: 'banner info', id: 'ai-banner-run' }, h('span', { text: 'ChatGPT 一括読み取り: 残り ' + st.remaining + '枚' + (st.waiting.length ? '（回答待ち ' + st.waiting.length + '枚）' : '') + (st.read.length ? '・登録待ち ' + st.read.length + '枚' : '') }), h('button', { type: 'button', class: 'link', id: 'ai-run-continue', text: '続ける', onclick: openGptRun })));
    }
    // 回答待ちのバッチは、上部の案内ではなくホームの「やること」→「ChatGPT回答待ち」に表示する（v2.11.0）
    if (apiConfigured(c) && online()) {
      const n = pending().length;
      if (n) out.push(h('div', { class: 'banner info', id: 'ai-banner-pending' }, h('span', { text: '未処理の領収書が ' + n + ' 件あります。AIで読み取りますか？' }), h('button', { type: 'button', class: 'link', id: 'ai-read-pending', text: '読み取る', onclick: readPendingWithConsent })));
    }
    const rv = readyForReview().length + readyForFill().length;
    const nf = failedRcs().length;
    if (nf && !/^#?(home)?$/.test(location.hash.replace(/\?.*/, ''))) out.push(h('div', { class: 'banner warn', id: 'ai-banner-failed' }, h('span', { text: 'AIの読み取りに失敗した画像が ' + nf + '枚あります' }), h('button', { type: 'button', class: 'link', text: '再読み取り・修正', onclick: () => openFailed() })));
    // ホームでは「やること」に表示するため重複させない
    if (rv && !/^#?(home)?$/.test(location.hash.replace(/\?.*/, ''))) out.push(h('div', { class: 'banner info', id: 'ai-banner-review' }, h('span', { text: 'AIの読み取り結果 ' + rv + ' 件が登録待ちです' }), h('button', { type: 'button', class: 'link', text: '確認して登録', onclick: () => openReview() })));
    return out;
  }

  /* ---- 領収書画面のボタン ---- */
  function receiptActions() {
    const c = cfg(), n = pending().length, rv = readyForReview().length;
    const row = h('div', { class: 'btn-row', id: 'ai-actions' });
    const nAll = n + fillCandidates().length;
    if (nAll) row.append(btn('まとめてAIで読み取る（' + nAll + '件から選択）', { cls: 'sm primary', icon: 'spark', id: 'ai-pick-open', onclick: () => openPicker() }));
    const run = getRun();
    if (run) row.append(btn('ChatGPT一括読み取りの続き（残り' + runState(run).remaining + '枚）', { cls: 'sm primary', icon: 'spark', id: 'ai-gpt-start', onclick: openGptRun }));
    else if (c.mode === 'chatgpt') row.append(btn('ChatGPTでまとめて読み取る' + (n ? '（' + n + '件）' : ''), { cls: 'sm', icon: 'spark', id: 'ai-gpt-start', onclick: () => startRun() }));
    if (c.mode === 'chatgpt' || openBatch()) row.append(btn('回答を取り込む', { cls: 'sm', id: 'ai-gpt-import', onclick: openImport }));
    if (c.mode === 'api') row.append(btn('未処理をAIで読み取る' + (n ? '（' + n + '件）' : ''), { cls: 'sm', icon: 'spark', id: 'ai-api-start', onclick: () => apiConfigured() ? readPendingWithConsent() : toast('設定画面で中継サーバーのURLと送信への同意を設定してください', 'warn') }));
    const rvAll = rv + readyForFill().length;
    if (rvAll) row.append(btn('読み取り結果を確認して登録（' + rvAll + '件）', { cls: 'sm', id: 'ai-review-open', onclick: () => openReview() }));
    const nf = failedRcs().length;
    if (nf) row.append(btn('読み取り失敗（' + nf + '件）', { cls: 'sm', id: 'ai-failed-open', onclick: () => openFailed() }));
    return row.childNodes.length ? row : null;
  }

  /* ---- 設定画面 ---- */
  function settingsSection() {
    const box = h('div', { class: 'stack', id: 'ai-settings' });
    function draw() {
      const c = cfg();
      clear(box);
      box.append(
        h('p', { class: 'note', text: 'どの方法でも、撮影した画像はまず端末内に保存されます。オフライン時は金額・通貨・利用日・カテゴリー・負担区分だけ手入力して登録するか、画像だけ保存して「未処理」に残し、通信が回復してからAIでまとめて読み取れます（手入力済みの項目は上書きしません）。ChatGPT への送信は、どの設定でも領収書画面の「まとめてAIで読み取る」から使えます。' }),
        pickGrid('ai-mode', MODES, c.mode, { onChange: v => { setCfg({ mode: v }); draw(); if (typeof drawBanner === 'function') drawBanner(); } }));
      if (c.mode === 'device') box.append(h('p', { class: 'note', text: '画像を外部に送りません。撮影後は手入力します（下の「端末内OCR」をオンにすると、端末内の文字認識で自動入力を試みます）。' }));
      if (c.mode === 'chatgpt') box.append(
        h('p', { class: 'note', text: '追加費用なし（ChatGPT Plus の範囲内）。未処理の領収書に番号を付けて ChatGPT へ共有し、回答を貼り付けるだけで、元の画像と自動で対応づけて取り込みます。枚数に上限はなく、選んだ領収書を少しずつ（初期設定は3枚ずつ）自動で分けて順番に送ります。途中でアプリを閉じても続きから再開できます。' }),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-consent-gpt', checked: !!c.consentChatgpt, onchange: e => setCfg({ consentChatgpt: e.target.checked ? nowIso() : null }) }),
          h('span', { text: '領収書の画像を自分の操作で ChatGPT（OpenAI）に送ることに同意します' })),
        h('p', { class: 'note', text: 'おすすめ: ChatGPT の「設定 → データコントロール → すべての人のためにモデルを改善する」をオフにしてください。中国本土では ChatGPT を利用できません（画像は保存され、後でまとめて読み取れます）。' }));
      if (c.mode === 'api') {
        const url = inp('ai-proxy-url', 'url', c.proxyUrl, { placeholder: 'https://keihi-ai-proxy.xxxx.workers.dev' });
        const stEl = h('div', { id: 'ai-status' });
        const est = AiPrompt.estimate('claude-haiku-5-5');
        const loginState = loggedIn(c) ? 'ログイン中（' + fmtDate(localDate(new Date(c.session.expires).toISOString())) + ' まで有効）' : '未ログイン（AI読み取りを使うときに Face ID / Touch ID で本人確認します）';
        box.append(
          h('p', { class: 'note', text: '撮影するだけで自動で読み取ります（Claude Haiku 5.5）。APIキーはこのアプリやGitHubには保存せず、あなた専用の中継サーバーにだけ保存します。中継サーバーの用意と Anthropic の契約（前払い、または Claude の上位プランに含まれる API クレジット）が必要です。設定しなくても他の機能はすべて使えます。手順: worker/README.md' }),
          field('中継サーバーのURL', url),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-consent-api', checked: !!c.consentApi, onchange: e => setCfg({ consentApi: e.target.checked ? nowIso() : null }) }),
            h('span', { text: '領収書の画像を中継サーバー経由で Anthropic（Claude API）に送って読み取ることに同意します' })),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-auto', checked: c.autoOnCapture, onchange: e => setCfg({ autoOnCapture: e.target.checked }) }),
            h('span', { text: 'オンライン時は撮影後すぐに読み取る（オフライン時の分は、通信回復後に確認してからまとめて読み取ります）' })),
          h('p', { class: 'note', id: 'ai-login-state', text: '本人確認: ' + loginState }),
          h('div', { class: 'btn-row' },
            btn('保存', { cls: 'sm primary', id: 'ai-save', onclick: () => { setCfg({ proxyUrl: url.value.trim() }); Drafts.saved(url); toast('保存しました', 'ok'); draw(); } }),
            btn(loggedIn(c) ? '本人確認をやり直す' : '本人確認（ログイン）', { cls: 'sm', id: 'ai-login', onclick: async () => { setCfg({ proxyUrl: url.value.trim() }); Drafts.saved(url); if (await openLogin()) draw(); } }),
            btn('この端末を登録（初回）', { cls: 'sm', id: 'ai-device-register', onclick: async () => { setCfg({ proxyUrl: url.value.trim() }); Drafts.saved(url); if (await openRegister()) draw(); } }),
            btn('接続・利用額を確認', { cls: 'sm', id: 'ai-test', onclick: async () => {
              setCfg({ proxyUrl: url.value.trim() }); Drafts.saved(url);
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
      box.append(
        h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'ai-device-ocr', checked: !!c.deviceOcr, onchange: e => setCfg({ deviceOcr: e.target.checked }) }),
          h('span', { text: '端末内OCR（Tesseract.js）で撮影後に自動入力を試みる（任意の補助機能。精度が低く、直すより手入力の方が早いことが多いため初期設定はオフ。オフでも各領収書の「端末内OCR」から個別に使えます）' })),
        accuracyEl());
    }
    draw();
    return section('領収書の読み取り方法（AI）', null, box);
  }

  return { dropHeld, failedRcs, openFailed, requeue, aiFailed, importWithConfirm, docInfo, call, ctx, imageFor, labeledFile, blobToB64, ensureGptConsent, spentNote, readStatement, resumeRun, isReading, waitingBatches, batchInfo, discardBatches, resendBatches, ITEM_LABEL, deviceOcrAuto, fillCandidates, readyForFill, fillPlan, recordAccuracy, accuracyStats, openPicker, readOne, startRun, openGptRun, getRun, runState, saveBatches, shareDiag, shareLog, cfg, setCfg, apiConfigured, loggedIn, openLogin, openRegister, openDevices, logoutAll, shouldAutoRead, pending, readyForReview, applyItem, readWithApi, readPendingWithConsent, startChatgpt, openImport, importChatgpt, openReview, banners, receiptActions, settingsSection, status, MODES };
})();
