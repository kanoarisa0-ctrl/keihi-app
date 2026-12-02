/* forms.js — 取引の入力フォームと領収書の取り込み */
'use strict';
const Prefs = {
  get() { try { return JSON.parse(localStorage.getItem('kh_last') || '{}'); } catch (e) { return {}; } },
  set(p) { try { localStorage.setItem('kh_last', JSON.stringify(Object.assign(Prefs.get(), p))); } catch (e) { /* ignore */ } },
};

const Receipts = {
  blobs: new Map(),       // このセッションで取り込んだ元ファイル（OCR用）
  waiters: new Map(),     // rcId -> [callback]  OCR完了通知
  queue: Promise.resolve(),
  status(rc) {
    const t = rc.txId && Store.st.tx.get(rc.txId);
    if (t && !t.del) {
      if (Calc.isAdv(t)) return t.settle && t.settle.status === 'settled' ? 'settled' : 'wait';
      return 'done';
    }
    return rc.status === 'review' ? 'review' : 'new';
  },
  /* ファイル群を保存してOCRを予約。保存できた領収書の配列を返す。
     画像の保存を最優先にし、ハッシュ計算・圧縮・OCRのどこで問題が起きても、画像そのものは必ず残す。 */
  async addFiles(files, opts) {
    opts = opts || {};
    const out = [];
    for (const file of [...files]) {
      try {
        const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
        if (!isPdf && !/^image\//.test(file.type) && !/\.(jpe?g|png|heic|heif|webp)$/i.test(file.name || '')) { toast('対応していないファイルです: ' + (file.name || ''), 'err'); continue; }
        const hash = await Img.hash(file).catch(() => null);
        if (hash) {
          const dup = Store.rcs().find(r => r.hash === hash);
          if (dup && !(await confirmDlg('同じ領収書がすでに登録されています。もう一度追加しますか？', { detail: (dup.name || '') + '（' + fmtDate((dup.created || '').slice(0, 10)) + ' 登録）', ok: '追加する' }))) continue;
        }
        const id = uid('r');
        let blob;
        try { blob = isPdf ? new Blob([await file.arrayBuffer()], { type: 'application/pdf' }) : await Img.compress(file, 1800, 0.82); }
        catch (e) {
          console.error('[Receipts] 画像の圧縮に失敗。元データのまま保存します', e);
          blob = file; // 圧縮に失敗しても画像を失わないことを最優先し、元ファイルのまま保存する
        }
        let ref;
        try { ref = await Store.saveImage(id, blob); }
        catch (e) { toast('領収書を保存できませんでした（' + ((e && (e.message || e.code)) || '不明') + '）', 'err'); continue; }
        const rc = Store.put('rc', Object.assign({ id, status: 'new', hash, name: file.name || (isPdf ? 'receipt.pdf' : 'photo.jpg'), size: blob.size, txId: opts.txId || null }, ref));
        Receipts.blobs.set(id, blob);
        out.push(rc);
        Receipts.runOcr(id).catch(e => console.error('[Receipts] OCR起動エラー', e));
      } catch (e) {
        console.error('[Receipts] 領収書の取り込みに失敗', e);
        toast('領収書を取り込めませんでした（' + ((e && e.message) || '不明なエラー') + '）。画像は保存できていません。もう一度お試しください。', 'err');
      }
    }
    return out;
  },
  runOcr(id) {
    Receipts.queue = Receipts.queue.then(async () => {
      const rc0 = Store.st.rc.get(id); if (!rc0) return;
      let patch;
      try {
        const blob = Receipts.blobs.get(id) || await Store.imageBlob(rc0);
        if (!blob) throw new Error('画像を取得できません');
        const r = await Ocr.recognize(blob);
        patch = { ocr: { text: (r.text || '').slice(0, 3000), fields: r.fields, via: r.via, at: nowIso() }, ocrErr: null };
      } catch (e) {
        console.error('OCR', e);
        patch = { ocrErr: String((e && e.message) || e || 'OCR失敗').slice(0, 200) };
      }
      const cur = Store.st.rc.get(id); if (!cur) return;
      const next = Object.assign({}, cur, patch);
      if (patch.ocr && next.status === 'new') next.status = 'review';
      Store.put('rc', next);
      (Receipts.waiters.get(id) || []).forEach(f => { try { f(next); } catch (e) { /* ignore */ } });
      Receipts.waiters.delete(id);
    }).catch(e => console.error('[Receipts] runOcr queue error', e));
    return Receipts.queue;
  },
  onOcr(id, f) { const a = Receipts.waiters.get(id) || []; a.push(f); Receipts.waiters.set(id, a); },
  /* ファイル選択を開く。capture=true でカメラ起動。false なら写真ライブラリ・ファイルから選択（複数可） */
  pick({ capture, multiple }) {
    return new Promise((res, rej) => {
      try {
        const i = h('input', { type: 'file', accept: capture ? 'image/*' : 'image/*,application/pdf', multiple: !!multiple, style: { display: 'none' } });
        if (capture) i.setAttribute('capture', 'environment');
        i.addEventListener('change', () => { res([...i.files]); i.remove(); });
        i.addEventListener('cancel', () => { setTimeout(() => { if (!i.files.length) { res([]); i.remove(); } }, 400); });
        document.body.appendChild(i); i.click();
      } catch (e) { rej(e); }
    });
  },
  /* 撮影・写真選択→保存→（1枚ならそのまま支出フォームへ）。どの段階で失敗しても必ず結果をトーストで表示する */
  async capture(capture) {
    let files;
    try { files = await Receipts.pick({ capture, multiple: !capture }); }
    catch (e) { console.error('[Receipts] pick', e); toast((capture ? 'カメラ' : '写真・ファイル選択') + 'を開けませんでした（' + ((e && e.message) || '不明') + '）', 'err'); return; }
    if (!files.length) return;
    toast('領収書を保存しています…');
    let saved;
    try { saved = await Receipts.addFiles(files); }
    catch (e) { console.error('[Receipts] capture addFiles', e); toast('領収書の取り込み中にエラーが発生しました（' + ((e && e.message) || '不明') + '）', 'err'); return; }
    if (!saved.length) { toast('保存できる領収書がありませんでした', 'err'); return; }
    if (saved.length === 1) openTxForm('exp', null, { fromReceipt: saved[0] });
    else { toast(saved.length + '件を保存しました。読み取り後「確認待ち」に入ります', 'ok'); location.hash = 'receipts'; }
  },
  async view(rc) {
    const url = await Store.imageUrl(rc);
    const body = h('div', { class: 'viewer' });
    if (!url) body.appendChild(empty('画像を表示できません', '通信が回復すると表示されます'));
    else if ((rc.mime || '').includes('pdf')) body.appendChild(h('p', {}, h('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn', text: 'PDFを開く' })));
    else body.appendChild(h('img', { src: url, alt: '領収書画像', class: 'viewer-img' }));
    if (rc.ocr && rc.ocr.text) body.appendChild(h('details', { class: 'ocr-text' }, h('summary', { text: '読み取ったテキスト' }), h('pre', { text: rc.ocr.text })));
    Sheet.open({ title: rc.name || '領収書', body, wide: true });
  },
  thumb(rc, cls) {
    const box = h('span', { class: 'thumb ' + (cls || '') }, icon((rc.mime || '').includes('pdf') ? 'doc' : 'image'));
    if (!(rc.mime || '').includes('pdf')) Store.imageUrl(rc).then(u => { if (u) { clear(box).appendChild(h('img', { src: u, alt: '', loading: 'lazy' })); } }).catch(() => {});
    return box;
  },
};

function txDefaults(kind) {
  const p = Prefs.get(), S = Store.st.settings;
  if (kind === 'exp') return { kind, date: today(), cur: (p.cur && p.curAt && Date.now() - p.curAt < 86400000) ? p.cur : 'JPY', rate: 1, method: p.method || S.methods[0], burden: 'self', tax: 'review', taxRatio: 100, cat: '', receiptIds: [] };
  return { kind, date: today(), cur: 'JPY', rate: 1, payStatus: 'unpaid', incType: 'cash', incCls: 'misc', tax: 'review', cat: '', receiptIds: [] };
}

function openTxForm(kind, existing, pre) {
  pre = pre || {};
  const S = Store.st.settings, isNew = !existing, isExp = kind === 'exp';
  const t = Object.assign(txDefaults(kind), existing || {}, pre.values || {});
  t.receiptIds = [...(t.receiptIds || [])];
  if (isNew) t.id = uid('t');
  if (pre.fromReceipt && !t.receiptIds.includes(pre.fromReceipt.id)) t.receiptIds.push(pre.fromReceipt.id);
  const touched = new Set();
  const txs = Store.txs();
  const trips = Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || ''));
  const projs = Store.all('proj');
  const cats = (isExp ? S.expCats : S.incCats).map(c => c.name);

  const fAmount = inp('f-amount', 'text', t.amount || '', { inputmode: 'decimal', placeholder: '0', class: 'inp amount-inp', 'aria-label': '金額' });
  const fCur = sel('f-cur', S.currencies, t.cur, { 'aria-label': '通貨', class: 'inp cur-sel' });
  const fRate = inp('f-rate', 'text', t.cur !== 'JPY' ? (t.rate || '') : '', { inputmode: 'decimal', placeholder: '例 155.2' });
  const fJpy = inp('f-jpy', 'text', t.cur !== 'JPY' ? (t.jpy || '') : '', { inputmode: 'numeric' });
  const fBilled = inp('f-billed', 'text', t.billed || '', { inputmode: 'numeric', placeholder: '明細が届いたら入力' });
  const fDate = inp('f-date', 'date', t.date);
  const fPayee = inp('f-payee', 'text', t.payee || '', { list: 'dl-payee', placeholder: isExp ? '店舗名・支払先' : '支払元' });
  const fCat = sel('f-cat', [['', '選択してください'], ...cats], t.cat || '');
  const fDesc = inp('f-desc', 'text', t.desc || '', { list: 'dl-desc' });
  const fMemo = h('textarea', { id: 'f-memo', class: 'inp', rows: 2 }); fMemo.value = t.memo || '';
  const fTrip = sel('f-trip', [['', 'なし'], ...trips.map(x => [x.id, x.name])], t.tripId || '');
  const fProj = sel('f-proj', [['', 'なし'], ...projs.map(x => [x.id, x.name + (x.scope && x.scope !== '個人' ? '〔' + x.scope + '〕' : '')])], t.projId || '');
  const fTax = sel('f-tax', TAX, t.tax || 'review');
  const catHint = h('span', { class: 'field-hint', id: 'cat-hint' });
  const fxBox = h('div', { class: 'fx-box', hidden: t.cur === 'JPY' });
  const fxNote = h('p', { class: 'note', text: '為替レートはこの取引に保存され、後からレートが変わっても金額は変動しません。' });

  const amt = () => num(fAmount.value);
  function recalc(from) {
    const fx = fCur.value !== 'JPY';
    fxBox.hidden = !fx;
    if (!fx) return;
    if (from === 'jpy') { if (amt() > 0 && num(fJpy.value) > 0) fRate.value = String(Math.round(num(fJpy.value) / amt() * 10000) / 10000); }
    else if (num(fRate.value) > 0) fJpy.value = String(Math.round(amt() * num(fRate.value)));
  }
  /* 為替レートの自動取得（オンライン: 利用日時点のレート／オフライン・API障害時: 最後に取得できたレートを暫定使用） */
  let fxToken = 0;
  async function autoFetchRate() {
    const cur = fCur.value;
    if (cur === 'JPY') return;
    if (touched.has('rate') || touched.has('jpy')) return;               // 手入力済みなら上書きしない
    if (!isNew && t.rate && t.cur === cur) return;                        // 編集時の既存レートは自動では上書きしない
    const date = fDate.value || today();
    const myToken = ++fxToken;
    fxNote.textContent = '為替レートを自動取得しています…';
    fxNote.classList.remove('warn-note');
    const result = await FX.getRate(date, cur).catch(() => null);
    if (myToken !== fxToken || touched.has('rate') || touched.has('jpy')) return;
    if (!result) {
      if (S.rates[cur] > 0) {
        fRate.value = String(S.rates[cur]); recalc();
        fxNote.textContent = '暫定レート（前回この通貨で入力した値）です。確定したら修正してください。';
        fxNote.classList.add('warn-note');
      } else {
        // 別の通貨から切り替えた際に古いレート・円換算額が残らないよう、ここで必ずクリアする
        fRate.value = ''; fJpy.value = ''; recalc();
        fxNote.textContent = 'この通貨の為替レートを自動取得できませんでした。レートが不明でも保存はできます。後でカードの確定請求額を入力すると自動計算されます。';
        fxNote.classList.add('warn-note');
      }
      return;
    }
    fRate.value = String(result.rate); recalc();
    if (result.provisional) { fxNote.textContent = '暫定レート（' + fmtDate(result.asOf) + '時点・オフラインのため最後に取得できた値）です。通信が回復すると自動で更新されます。'; fxNote.classList.add('warn-note'); }
    else { fxNote.textContent = fmtDate(date) + ' 時点のレートを自動取得しました（frankfurter.app）。カードの確定請求額が分かったら修正できます。'; fxNote.classList.remove('warn-note'); }
  }
  fAmount.addEventListener('input', () => { touched.add('amount'); recalc(); });
  fRate.addEventListener('input', () => { touched.add('rate'); recalc(); fxNote.classList.remove('warn-note'); });
  fJpy.addEventListener('input', () => { touched.add('jpy'); recalc('jpy'); });
  fCur.addEventListener('change', () => {
    touched.add('cur');
    // 通貨を切り替えたら、まだ手入力していないレート・円換算額は一旦クリアしてから取得し直す（前の通貨の値の混入防止）
    if (!touched.has('rate')) fRate.value = '';
    if (!touched.has('jpy')) fJpy.value = '';
    recalc();
    autoFetchRate();
  });
  fBilled.addEventListener('input', () => { if (fCur.value !== 'JPY' && num(fBilled.value) > 0 && amt() > 0) { touched.add('rate'); fRate.value = String(Math.round(num(fBilled.value) / amt() * 10000) / 10000); recalc(); fxNote.textContent = 'カードの確定請求額から為替レートを計算しました。'; fxNote.classList.remove('warn-note'); } });
  fDate.addEventListener('input', () => { touched.add('date'); autoFetchRate(); });
  fCat.addEventListener('change', () => { touched.add('cat'); catHint.textContent = ''; if (!isExp) { const c = S.incCats.find(x => x.name === fCat.value); if (c && fCls) fCls.value = c.cls || 'misc'; } });
  function suggest(text) {
    if (touched.has('cat') || (!isNew && t.cat)) return;
    const s = Ocr.suggestCat(fPayee.value, text || '', txs, kind);
    if (s && cats.includes(s.cat)) { fCat.value = s.cat; catHint.textContent = '候補（' + s.why + '）— 変更できます'; if (!isExp) { const c = S.incCats.find(x => x.name === s.cat); if (c && fCls) fCls.value = c.cls || 'misc'; } }
  }
  fPayee.addEventListener('input', () => { touched.add('payee'); fPayee.classList.remove('needs-review'); });
  fPayee.addEventListener('change', () => suggest());
  if (isNew && fCur.value !== 'JPY') autoFetchRate();

  /* 支出専用 */
  let fBurden, fMethod, fSettle, fSelf, fRatio, settleField, fSettleDate, fSettleAmt, settleExtra;
  let fDue, fPaid, fPayStatus, fType, fCls;
  if (isExp) {
    fMethod = sel('f-method', S.methods, t.method);
    fSettle = sel('f-settle', SETTLE, (t.settle && t.settle.status) || 'unfiled');
    fSettleDate = inp('f-settle-date', 'date', (t.settle && t.settle.date) || '');
    fSettleAmt = inp('f-settle-amt', 'text', t.settle && t.settle.amount != null ? t.settle.amount : '', { inputmode: 'numeric', placeholder: '空欄なら支払額と同額' });
    settleExtra = h('div', { class: 'grid2', hidden: !(t.settle && t.settle.status === 'settled') }, field('精算日', fSettleDate), field('精算金額（円）', fSettleAmt));
    fSettle.addEventListener('change', () => { settleExtra.hidden = fSettle.value !== 'settled'; if (fSettle.value === 'settled' && !fSettleDate.value) fSettleDate.value = today(); });
    settleField = h('div', { hidden: !Calc.isAdv(t) }, field('精算状況', fSettle), settleExtra);
    fBurden = seg('f-burden', BURDENS.map(([v, l]) => [v, l.replace('その他団体への立替', '他団体立替').replace('会社への立替', '会社立替')]), t.burden, v => { settleField.hidden = !(v === 'adv_company' || v === 'adv_other'); });
    fSelf = inp('f-self', 'text', t.selfJpy != null ? t.selfJpy : '', { inputmode: 'numeric', placeholder: '自動計算' });
    fRatio = inp('f-ratio', 'number', t.taxRatio == null ? 100 : t.taxRatio, { min: 0, max: 100, inputmode: 'numeric' });
  } else {
    fDue = inp('f-due', 'date', t.dueDate || '');
    fPaid = inp('f-paid', 'date', t.paidDate || '');
    fPayStatus = seg('f-paystatus', [['unpaid', '未入金'], ['paid', '入金済み']], t.payStatus || 'unpaid', v => { if (v === 'paid' && !fPaid.value) fPaid.value = today(); });
    fType = seg('f-inctype', [['cash', '現金・振込'], ['inkind', '現物支援']], t.incType || 'cash');
    fCls = sel('f-cls', INC_CLS, t.incCls || 'misc');
  }

  /* 領収書パネル */
  const rcPanel = h('div', { class: 'rc-panel' });
  const ocrState = h('p', { class: 'note', id: 'ocr-state' });
  function applyOcr(rc) {
    const f = rc.ocr && rc.ocr.fields; if (!f) { if (rc.ocrErr) ocrState.textContent = '自動読み取りはできませんでした。画像は保存済みです。手入力してください。'; fDate.classList.add('needs-review'); fPayee.classList.add('needs-review'); return; }
    const filled = [], unsure = [];
    if (f.amount != null && !touched.has('amount') && !amt()) { fAmount.value = String(f.amount); filled.push('金額'); }
    if (f.cur && !touched.has('cur') && S.currencies.includes(f.cur) && fCur.value !== f.cur) { fCur.value = f.cur; recalc(); }
    if (f.date && !touched.has('date')) { fDate.value = f.date; filled.push('日付'); fDate.classList.remove('needs-review'); }
    else if (!touched.has('date')) { fDate.classList.add('needs-review'); unsure.push('日付'); }
    if (!touched.has('payee') && !fPayee.value) {
      const corrected = Ocr.correctPayee(f.payee, txs);
      if (corrected && corrected.payee) {
        fPayee.value = corrected.payee; filled.push('支払先');
        if (!corrected.confident) { fPayee.classList.add('needs-review'); unsure.push('支払先'); }
      } else if (f.payee) { fPayee.classList.add('needs-review'); unsure.push('支払先（読み取り結果が不確かです）'); }
    }
    if (f.desc && !fDesc.value) fDesc.value = f.desc;
    recalc(); suggest(rc.ocr.text);
    if (f.cur && f.cur !== 'JPY') autoFetchRate();
    const extra = [f.tax != null ? '税額 ' + f.tax : '', f.number ? '番号 ' + f.number : '', f.regNo ? '登録番号 ' + f.regNo : ''].filter(Boolean).join(' / ');
    ocrState.textContent = (filled.length ? '読み取り結果を入力しました（' + filled.join('・') + '）。' : '読み取れた項目がありませんでした。手入力してください。') +
      (unsure.length ? ' ⚠ ' + unsure.join('・') + ' は読み取りに自信がありません。必ず確認してください。' : '内容を確認してください。') + (extra ? ' ' + extra : '');
    if (f.number) { const d = Store.rcs().find(o => o.id !== rc.id && o.ocr && o.ocr.fields && o.ocr.fields.number === f.number && o.ocr.fields.amount === f.amount); if (d) ocrState.textContent += ' ※同じ領収書番号・金額の領収書が登録済みです。'; }
  }
  function drawRc() {
    clear(rcPanel);
    for (const rid of t.receiptIds) {
      const rc = Store.st.rc.get(rid); if (!rc) continue;
      rcPanel.appendChild(h('div', { class: 'rc-item' },
        h('button', { type: 'button', class: 'rc-open', 'aria-label': '領収書を表示', onclick: () => Receipts.view(Store.st.rc.get(rid) || rc) }, Receipts.thumb(rc)),
        h('div', { class: 'rc-acts' },
          btn('再読み取り', { cls: 'sm', onclick: () => { ocrState.textContent = '読み取り中…'; touched.clear(); Receipts.onOcr(rid, applyOcr); Receipts.runOcr(rid); } }),
          btn('外す', { cls: 'sm', onclick: () => { t.receiptIds = t.receiptIds.filter(x => x !== rid); drawRc(); } }))));
    }
    rcPanel.appendChild(h('div', { class: 'rc-add' },
      btn('撮影', { icon: 'camera', cls: 'sm', onclick: () => addRc(true) }), btn('写真・PDFを追加', { icon: 'image', cls: 'sm', onclick: () => addRc(false) })));
  }
  async function addRc(capture) {
    let files;
    try { files = await Receipts.pick({ capture, multiple: !capture }); }
    catch (e) { toast((capture ? 'カメラ' : '写真・ファイル選択') + 'を開けませんでした（' + ((e && e.message) || '不明') + '）', 'err'); return; }
    if (!files.length) return;
    let saved;
    try { saved = await Receipts.addFiles(files, { txId: isNew ? null : t.id }); }
    catch (e) { toast('領収書の取り込み中にエラーが発生しました（' + ((e && e.message) || '不明') + '）', 'err'); return; }
    for (const rc of saved) { t.receiptIds.push(rc.id); if (t.receiptIds.length === 1) { ocrState.textContent = '読み取り中…'; Receipts.onOcr(rc.id, applyOcr); } }
    drawRc();
  }
  drawRc();
  if (pre.fromReceipt) {
    const rc = Store.st.rc.get(pre.fromReceipt.id) || pre.fromReceipt;
    if (rc.ocr || rc.ocrErr) applyOcr(rc);
    else { ocrState.textContent = '読み取り中…（先に手入力しても構いません）'; Receipts.onOcr(rc.id, applyOcr); }
  }

  const body = h('form', { class: 'form', id: 'tx-form', onsubmit: e => { e.preventDefault(); save(); } },
    datalist('dl-payee', txs.filter(x => x.kind === kind).sort((a, b) => (b.date || '').localeCompare(a.date || '')).map(x => x.payee)),
    datalist('dl-desc', txs.filter(x => x.kind === kind).map(x => x.desc)),
    h('div', { class: 'amount-row' }, fAmount, fCur),
    h('div', { class: 'fx-box-wrap' }, (fxBox.append(h('div', { class: 'grid2' }, field('為替レート（1' + '通貨あたり円）', fRate), field('日本円換算額', fJpy)), fxNote), fxBox)),
    h('div', { class: 'grid-date-payee' }, field(isExp ? '利用日' : '発生日', fDate), field(isExp ? '支払先' : '支払元', fPayee)),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'カテゴリー' }), fCat, catHint),
    isExp ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '負担区分' }), fBurden) : h('div', { class: 'field' }, h('span', { class: 'field-label', text: '入金状況' }), fPayStatus),
    isExp ? settleField : null,
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: isExp ? '領収書' : '関連書類' }), rcPanel, ocrState),
    h('details', { class: 'more', open: !isNew && !pre.fromReceipt },
      h('summary', { text: '詳細項目' }),
      field('内容', fDesc),
      isExp ? h('div', { class: 'grid2' }, field('支払い方法', fMethod), field('実際のカード請求額（円）', fBilled)) : h('div', { class: 'grid2' }, field('入金予定日', fDue), field('実際の入金日', fPaid)),
      h('div', { class: 'grid2' }, field('大会・遠征', fTrip), field('プロジェクト', fProj)),
      isExp ? null : h('div', { class: 'field' }, h('span', { class: 'field-label', text: '収入の種類' }), fType),
      isExp ? null : field('所得の区分', fCls, '給与は副業収入・雑所得の集計に含めません'),
      isExp ? field('最終的な自己負担額（円）', fSelf, '空欄なら負担区分から自動計算。一部だけ補助が出た場合などに入力') : null,
      h('div', { class: 'grid2' }, field('確定申告上の取り扱い', fTax, 'アプリは判断しません。ご自身で設定してください'), isExp ? field('経費算入割合（%）', fRatio, '家事按分する場合') : null),
      field('メモ', fMemo)));

  const saveBtn = h('button', { type: 'submit', form: 'tx-form', class: 'btn primary big', id: 'tx-save', text: isNew ? '保存' : '変更を保存' });
  const foot = [saveBtn];
  if (!isNew) foot.unshift(h('button', { type: 'button', class: 'btn danger-text', id: 'tx-delete', text: '削除', onclick: async () => {
    if (await confirmDlg('この取引を削除しますか？', { detail: 'ごみ箱に移動します。メニュー「ごみ箱」から元に戻せます。', ok: '削除', danger: true })) { Store.trash('tx', t.id); sheet.close(); toast('ごみ箱に移動しました'); }
  } }));
  const sheet = Sheet.open({ title: (isNew ? '新規' : '') + (isExp ? '支出' : '収入') + (isNew ? '' : 'の編集'), body, footer: foot });
  if (isNew && !pre.fromReceipt) setTimeout(() => fAmount.focus(), 50);

  async function save() {
    const amount = amt();
    if (!(amount > 0)) { toast('金額を入力してください', 'err'); fAmount.focus(); return; }
    if (!fDate.value) { toast('日付を入力してください', 'err'); return; }
    const cur = fCur.value, fx = cur !== 'JPY';
    let rate = fx ? num(fRate.value) : 1, jpy = fx ? num(fJpy.value) : amount;
    if (fx && !(jpy > 0) && isExp && num(fBilled.value) > 0) { jpy = num(fBilled.value); rate = Math.round(jpy / amount * 10000) / 10000; }
    // 為替レートが分からなくても領収書・外貨金額は保存できる。「レート未確定」のまま登録し、後から修正できる
    const rateMissing = fx && !(jpy > 0);
    if (rateMissing) { rate = 0; jpy = 0; }
    const o = Object.assign({}, existing || {}, {
      id: t.id, kind, date: fDate.value, payee: fPayee.value.trim(), desc: fDesc.value.trim(), amount, cur, rate, jpy: Math.round(jpy), rateMissing: rateMissing || undefined,
      cat: fCat.value, tripId: fTrip.value || null, projId: fProj.value || null, tax: fTax.value, memo: fMemo.value.trim(), receiptIds: t.receiptIds,
    });
    if (isExp) {
      o.method = fMethod.value; o.burden = fBurden.value; o.billed = num(fBilled.value) || null;
      o.selfJpy = fSelf.value.trim() === '' ? null : num(fSelf.value);
      o.taxRatio = Math.min(100, Math.max(0, num(fRatio.value === '' ? 100 : fRatio.value)));
      if (Calc.isAdv(o)) {
        const prev = (existing && existing.settle) || {};
        o.settle = Object.assign({}, prev, { status: fSettle.value });
        if (fSettle.value === 'settled') { o.settle.date = fSettleDate.value || today(); o.settle.amount = fSettleAmt.value.trim() === '' ? null : num(fSettleAmt.value); }
      } else o.settle = null;
      Prefs.set({ method: o.method, cur, curAt: Date.now() });   // 外貨は24時間だけ次回の初期値にする（遠征中の連続入力用）
    } else {
      o.dueDate = fDue.value || null; o.paidDate = fPaid.value || null; o.payStatus = fPayStatus.value; o.incType = fType.value; o.incCls = fCls.value;
      if (o.payStatus === 'paid' && !o.paidDate) o.paidDate = today();
    }
    const dups = Calc.findDuplicates(o, Store.txs());
    if (dups.length && (isNew || existing.date !== o.date || existing.amount !== o.amount)) {
      const d = dups[0];
      if (!(await confirmDlg('同じ日付・金額の取引がすでに登録されています。重複していませんか？', { detail: fmtDate(d.date) + ' ' + (d.payee || '') + ' ' + money(d.amount, d.cur), ok: 'このまま保存' }))) return;
    }
    Store.put('tx', o);
    for (const rid of t.receiptIds) { const rc = Store.st.rc.get(rid); if (rc && rc.txId !== o.id) Store.put('rc', Object.assign({}, rc, { txId: o.id, status: 'review' })); }
    if (existing) for (const rid of (existing.receiptIds || [])) if (!t.receiptIds.includes(rid)) { const rc = Store.st.rc.get(rid); if (rc) Store.put('rc', Object.assign({}, rc, { txId: null })); }
    if (fx && rate > 0 && S.rates[cur] !== rate) Store.saveSettings({ rates: Object.assign({}, S.rates, { [cur]: rate }) });
    sheet.close();
    toast((isNew ? '保存しました' : '変更を保存しました') + (rateMissing ? '（為替レート未確定。後で修正してください）' : ''), rateMissing ? 'warn' : 'ok');
  }
  return sheet;
}

/* 「＋」ボタンのメニュー */
function openAddMenu() {
  const s = Sheet.open({ title: '追加', body: h('div', { class: 'add-menu' },
    h('button', { type: 'button', class: 'add-item primary', id: 'add-camera', onclick: () => { s.close(); Receipts.capture(true); } }, icon('camera', 28), h('span', {}, h('b', { text: '領収書を撮影' }), h('small', { text: '撮るだけで金額・日付を自動入力' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-file', onclick: () => { s.close(); Receipts.capture(false); } }, icon('image', 28), h('span', {}, h('b', { text: '写真・PDFから追加' }), h('small', { text: '複数選択できます' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-exp', onclick: () => { s.close(); openTxForm('exp'); } }, icon('exp', 28), h('span', {}, h('b', { text: '支出を手入力' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-inc', onclick: () => { s.close(); openTxForm('inc'); } }, icon('inc', 28), h('span', {}, h('b', { text: '収入を登録' })))) });
}
