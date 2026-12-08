/* clip.js — クリップボードからの貼り付け（画像・テキスト）（v2.11.0）
   - Mac: ⌘V（Ctrl+V）で貼り付け（ペーストイベント。許可の確認なしで画像も受け取れる）
   - iPhone（Safari・ホーム画面のアプリ）: 「貼り付け」ボタン（navigator.clipboard.read。iOS は「ペースト」の確認が出る）か、
     貼り付け欄を長押しして「ペースト」
   - 読めない環境（ブラウザの制限・許可されなかった）では、写真の選択などの代わりの方法を案内する
   取り込んだ画像・テキストはこの端末の中だけで扱う（外部に送るのは本人が ChatGPT に共有したときだけ） */
'use strict';
const Clip = (() => {
  const isImg = t => /^image\//.test(t || '');
  const extOf = t => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic' })[t] || 'png';
  const stamp = () => new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const asFile = (blob, i) => blob instanceof File && blob.name ? blob : new File([blob], 'paste_' + stamp() + (i ? '_' + (i + 1) : '') + '.' + extOf(blob.type), { type: blob.type || 'image/png' });

  /* ペーストイベント（⌘V・長押し→ペースト）から画像とテキストを取り出す */
  function fromEvent(e) {
    const dt = e.clipboardData || window.clipboardData; const images = []; let text = '';
    if (!dt) return { images, text };
    for (const it of [...(dt.items || [])]) if (it.kind === 'file' && isImg(it.type)) { const f = it.getAsFile(); if (f) images.push(asFile(f, images.length)); }
    if (!images.length) for (const f of [...(dt.files || [])]) if (isImg(f.type)) images.push(asFile(f, images.length));
    try { text = dt.getData('text/plain') || ''; } catch (err) { text = ''; }
    return { images, text: text.trim() };
  }

  /* 「貼り付け」ボタン用（ボタンを押した操作の中で呼ぶ）。{images, text, error} */
  async function read() {
    const out = { images: [], text: '', error: null };
    const cb = typeof navigator !== 'undefined' && navigator.clipboard;
    if (cb && typeof cb.read === 'function') {
      try {
        const items = await cb.read();
        for (const it of items) {
          const t = (it.types || []).find(isImg);
          if (t) { out.images.push(asFile(await it.getType(t), out.images.length)); continue; }
          if ((it.types || []).includes('text/plain')) { const b = await it.getType('text/plain'); out.text += (out.text ? '\n' : '') + (await b.text()); }
        }
        out.text = out.text.trim();
        return out;
      } catch (e) { out.error = e; }
    }
    if (cb && typeof cb.readText === 'function') {
      try { out.text = ((await cb.readText()) || '').trim(); out.error = null; return out; } catch (e) { out.error = out.error || e; }
    }
    if (!out.error) out.error = new Error('unsupported');
    return out;
  }
  const isMac = () => typeof navigator !== 'undefined' && /Mac/.test(navigator.platform || '') && !(navigator.maxTouchPoints > 1);
  const keyHint = () => isMac() ? '⌘V' : 'Ctrl+V';
  const touch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  // 貼り付け欄の案内（iPhone は長押し、Mac・PC はクリックして ⌘V）
  const zoneHint = () => touch() ? 'ここを長押しして「ペースト」' : 'ここをクリックして ' + keyHint() + ' で貼り付け';
  /* 読めなかったときの案内 */
  function helpText(what) {
    return 'クリップボードから' + (what || '画像') + 'を読み取れませんでした（ブラウザの制限、または貼り付けが許可されませんでした）。' +
      '次の方法をお試しください：① 下の貼り付け欄を長押しして「ペースト」（iPhone）／欄をクリックして ' + keyHint() + '（Mac）② スクリーンショットを写真に保存してから「写真・スクリーンショットを選択」。';
  }

  /* 貼り付け欄（長押し→ペースト、⌘V を受け取る）。入力された文字は欄に残さない */
  function zone(id, onData, label) {
    const el = h('div', { class: 'paste-zone', id, contenteditable: 'true', role: 'textbox', 'aria-label': label || '貼り付け欄', tabindex: '0', 'data-placeholder': label || zoneHint() });
    el.addEventListener('paste', e => { e.preventDefault(); e.stopPropagation(); const d = fromEvent(e); el.textContent = ''; el.blur(); onData(d, 'zone'); });
    // 貼り付け以外の入力（キーボードの文字）は受け付けない。画像のドラッグ＆ドロップは受け取る
    el.addEventListener('beforeinput', e => { if (e.inputType !== 'insertFromPaste') e.preventDefault(); });
    el.addEventListener('input', () => { el.textContent = ''; });
    el.addEventListener('drop', e => { e.preventDefault(); const files = [...((e.dataTransfer && e.dataTransfer.files) || [])].filter(f => isImg(f.type) || /pdf$/i.test(f.type)); onData({ images: files.filter(f => isImg(f.type)), text: '', pdfs: files.filter(f => /pdf$/i.test(f.type)) }, 'drop'); });
    el.addEventListener('dragover', e => e.preventDefault());
    return el;
  }

  /* 画面全体の ⌘V：入力欄に貼り付けているとき以外は、表示中の画面の受け取り先に渡す */
  const handlers = {};
  function on(view, fn) { handlers[view] = fn; }
  if (typeof document !== 'undefined') document.addEventListener('paste', e => {
    const t = e.target;
    if (t && t.closest && (t.closest('input, textarea, [contenteditable="true"]'))) return;
    const view = typeof currentView !== 'undefined' ? (currentView || 'home') : 'home';
    const open = typeof Sheet !== 'undefined' && Sheet.stack && Sheet.stack.length;
    const fn = handlers[open ? '_sheet' : view] || (open ? null : handlers['*']);
    if (!fn) return;
    const d = fromEvent(e);
    if (!d.images.length && !d.text) return;
    if (fn(d, 'key') !== false) e.preventDefault();
  });
  return { fromEvent, read, zone, helpText, on, handlers, keyHint, isMac, zoneHint };
})();
