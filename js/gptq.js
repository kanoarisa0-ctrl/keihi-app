/* gptq.js — ChatGPT の回答待ちの管理（v2.11.0）
   領収書のバッチ（K…、AI モジュールの kh_ai_batches）とカード利用明細の依頼（S…、kh_card_ai_req）をまとめて扱う。
   ホームの「やること」→「ChatGPT回答待ち」から一覧を開き、内容の確認・個別/複数選択・一括破棄・再送・回答の取り込みができる。
   破棄はバッチ・依頼の印だけを変える（元の領収書の画像・登録済みの取引は消さない）。どちらの記録もこの端末にだけ保存する */
'use strict';
const GptQueue = (() => {
  const REQ_KEY = 'kh_card_ai_req';
  function reqs() { try { const v = JSON.parse(localStorage.getItem(REQ_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  // 回答待ちの依頼は件数に関係なく残し、取り込み済み・破棄済みだけ直近20件に整理する（回答待ちの依頼を消さない）
  function saveReqs(list) { const done = list.filter(r => r.imported || r.discarded).slice(-20); localStorage.setItem(REQ_KEY, JSON.stringify(list.filter(r => !(r.imported || r.discarded) || done.includes(r)))); }
  function addReq(r) { saveReqs(reqs().concat([r])); }
  function markImported(id) {
    const list = reqs(), r = list.find(x => x.id === id); if (!r) return null;
    const was = r.imported || null;
    saveReqs(list.map(x => x.id === id ? Object.assign({}, x, { imported: x.imported || nowIso(), discarded: undefined }) : x));
    return { req: r, again: !!was };
  }
  /* v2.10.1 以前の依頼には「取り込み済み」の印が無い。取り込みの記録（cardimp の file に依頼IDが入る）があれば取り込み済みとみなす */
  function migrate(list) {
    let changed = false;
    const imps = Store.all('cardimp');
    const out = list.map(r => { if (r.imported || r.discarded) return r; const m = imps.find(x => String(x.file || '').includes(r.id)); if (m) { changed = true; return Object.assign({}, r, { imported: m.at || nowIso() }); } return r; });
    if (changed) saveReqs(out);
    return out;
  }
  function waitingReqs() { return migrate(reqs()).filter(r => !r.imported && !r.discarded).map(r => Object.assign({}, r, { kind: 'statement' })); }
  function discardReqs(ids) { const set = new Set(ids); let n = 0; saveReqs(reqs().map(r => { if (set.has(r.id) && !r.imported && !r.discarded) { n++; return Object.assign({}, r, { discarded: nowIso() }); } return r; })); return n; }

  /* 回答待ちの一覧（新しい順）と件数 */
  function list() {
    const rb = typeof AI !== 'undefined' ? AI.waitingBatches() : [];
    return rb.concat(waitingReqs()).sort((a, b) => String(b.sent || b.created || b.at || '').localeCompare(String(a.sent || a.created || a.at || '')));
  }
  function counts() {
    const all = list(), rc = all.filter(x => x.kind === 'receipt'), st = all.filter(x => x.kind === 'statement');
    return { total: all.length, receipt: rc.length, receiptImages: rc.reduce((n, b) => n + b.live.length, 0), statement: st.length };
  }

  /* ホームの「やること」の項目（0件なら null） */
  function todoItem() {
    const c = counts(); if (!c.total) return null;
    const parts = [c.receipt ? '領収書 ' + c.receipt + '件（' + c.receiptImages + '枚）' : '', c.statement ? 'カード利用明細 ' + c.statement + '件' : ''].filter(Boolean);
    return { id: 'gpt-wait', icon: 'spark', label: 'ChatGPT回答待ち', count: c.total, countText: c.total + '件', tone: 'info', onclick: () => openManager(),
      hint: parts.join('・') + '。回答をコピーして取り込むか、一覧で確認・破棄できます', action: { label: '回答を取り込む', fn: () => AI.openImport() } };
  }

  const fmt = v => { if (!v) return '—'; const d = new Date(v); return isNaN(d) ? String(v) : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  function cardName(r) {
    try { const c = Fin.cards(Store.st.settings).find(x => x.id === r.card); return c ? Fin.cardLabel(c) : (r.method || ''); } catch (e) { return r.method || ''; }
  }

  /* 一覧の画面 */
  function openManager() {
    const picked = new Set();
    const box = h('div', { class: 'stack', id: 'gq-list' });
    const footer = h('div', { class: 'btn-row' });
    const s = Sheet.open({ title: 'ChatGPT回答待ち', body: box, footer, wide: true, onClose: () => { if (typeof drawBanner === 'function') drawBanner(); if (typeof route === 'function' && /^#?(home)?$/.test(location.hash.replace(/\?.*/, ''))) route(true); } });
    const draw = () => {
      const all = list();
      for (const id of [...picked]) if (!all.some(x => x.id === id)) picked.delete(id);
      clear(box); clear(footer);
      if (!all.length) {
        box.append(h('p', { class: 'ok-note', id: 'gq-empty', text: '回答待ちはありません。' }));
        footer.append(btn('閉じる', { onclick: () => s.close() }));
        return;
      }
      const c = counts();
      box.append(h('p', { class: 'note', text: '領収書 ' + c.receipt + '件（' + c.receiptImages + '枚）・カード利用明細 ' + c.statement + '件。回答をコピーしたら「回答を取り込む」を押してください（領収書か明細かは自動で見分け、番号が一致するものに取り込みます）。破棄しても領収書の画像や登録済みの取引は消えません。' }));
      box.append(h('div', { class: 'pick-bar', id: 'gq-bar' }, h('b', { text: picked.size + '件選択' }),
        h('div', { class: 'bulk-btns' },
          h('button', { type: 'button', class: 'btn sm', id: 'gq-all', text: 'すべて選択（' + all.length + '）', onclick: () => { all.forEach(x => picked.add(x.id)); draw(); } }),
          h('button', { type: 'button', class: 'btn sm', id: 'gq-none', text: '全解除', disabled: !picked.size, onclick: () => { picked.clear(); draw(); } }))));
      for (const b of all) {
        const on = picked.has(b.id);
        const toggle = () => { if (picked.has(b.id)) picked.delete(b.id); else picked.add(b.id); draw(); };
        const head = h('label', { class: 'gq-head' },
          h('input', { type: 'checkbox', class: 'gq-pick', 'data-id': b.id, checked: on, onchange: toggle }),
          h('span', { class: 'gq-kind ' + b.kind, text: b.kind === 'receipt' ? '領収書' : 'カード明細' }),
          h('b', { class: 'gq-id', text: b.id }));
        let meta, detail;
        if (b.kind === 'receipt') {
          const waiting = b.live.length, n = b.items.length;
          meta = (b.sent ? '送信 ' + fmt(b.sent) : '作成 ' + fmt(b.created) + '（未送信）') + '・画像 ' + n + '枚' + (waiting < n ? '（回答待ち ' + waiting + '枚）' : '') + (b.partial ? '・一部取り込み済み' : '') + (b.run ? '・一括読み取り' : '');
          detail = h('div', { class: 'gq-thumbs' }, b.items.map(x => {
            const rc = Store.st.rc.get(x.rcId);
            return h('span', { class: 'gq-thumb' + (x.state === 'waiting' ? '' : ' done'), title: x.label + ' ' + AI.ITEM_LABEL[x.state] },
              rc ? Receipts.thumb(rc) : h('span', { class: 'thumb' }), h('small', { text: x.label + ' ' + AI.ITEM_LABEL[x.state] }));
          }));
        } else {
          meta = '依頼 ' + fmt(b.at) + '・' + cardName(b) + '・' + (b.pages || 0) + (b.text ? '件分のテキスト' : 'ページ') + (b.src === 'pdf' ? '（PDF）' : '');
          detail = h('p', { class: 'note gq-files', text: '対象: ' + (b.file || '—') });
        }
        box.append(h('div', { class: 'gq-item' + (on ? ' on' : ''), id: 'gq-' + b.id }, head, h('p', { class: 'gq-meta', text: meta }), detail));
      }
      const ids = [...picked];
      const sel = all.filter(x => picked.has(x.id));
      footer.append(
        btn('回答を取り込む', { cls: 'primary', id: 'gq-import', onclick: () => { s.close(); AI.openImport(); } }),
        btn('再送' + (ids.length ? '（' + ids.length + '）' : ''), { cls: 'sm', id: 'gq-resend', disabled: !ids.length, onclick: () => resend(sel, s) }),
        btn('破棄' + (ids.length ? '（' + ids.length + '）' : ''), { cls: 'sm danger', id: 'gq-discard', disabled: !ids.length, onclick: async () => {
          if (!(await confirmDlg(ids.length + '件の回答待ちを破棄しますか？', { detail: '依頼の記録だけを消します。領収書の画像・登録済みの取引は削除しません（未処理の領収書は「未処理」に残ります）。破棄した依頼への ChatGPT の回答は取り込めなくなります。', ok: '破棄する' }))) return;
          const n = AI.discardBatches(sel.filter(x => x.kind === 'receipt').map(x => x.id)) + discardReqs(sel.filter(x => x.kind === 'statement').map(x => x.id));
          picked.clear(); toast(n + '件を破棄しました', 'ok'); draw();
        } }));
    };
    draw();
    return s;
  }
  async function resend(sel, s) {
    const rcB = sel.filter(x => x.kind === 'receipt'), st = sel.filter(x => x.kind === 'statement');
    if (st.length) {
      // カード明細の画像・PDFはこの端末に保存していない（容量を使わないため）。依頼を破棄して、取り込み画面で選び直してもらう
      if (!(await confirmDlg('カード明細の依頼を送り直しますか？', { detail: '明細の画像・PDF は保存していないため、もう一度選んでください。古い依頼（' + st.map(x => x.id).join('、') + '）は破棄します。', ok: '選び直す' }))) return;
      discardReqs(st.map(x => x.id));
      const r = st[0];
      if (typeof CardUI !== 'undefined') { CardUI.method = r.method || CardUI.method; CardUI.card = r.card || CardUI.card; }
      s.close();
      if (location.hash.replace(/\?.*/, '') === '#card') route(true); else location.hash = 'card';
      setTimeout(() => { const el = document.getElementById('ci-src'); if (el) el.scrollIntoView({ block: 'center' }); }, 300);
      if (!rcB.length) return;
    }
    if (rcB.length) { s.close(); await AI.resendBatches(rcB.map(x => x.id)); }
  }
  return { reqs, saveReqs, addReq, markImported, waitingReqs, discardReqs, list, counts, todoItem, openManager };
})();
