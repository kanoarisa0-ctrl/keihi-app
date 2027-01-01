/* 会社の領収書・明細を、外部の AI へ誤って送らないための仕組み（2026-12-31 本人の指示：未判定も初期状態では送らない）。
   対象は ChatGPT・Claude API・OCR.space へ送る領収書の画像と、カード利用明細。iPhone と Mac の同期・バックアップには関わらない。
   - 会社（company）: 本人が「会社のもの」と印を付けた／会社負担・会社への立替の取引に付いている → 送れない
   - 個人（ok）: 本人が1枚ずつ「個人のもの」と確かめた → 送れる
   - 未確認（unknown）: それ以外すべて → 送らない。送る前に1枚ずつ選ぶ（まとめて選ぶボタンは付けない）
   負担区分の「自己負担」は入力画面の初期値なので、個人のものと確かめた印には使わない。
   画像を外部へ渡す所はすべて AI.imageFor を通り、そこで ok 以外を断る（画面の作りに漏れがあっても送られない）。
   印は領収書の send（'company' / 'personal'）。同期・バックアップにそのまま含まれる。 */
'use strict';
const SendGuard = (() => {
  const isCompanyTx = t => !!t && !t.del && t.kind === 'exp' && (t.burden === 'company' || t.burden === 'adv_company');
  /* 会社の取引に付いている領収書の ID */
  function companyRcs(txs) {
    const s = new Set();
    for (const t of txs) if (isCompanyTx(t)) for (const id of (t.receiptIds || []).concat((t.bill && t.bill.rcIds) || [])) s.add(id);
    return s;
  }
  /* 純粋な判定。com = companyRcs の結果、txOf = 取引ID → 取引 */
  function judge(rc, com, txOf) {
    if (!rc) return 'unknown';
    if (rc.send === 'company' || com.has(rc.id) || isCompanyTx(rc.txId && txOf(rc.txId))) return 'company';
    if (rc.conf && rc.conf.g && rc.conf.g.send) return 'unknown'; // 2台の端末で違う印を付けた。本人が選ぶまで送らない
    return rc.send === 'personal' ? 'ok' : 'unknown';
  }
  const index = () => { const com = companyRcs(Store.st.tx.values()); return rc => judge(rc, com, id => Store.st.tx.get(id)); };
  const kind = id => index()(Store.st.rc.get(id));
  const allowed = id => kind(id) === 'ok';
  function split(ids) {
    const k = index(), r = { ok: [], unknown: [], company: [] };
    for (const id of new Set(ids || [])) { const rc = Store.st.rc.get(id); if (rc && !rc.del) r[k(rc)].push(id); }
    return r;
  }
  function mark(ids, v) {
    for (const id of ids) { const rc = Store.st.rc.get(id); if (rc && (rc.send || null) !== v) { const o = Object.assign({}, rc); if (v) o.send = v; else delete o.send; Store.put('rc', o); } }
    if (v !== 'personal' && typeof AI !== 'undefined') AI.dropHeld(); // 送る準備をした画像の写しも捨てる
  }
  /* 送る準備をした写しと、元の領収書の対応。送る画面を開いている間に会社のものになった画像（もう一方の端末からの同期など）を、押した瞬間に止める */
  const made = new WeakMap();
  const track = (file, rcId) => { made.set(file, rcId); return file; };
  function still(files) {
    const k = index(); if (files.every(f => !made.has(f) || k(Store.st.rc.get(made.get(f))) === 'ok')) return true;
    toast('送る準備の後で、会社のもの・未確認になった画像があるため、送りません。画面を開き直してください', 'warn'); return false;
  }
  const WARN = '会社へ請求する領収書や、会社名・取引先・同僚の名前が写った画像は選ばないでください。';
  /* 送ってよい ID だけを返す。未確認があれば、1枚ずつ選ぶ画面を出す（閉じたら空＝何も送らない） */
  async function clear(ids) {
    const s = split(ids);
    if (s.company.length) toast('会社の領収書 ' + s.company.length + '枚は、外部の AI へ送りません', 'warn');
    if (!s.unknown.length) return s.ok;
    const add = await ask(s.unknown, s.ok.length);
    return add ? (ids || []).filter(id => s.ok.includes(id) || add.includes(id)) : [];
  }
  function ask(ids, nOk) {
    return new Promise(done => {
      const sel = new Set(), gone = new Set(), list = h('div', { class: 'stack', id: 'sg-list' }), go = btn('', { cls: 'primary big', id: 'sg-go', onclick: () => { const r = [...sel]; mark(r, 'personal'); finish(r); } });
      const label = () => { const n = sel.size; go.querySelector('span').textContent = n ? '選んだ' + n + '枚は個人のもの。次へ' + (nOk ? '（確認済み' + nOk + '枚と合わせて）' : '') : nOk ? '選ばずに、確認済みの' + nOk + '枚だけで次へ' : '個人のものを選んでください'; go.disabled = !n && !nOk; };
      const row = id => {
        const rc = Store.st.rc.get(id), t = rc.txId && Store.st.tx.get(rc.txId), f = (rc.ocr && rc.ocr.fields) || {};
        const main = h('button', { type: 'button', class: 'sg-pick', 'aria-pressed': 'false', onclick: () => { if (sel.has(id)) sel.delete(id); else sel.add(id); const on = sel.has(id); main.setAttribute('aria-pressed', String(on)); box.classList.toggle('picked', on); state.textContent = on ? '個人のもの（送る）' : '送らない'; label(); } },
          Receipts.thumb(rc, 'lg'), h('span', { class: 'tx-main' }, h('span', { class: 'tx-payee', text: (t && t.payee) || f.payee || '撮影 ' + fmtDate(localDate(rc.created || nowIso())) })));
        const state = h('span', { class: 'tx-sub', text: '送らない' }); main.lastChild.append(state);
        const box = h('div', { class: 'sg-row', 'data-rc': id }, main, h('div', { class: 'btn-row' },
          btn('大きく見る', { cls: 'sm', onclick: () => Receipts.view(Store.st.rc.get(id) || rc) }),
          btn('会社のもの', { cls: 'sm sg-company', onclick: () => { mark([id], 'company'); sel.delete(id); gone.add(id); box.remove(); label(); if (gone.size === ids.length && !nOk) finish(null); } })));
        return box;
      };
      let ended = false; const finish = r => { if (ended) return; ended = true; done(r); s.close(); };
      const s = Sheet.open({ title: '外部の AI へ送る前の確認', wide: true, onClose: () => finish(null), footer: h('div', { class: 'btn-row' }, go), body: h('div', { class: 'stack', id: 'sg-ask' },
        h('p', { text: 'まだ確かめていない画像が ' + ids.length + '枚あります。個人のものだけをタップして選んでください。選ばない画像は送りません。' }),
        h('p', { class: 'note warn-note', text: WARN }), list,
        h('p', { class: 'note', text: '選んだ画像には「個人のもの」の印が付き、次からは確認しません。印は領収書の「画像」の画面で変えられます。' })) });
      const more = lazyList(list, ids, row, { first: 60, step: 60, id: 'sg-more' }); if (more) list.after(more);
      label();
    });
  }
  /* カード利用明細を送る前の確認。明細には複数の利用が載るので、毎回確かめる */
  async function statement(cardId) {
    const c = cardId && Fin.cards(Store.st.settings).find(x => x.id === cardId);
    if (c && c.send === 'company') { toast('「' + c.name + '」は会社のカードなので、明細を外部の AI へ送りません。Excel・CSV の明細か、手入力をお使いください', 'warn'); return false; }
    const n = c ? Store.txs().filter(t => t.card === c.id && isCompanyTx(t)).length : 0;
    return confirmDlg('この明細を外部の AI へ送ってもよいですか？', { detail: (n ? 'このカードには、会社に請求する支出が ' + n + '件 登録されています。' : '') + '明細には、載っている利用がすべて（店名・日付・金額）含まれます。会社のカードの明細や、会社に関わる利用が載った明細は送らないでください。Excel・CSV の明細なら、AI を使わずに取り込めます。', ok: '会社の情報は無い。次へ', danger: true });
  }
  /* 領収書の画像の画面に出す、印の表示と変更 */
  function control(id) {
    const box = h('div', { class: 'stack', id: 'sg-ctl' });
    const draw = () => {
      clear0(box); const rc = Store.st.rc.get(id); if (!rc || rc.del) return; const k = kind(id), byTx = k === 'company' && rc.send !== 'company';
      box.append(h('span', { class: 'field-label', text: '外部の AI へ送ってよいか' }),
        byTx ? h('p', { class: 'note', id: 'sg-bytx', text: '会社負担または会社への立替の取引に付いているため、送りません。' }) : seg('sg-mark', [['', '未確認（送らない）'], ['personal', '個人のもの'], ['company', '会社のもの（送らない）']], rc.send || '', v => { mark([id], v || null); }));
    };
    draw(); return box;
  }
  const clear0 = el => { while (el.firstChild) el.firstChild.remove(); return el; };
  return { isCompanyTx, companyRcs, judge, index, kind, allowed, split, mark, track, still, clear, statement, control };
})();
if (typeof module !== 'undefined') module.exports = SendGuard;
