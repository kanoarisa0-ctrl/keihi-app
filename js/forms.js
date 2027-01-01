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
    if (rc.keep) return 'keep'; // 領収書ではない画像（保管のみ・経費にしない）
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
          if (dup && !(await confirmDlg('同じ領収書がすでに登録されています。もう一度追加しますか？', { detail: (dup.name || '') + '（' + fmtDate(localDate(dup.created)) + ' 登録）', ok: '追加する' }))) continue;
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
        // 取引の編集中に追加した領収書は、その取引を保存した時点で紐付ける（キャンセル時に「登録済み」に見えないように）
        const rc = Store.put('rc', Object.assign({ id, status: 'new', hash, name: file.name || (isPdf ? 'receipt.pdf' : 'photo.jpg'), size: blob.size, txId: null }, opts.shot ? { shot: opts.shot } : {}, ref));
        try { await Store.written(id); }
        catch (e) { toast('領収書の記録を保存できませんでした（容量不足の可能性）。画像データは保存済みです。バックアップを作成してください。', 'err'); }
        Receipts.blobs.set(id, blob);
        out.push(rc);
        if (!opts.noOcr) Receipts.runOcr(id).catch(e => console.error('[Receipts] OCR起動エラー', e)); // まとめ取り込み（Shots）は専用の読み取りを使う
      } catch (e) {
        console.error('[Receipts] 領収書の取り込みに失敗', e);
        toast('領収書を取り込めませんでした（' + ((e && e.message) || '不明なエラー') + '）。画像は保存できていません。もう一度お試しください。', 'err');
      }
    }
    return out;
  },
  /* 撮影後の自動読み取り。opts.device=true は本人が「端末内OCR」を押したとき（設定に関係なく端末内OCRで読む） */
  runOcr(id, opts) {
    opts = opts || {};
    const notify = rc => { (Receipts.waiters.get(id) || []).forEach(f => { try { f(rc); } catch (e) { /* ignore */ } }); Receipts.waiters.delete(id); };
    Receipts.queue = Receipts.queue.then(async () => {
      const rc0 = Store.st.rc.get(id); if (!rc0) return;
      // 順番待ちの間に（通信回復後のまとめ読み取り等で）AIが読み取り済みになっていれば、二重に送らず・上書きもしない
      if (rc0.ai && rc0.ai.at) return;
      // AI（Claude API）が設定済み・オンライン・本人の同意済みなら先にAIで読み取る
      const may = SendGuard.allowed(id); // 個人のものと確かめていない画像は、自動でも送らない
      if (may && !opts.device && typeof AI !== 'undefined' && AI.shouldAutoRead()) {
        try { const r = await AI.readWithApi([id]); if (r.done || r.busy) return; } catch (e) { console.warn('[Receipts] AI読み取りに失敗', e); }
      }
      // 端末内OCRは任意の補助機能。初期設定では自動実行しない（画像は保存済みで「未処理」に残り、後でAIでまとめて読み取れる）
      if (!opts.device && !(typeof AI !== 'undefined' && AI.deviceOcrAuto())) { notify(Store.st.rc.get(id)); return; }
      let patch;
      try {
        const blob = Receipts.blobs.get(id) || await Store.imageBlob(rc0);
        if (!blob) throw new Error('画像を取得できません');
        const r = await Ocr.recognizeBest(blob, may);
        patch = { ocr: { text: (r.text || '').slice(0, 3000), fields: r.fields, via: r.via, at: nowIso() }, ocrErr: null };
      } catch (e) {
        console.error('OCR', e);
        patch = { ocrErr: String((e && e.message) || e || 'OCR失敗').slice(0, 200) };
      }
      const cur = Store.st.rc.get(id); if (!cur) return;
      const next = Object.assign({}, cur, patch);
      if (patch.ocr && next.status === 'new') next.status = 'review';
      Store.put('rc', next);
      notify(next);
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
  /* コピーした画像（スクリーンショット・Web の領収書など）を領収書として保存する（v2.11.0）。
     「貼り付け」ボタンはクリップボードを読み、読めない環境では貼り付け欄（長押し→ペースト／⌘V）と写真の選択を案内する */
  async savePasted(images) {
    if (!images || !images.length) return [];
    toast('貼り付けた画像を保存しています…');
    let saved;
    try { saved = await Receipts.addFiles(images); }
    catch (e) { toast('領収書の取り込み中にエラーが発生しました（' + ((e && e.message) || '不明') + '）', 'err'); return []; }
    if (!saved.length) { toast('保存できる画像がありませんでした', 'err'); return []; }
    if (saved.length === 1) openTxForm('exp', null, { fromReceipt: saved[0] });
    else { toast(saved.length + '件を保存しました。未処理の領収書から読み取れます', 'ok'); location.hash = 'receipts'; }
    return saved;
  },
  async paste() {
    const r = await Clip.read();
    if (r.images.length) return Receipts.savePasted(r.images);
    // 読めない（または画像が無い）ときは、貼り付け欄で受け取る
    const body = h('div', { class: 'stack', id: 'rc-paste-sheet' },
      h('p', { class: 'note' + (r.error ? ' warn-note' : ''), text: r.error ? Clip.helpText('画像') : 'クリップボードに画像がありません。領収書の画像（スクリーンショットなど）をコピーしてから、下の欄に貼り付けてください。' }),
      Clip.zone('rc-paste-zone', d => { if (!d.images.length) { toast('画像がありませんでした。画像をコピーしてから貼り付けてください', 'warn'); return; } s.close(); Receipts.savePasted(d.images); }));
    const s = Sheet.open({ title: 'コピーした画像を貼り付け', body, footer: h('div', { class: 'btn-row' }, btn('写真・PDFから選ぶ', { id: 'rc-paste-file', onclick: () => { s.close(); Receipts.capture(false); } })) });
  },
  async view(rc) {
    const url = await Store.imageUrl(rc);
    const body = h('div', { class: 'viewer' });
    if (!url) body.appendChild(empty('画像を表示できません', '通信が回復すると表示されます'));
    else if ((rc.mime || '').includes('pdf')) body.appendChild(h('p', {}, h('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn', text: 'PDFを開く' })));
    else body.appendChild(h('img', { src: url, alt: '領収書画像', class: 'viewer-img' }));
    if (rc.ocr && rc.ocr.text) body.appendChild(h('details', { class: 'ocr-text' }, h('summary', { text: '読み取ったテキスト' }), h('pre', { text: rc.ocr.text })));
    if (Store.st.rc.get(rc.id)) body.appendChild(SendGuard.control(rc.id));
    if (rc.shotRes && Array.isArray(rc.shotRes.entries)) body.appendChild(Receipts.shotResView(rc.shotRes));
    Sheet.open({ title: rc.name || '領収書', body, wide: true });
  },
  /* まとめ取り込みの読み取り結果（画像の種類と決済ごとの内容。確認画面で直した決済は元の読み取り結果も表示） */
  shotResView(r) {
    const DL = typeof ShotCore !== 'undefined' ? ShotCore.DOC_LABEL : {};
    const line = e => [e.date || '日付なし', e.time || '', e.payee || '（店名なし）', e.amount != null ? String(e.amount) + ' ' + (e.cur || '') : '', e.refund ? '返金' : '', e.card4 ? '****' + e.card4 : ''].filter(Boolean).join('  ');
    const text = (DL[r.docType] || r.docType || '') + (r.via ? '（' + (r.via === 'claude' ? 'Claude' : r.via === 'chatgpt' ? 'ChatGPT' : r.via) + '）' : '') + '\n' +
      (r.entries.length ? r.entries.map((e, i) => (i + 1) + '. ' + line(e) + (e.orig ? '\n   修正前: ' + line(Object.assign({}, e, e.orig)) : '')).join('\n') : '決済なし');
    return h('details', { class: 'ocr-text', id: 'rc-shot-res' }, h('summary', { text: 'まとめ取り込みの読み取り結果' }), h('pre', { text }));
  },
  /* 一覧用のサムネイル。画面に近づいてから縮小画像を読み込む（大量の領収書でも一覧がすぐ表示されるように） */
  thumb(rc, cls) {
    const box = h('span', { class: 'thumb ' + (cls || '') }, icon((rc.mime || '').includes('pdf') ? 'doc' : 'image'));
    if ((rc.mime || '').includes('pdf')) return box;
    const load = () => Store.thumbUrl(rc).then(u => { if (u) clear(box).appendChild(h('img', { src: u, alt: '', decoding: 'async' })); }).catch(() => {});
    if (typeof IntersectionObserver === 'undefined') { load(); return box; }
    const T = Receipts.thumbLoaders;
    if (!Receipts.thumbIO) Receipts.thumbIO = new IntersectionObserver(es => es.forEach(e => {
      if (!e.isIntersecting) return;
      Receipts.thumbIO.unobserve(e.target);
      const f = T.get(e.target); T.delete(e.target); if (f) f.load();
    }), { rootMargin: '400px 0px' });
    // 画面の作り直しで外れた（一度も表示されなかった）要素の監視を解除する
    const now = Date.now();
    if (T.size > 300) for (const [el, x] of [...T]) if (!el.isConnected && now - x.at > 3000) { Receipts.thumbIO.unobserve(el); T.delete(el); }
    T.set(box, { load, at: now });
    Receipts.thumbIO.observe(box);
    return box;
  },
  thumbIO: null,
  thumbLoaders: new Map(),
};

/* ---- 国名から通貨を推測する（遠征を選んだ時の通貨初期値に使う、あくまで提案で確定はしない） ---- */
/* 遠征の使用通貨: 遠征に設定した通貨を優先し、未設定なら国名から推測 */
function tripCurrency(trip, txs) { return (trip && trip.cur) || (trip && txs && tripDefaults(trip.id, txs).cur) || guessCountryCurrency(trip && trip.country); }
/* 遠征ごとの既定値の学習: その遠征で登録済みの支出から、よく使う外貨・支払方法（2件以上かつ6割以上のときだけ）と
   カテゴリーの利用順を求める。提案・並び順に使うだけで、領収書からの登録では支払方法を推測で入れない */
function tripDefaults(tripId, txs) {
  const out = { cur: null, method: null, cats: [] };
  if (!tripId) return out;
  const list = txs.filter(t => t.kind === 'exp' && t.tripId === tripId && !t.del);
  const top = (key, ok) => {
    const c = new Map(); let n = 0;
    for (const t of list) { const v = t[key]; if (!v || (ok && !ok(v))) continue; n++; c.set(v, (c.get(v) || 0) + 1); }
    const best = [...c].sort((a, b) => b[1] - a[1])[0];
    return best && best[1] >= 2 && best[1] / n >= 0.6 ? best[0] : null;
  };
  out.cur = top('cur', v => v !== 'JPY');
  out.method = top('method');
  const cc = new Map(); for (const t of list) if (t.cat) cc.set(t.cat, (cc.get(t.cat) || 0) + 1);
  out.cats = [...cc].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  return out;
}
function guessCountryCurrency(country) {
  const c = String(country || '').trim();
  if (!c) return null;
  const rules = [
    [/香港|hong\s*kong/i, 'HKD'], [/台湾|taiwan/i, 'TWD'], [/中国|china/i, 'CNY'],
    [/シンガポール|singapore/i, 'SGD'], [/韓国|korea/i, 'KRW'], [/タイ|thailand/i, 'THB'],
    [/アメリカ|米国|usa|united states/i, 'USD'], [/イギリス|英国|^uk$|united kingdom/i, 'GBP'],
    [/フランス|ドイツ|イタリア|スペイン|オランダ|ベルギー|オーストリア|ポルトガル|ギリシャ|france|germany|italy|spain/i, 'EUR'],
    [/オーストラリア|australia/i, 'AUD'], [/カナダ|canada/i, 'CAD'], [/スイス|switzerland/i, 'CHF'],
  ];
  for (const [re, cur] of rules) if (re.test(c)) return cur;
  return null;
}
/* 指定日時点で開催期間中の遠征を1件返す（複数ある場合は開始日が新しい方を優先） */
function tripActiveOn(trips, date) {
  const d = date || today();
  const hit = trips.filter(tr => tr.start && tr.end && tr.start <= d && d <= tr.end);
  return hit.sort((a, b) => (b.start || '').localeCompare(a.start || ''))[0] || null;
}
/* 利用頻度順に並べ替える（よく使う項目を先頭に出すため） */
function byUsage(values, txs, keyFn, kindFilter) {
  const cnt = new Map();
  for (const t of txs) { if (kindFilter && t.kind !== kindFilter) continue; const k = keyFn(t); if (k) cnt.set(k, (cnt.get(k) || 0) + 1); }
  return [...values].sort((a, b) => (cnt.get(b) || 0) - (cnt.get(a) || 0));
}

function txDefaults(kind) {
  const p = Prefs.get(), S = Store.st.settings;
  if (kind === 'exp') return { kind, date: today(), cur: (p.cur && p.curAt && Date.now() - p.curAt < 86400000) ? p.cur : 'JPY', rate: 1, method: p.method || '', burden: 'self', tax: 'review', taxRatio: 100, cat: '', receiptIds: [] };
  return { kind, date: today(), cur: 'JPY', rate: 1, payStatus: 'unpaid', incType: 'cash', incCls: 'misc', tax: 'review', cat: '', receiptIds: [] };
}

function openTxForm(kind, existing, pre) {
  pre = pre || {};
  const S = Store.st.settings, isNew = !existing, isExp = kind === 'exp';
  const fromReceipt = !!pre.fromReceipt;
  const t = Object.assign(txDefaults(kind), existing || {}, pre.values || {});
  t.receiptIds = [...(t.receiptIds || [])];
  if (isNew) t.id = uid('t');
  if (pre.fromReceipt && !t.receiptIds.includes(pre.fromReceipt.id)) t.receiptIds.push(pre.fromReceipt.id);
  // 領収書撮影を起点にした新規登録では、OCRでまだ分かっていない日付・支払い方法を勝手に確定しない。
  // 「撮影日をそのまま利用日にする」「前回の支払い方法を鵜呑みにする」ことを避けるため、ここでは空にしておく
  if (isNew && fromReceipt) { t.date = ''; if (isExp) t.method = ''; }

  const touched = new Set();
  const txs = Store.txs();
  const allTrips = Store.all('trip').sort((a, b) => (b.start || '').localeCompare(a.start || ''));
  const allProjs = Store.all('proj');
  const cats = (isExp ? S.expCats : S.incCats).map(c => c.name);
  let catPriority = byUsage(cats, txs, x => x.cat, kind);
  const methodPriority = isExp ? byUsage(S.methods, txs, x => x.method, 'exp') : [];
  const tripPriority = [...tripActiveOn(allTrips, today()) ? [tripActiveOn(allTrips, today()).id] : [], ...byUsage(allTrips.map(x => x.id), txs, x => x.tripId)];
  const projPriority = byUsage(allProjs.map(x => x.id), txs, x => x.projId);

  // 新規登録かつ未指定なら、今日時点で開催中の遠征を自動選択する（通貨の初期値にも反映する）
  if (isNew && !t.tripId) {
    const auto = tripActiveOn(allTrips, t.date || today());
    if (auto) {
      t.tripId = auto.id;
      if (!fromReceipt) {
        const cur = tripCurrency(auto, txs); if (cur && S.currencies.includes(cur) && t.cur === 'JPY') t.cur = cur;
        const m = isExp && tripDefaults(auto.id, txs).method; if (m && S.methods.includes(m)) t.method = m;
      }
    }
  }
  if (isExp && t.tripId) { const tc = tripDefaults(t.tripId, txs).cats.filter(c => cats.includes(c)); catPriority = [...tc, ...catPriority.filter(c => !tc.includes(c))]; }

  const fAmount = inp('f-amount', 'text', t.amount || '', { inputmode: 'decimal', placeholder: '0', class: 'inp amount-inp', 'aria-label': '金額' });
  const fRate = inp('f-rate', 'text', t.cur !== 'JPY' ? (t.rate || '') : '', { inputmode: 'decimal', placeholder: '例 155.2' });
  const fJpy = inp('f-jpy', 'text', t.cur !== 'JPY' ? (t.jpy || '') : '', { inputmode: 'numeric' });
  const fBilled = inp('f-billed', 'text', t.billed || '', { inputmode: 'numeric', placeholder: '明細が届いたら入力' });
  const fDate = inp('f-date', 'date', t.date);
  const fPayee = inp('f-payee', 'text', t.payee || '', { list: 'dl-payee', placeholder: isExp ? '店舗名・支払先' : '支払元' });
  const fDesc = inp('f-desc', 'text', t.desc || '', { list: 'dl-desc' });
  const fMemo = h('textarea', { id: 'f-memo', class: 'inp', rows: 2 }); fMemo.value = t.memo || '';
  const fTax = pickGrid('f-tax', TAX, t.tax || 'review');
  const catHint = h('span', { class: 'field-hint', id: 'cat-hint' });
  const fxBox = h('div', { class: 'fx-box', hidden: t.cur === 'JPY' });
  const fxNote = h('p', { class: 'note', text: '為替レートはこの取引に保存され、後からレートが変わっても金額は変動しません。' });
  let fCard = null, cardField = null, cardNote = null;
  const curLabel = h('span', { class: 'cur-label', text: t.cur });
  // 外貨のカード払い: 円の金額はカード明細を取り込むと確定する（為替レートの手入力は不要）
  cardNote = h('p', { class: 'note card-pending', id: 'f-card-pending', hidden: true, text: 'カード払い: カード請求額未確定。帰国後にカード明細を取り込むと、実際の円の請求額（手数料込み）で自動確定します。為替レートは入力しなくても保存できます。' });
  const isCardMethod = m => !!m && (/カード|クレジット/i.test(m) || Fin.cards(S).some(c => c.name === m));
  function updCardUi() {
    const m = fMethod ? fMethod.value : '', card = isExp && isCardMethod(m);
    if (cardField) cardField.hidden = !card;
    cardNote.hidden = !(card && fCur.value !== 'JPY' && !(num(fBilled.value) > 0));
  }
  function onMethodChange(v) {
    const c = Fin.cards(S).find(x => x.name === v);
    if (c && fCard && fCard.value !== c.id) fCard.set(c.id);
    updCardUi();
  }
  const fCur = pickGrid('f-cur', S.currencies.map(c => [c, c]), t.cur, { priority: S.currencies, onChange: () => onCurChange() });
  const fCat = pickGrid('f-cat', cats.map(c => [c, c]), t.cat || '', { priority: catPriority, headCount: 6, onChange: () => { touched.add('cat'); catHint.textContent = ''; if (!isExp) { const c = S.incCats.find(x => x.name === fCat.value); if (c && fCls) fCls.set(c.cls || 'misc'); } } });

  const amt = () => num(fAmount.value);
  function recalc(from) {
    curLabel.textContent = fCur.value;
    const fx = fCur.value !== 'JPY';
    fxBox.hidden = !fx;
    if (!fx) return;
    if (from === 'jpy') { if (amt() > 0 && num(fJpy.value) > 0) fRate.value = String(Math.round(num(fJpy.value) / amt() * 10000) / 10000); }
    else if (num(fRate.value) > 0) fJpy.value = String(Math.round(amt() * num(fRate.value)));
  }
  /* 為替レートの自動取得（オンライン: 利用日時点のレート／オフライン・API障害時: 最後に取得できたレートを暫定使用） */
  let fxToken = 0, lastFx = null; // lastFx: 自動取得したレートの取得元・基準日（保存時に記録する）
  async function autoFetchRate() {
    const cur = fCur.value;
    if (cur === 'JPY') return;
    if (touched.has('rate') || touched.has('jpy')) return;               // 手入力済みなら上書きしない
    if (!isNew && t.rate && t.cur === cur) return;                        // 編集時の既存レートは自動では上書きしない
    // 利用日が未入力なら取得しない（今日のレートを利用日のレートとして記録しないため。日付を入れたときに取得する）
    if (!fDate.value) { fxNote.textContent = '利用日を入れると為替レートを自動で取得します'; return; }
    const date = fDate.value;
    const myToken = ++fxToken;
    fxNote.textContent = '為替レートを自動取得しています…';
    fxNote.classList.remove('warn-note');
    const result = await FX.getRate(date, cur).catch(() => null);
    if (myToken !== fxToken || touched.has('rate') || touched.has('jpy')) return;
    if (!result) {
      if (S.rates[cur] > 0) {
        fRate.value = String(S.rates[cur]); recalc();
        lastFx = { rate: S.rates[cur], src: '前回の入力値', provisional: true, at: nowIso() }; // 手入力のレートとして確定させない（一括登録と同じ）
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
    lastFx = { rate: result.rate, src: 'frankfurter.app (ECB)', asOf: result.asOf, provisional: !!result.provisional, at: nowIso() };
    if (result.provisional) { fxNote.textContent = '暫定レート（' + fmtDate(result.asOf) + '時点・オフラインのため最後に取得できた値）です。通信が回復すると自動で更新されます。'; fxNote.classList.add('warn-note'); }
    else { fxNote.textContent = fmtDate(date) + ' 時点のレートを自動取得しました（frankfurter.app）。カードの確定請求額が分かったら修正できます。'; fxNote.classList.remove('warn-note'); }
  }
  function onCurChange() {
    touched.add('cur');
    if (!touched.has('rate')) fRate.value = '';
    if (!touched.has('jpy')) fJpy.value = '';
    recalc();
    autoFetchRate();
    updCardUi();
  }
  fAmount.addEventListener('input', () => { touched.add('amount'); recalc(); });
  fRate.addEventListener('input', () => { touched.add('rate'); recalc(); fxNote.classList.remove('warn-note'); });
  fJpy.addEventListener('input', () => { touched.add('jpy'); recalc('jpy'); });
  fBilled.addEventListener('input', () => { if (fCur.value !== 'JPY' && num(fBilled.value) > 0 && amt() > 0) { touched.add('rate'); fRate.value = String(Math.round(num(fBilled.value) / amt() * 10000) / 10000); recalc(); fxNote.textContent = 'カードの確定請求額から為替レートを計算しました。'; fxNote.classList.remove('warn-note'); } updCardUi(); });
  fDate.addEventListener('input', () => { touched.add('date'); fDate.classList.remove('needs-review'); autoFetchRate(); applyTripForDate(); });
  function suggest(text) {
    if (touched.has('cat') || (!isNew && t.cat)) return;
    const s = Ocr.suggestCat(fPayee.value, text || '', txs, kind);
    if (s && cats.includes(s.cat)) { fCat.set(s.cat); catHint.textContent = '候補（' + s.why + '）— 変更できます'; if (!isExp) { const c = S.incCats.find(x => x.name === s.cat); if (c && fCls) fCls.set(c.cls || 'misc'); } }
  }
  fPayee.addEventListener('input', () => { touched.add('payee'); fPayee.classList.remove('needs-review'); });
  fPayee.addEventListener('change', () => suggest());
  if (isNew && fCur.value !== 'JPY') autoFetchRate();

  /* 支出専用 */
  let fBurden, fMethod, fSettle, fSelf, fRatio, fOrg, orgField, settleField, fSettleDate, fSettleAmt, settleExtra;
  let fDue, fPaid, fPayStatus, fType, fCls, billBox;
  if (isExp) {
    fMethod = pickGrid('f-method', S.methods.map(m => [m, m]), t.method || '', { priority: methodPriority, noneLabel: null, onChange: v => { touched.add('method'); onMethodChange(v); } });
    // 登録したカード（名称と下4桁だけ）。カード払いのとき、どのカードかを選ぶ（明細の照合で使う）
    const myCards = Fin.cards(S);
    if (myCards.length) {
      fCard = pickGrid('f-card', myCards.map(c => [c.id, Fin.cardLabel(c)]), t.card || '', { noneLabel: '指定しない' });
      cardField = h('div', { class: 'field', id: 'f-card-field', hidden: true }, h('span', { class: 'field-label', text: 'どのカード' }), fCard);
    }
    const setMethod = fMethod.set; fMethod.set = v => { setMethod(v); onMethodChange(v); }; // 遠征・読み取りで自動選択されたときも表示を合わせる
    fSettleDate = inp('f-settle-date', 'date', (t.settle && t.settle.date) || '');
    fSettleAmt = inp('f-settle-amt', 'text', t.settle && t.settle.amount != null ? t.settle.amount : '', { inputmode: 'numeric', placeholder: '空欄なら申請額と同額' });
    settleExtra = h('div', { class: 'grid2', hidden: !(t.settle && t.settle.status === 'settled') }, field('精算日', fSettleDate), field('精算金額（円）', fSettleAmt));
    fSettle = pickGrid('f-settle', SETTLE, (t.settle && t.settle.status) || 'unfiled', { onChange: v => { settleExtra.hidden = v !== 'settled'; if (v === 'settled' && !fSettleDate.value) fSettleDate.value = today(); } });
    settleField = h('div', { hidden: !Calc.isAdv(t) }, field('精算状況', fSettle), settleExtra);
    // どの団体への立替か（任意）。前に入れた名前はボタンで選べる
    fOrg = inp('f-claimto', 'text', t.claimTo || '', { placeholder: '例：〇〇協会（空欄でもよい）' });
    orgField = h('div', { class: 'stack', hidden: t.burden !== 'adv_other' }, field('精算先の団体（任意）', fOrg, '入れておくと、経費精算の画面と精算書を団体ごとに分けられます'),
      (names => names.length ? h('div', { class: 'btn-row', id: 'f-claimto-names' }, names.slice(0, 6).map(n => btn(n, { cls: 'sm', onclick: () => { fOrg.value = n; fOrg.dispatchEvent(new Event('input', { bubbles: true })); } }))) : null)(Calc.claimOrgs(Store.txs())));
    fBurden = seg('f-burden', BURDENS.map(([v, l]) => [v, l.replace('その他団体への立替', '他団体立替').replace('会社への立替', '会社立替')]), t.burden, v => { settleField.hidden = !(v === 'adv_company' || v === 'adv_other'); orgField.hidden = v !== 'adv_other'; });
    fSelf = inp('f-self', 'text', t.selfJpy != null ? t.selfJpy : '', { inputmode: 'numeric', placeholder: '自動計算' });
    fRatio = inp('f-ratio', 'number', t.taxRatio == null ? 100 : t.taxRatio, { min: 0, max: 100, inputmode: 'numeric' });
    billBox = billFields(t, existing);
  } else {
    fDue = inp('f-due', 'date', t.dueDate || '');
    fPaid = inp('f-paid', 'date', t.paidDate || '');
    fPayStatus = seg('f-paystatus', [['unpaid', '未入金'], ['paid', '入金済み']], t.payStatus || 'unpaid', v => { if (v === 'paid' && !fPaid.value) fPaid.value = today(); });
    fType = seg('f-inctype', [['cash', '現金・振込'], ['inkind', '現物支援']], t.incType || 'cash');
    fCls = pickGrid('f-cls', INC_CLS, t.incCls || 'misc');
  }

  /* 大会・遠征／プロジェクト（ボタン選択＋その場で新規作成） */
  const tripAddBtn = h('button', { type: 'button', class: 'pick-btn add', onclick: () => openTripForm(null, tr => { fTrip.addOption([tr.id, tr.name], true); allTrips.unshift(tr); applyTripForDate(true); }) }, '＋ 新規遠征');
  const fTrip = pickGrid('f-trip', allTrips.map(x => [x.id, x.name]), t.tripId || '', { priority: tripPriority, headCount: Math.max(3, tripPriority.filter(id => allTrips.find(x => x.id === id && x.start && x.end && x.start <= today() && today() <= x.end)).length || 3), noneLabel: 'なし', extra: [tripAddBtn], onChange: () => { touched.add('trip'); applyTripForDate(true); } });
  function applyTripForDate(userPicked) {
    const tr = allTrips.find(x => x.id === fTrip.value); if (!tr) return;
    if (userPicked && !touched.has('cur')) {
      const cur = tripCurrency(tr, txs);
      if (cur && S.currencies.includes(cur) && cur !== fCur.value) { fCur.value = cur; fCur.set && fCur.set(cur); onCurChange(); }
    }
    if (userPicked && isExp && !fromReceipt && !touched.has('method') && fMethod) {
      const m = tripDefaults(tr.id, txs).method; if (m && S.methods.includes(m) && m !== fMethod.value) { fMethod.value = m; fMethod.set(m); }
    }
  }
  const projAddBtn = h('button', { type: 'button', class: 'pick-btn add', onclick: () => openProjForm(null, p => { fProj.addOption([p.id, p.name + (p.scope && p.scope !== '個人' ? '〔' + p.scope + '〕' : '')], true); }) }, '＋ 新規プロジェクト');
  // 管理区分（個人／会社／各プロジェクト）。通常はプロジェクトに従い、必要な取引だけ個別に指定する
  const scopeOf = () => { const p = allProjs.find(x => x.id === fProj.value); return (p && p.scope) || '個人'; };
  const fScope = pickGrid('f-scope', (S.scopes || ['個人']).map(x => [x, x]), t.scope || '', { noneLabel: 'プロジェクトに従う' });
  const fProj = pickGrid('f-proj', allProjs.map(x => [x.id, x.name + (x.scope && x.scope !== '個人' ? '〔' + x.scope + '〕' : '')]), t.projId || '', { priority: projPriority, headCount: 3, noneLabel: 'なし', extra: [projAddBtn] });

  /* 領収書パネル */
  const rcPanel = h('div', { class: 'rc-panel' });
  const ocrState = h('p', { class: 'note', id: 'ocr-state' });
  function applyOcr(rc) {
    const f = rc.ocr && rc.ocr.fields;
    if (!f) {
      ocrState.textContent = rc.ocrErr ? '自動読み取りはできませんでした（' + rc.ocrErr + '）。画像は保存済みです。手入力してください。'
        : (rc.aiErr ? 'AIで読み取れませんでした（' + rc.aiErr + '）。' : '画像を保存しました。') + QUICK_NOTE;
      fDate.classList.add('needs-review'); return;
    }
    const filled = [], unsure = [];
    if (f.amount != null && !touched.has('amount') && !amt()) { fAmount.value = String(f.amount); filled.push('金額'); }
    if (f.cur && !touched.has('cur') && S.currencies.includes(f.cur) && fCur.value !== f.cur) { fCur.value = f.cur; fCur.set(f.cur); recalc(); }
    if (f.date && !touched.has('date')) {
      fDate.value = f.date; filled.push('日付'); fDate.classList.toggle('needs-review', f.dateConfident === false);
      if (f.dateConfident === false) unsure.push('日付（月日のみ判読・年は推定）');
      applyTripForDate();
    } else if (!touched.has('date')) { fDate.classList.add('needs-review'); unsure.push('日付'); }
    if (!touched.has('payee') && !fPayee.value) {
      const corrected = Ocr.correctPayee(f.payee, txs, S.payeeLearned);
      if (corrected && corrected.payee) {
        fPayee.value = corrected.payee; filled.push('支払先');
        if (!corrected.confident || f.lowQuality) { fPayee.classList.add('needs-review'); unsure.push('支払先'); }
      } else if (f.payee) { fPayee.classList.add('needs-review'); unsure.push('支払先（読み取り結果が不確かです）'); }
    }
    if (isExp && f.method && !touched.has('method') && !fMethod.value) {
      const map = { cash: '現金', card: 'クレジットカード', emoney: '電子決済' };
      const label = map[f.method];
      if (label && S.methods.includes(label)) { fMethod.value = label; fMethod.set(label); filled.push('支払い方法'); }
    }
    if (f.desc && !fDesc.value) fDesc.value = f.desc;
    recalc();
    if (f.cat && cats.includes(f.cat) && !touched.has('cat') && (isNew || !t.cat)) { fCat.set(f.cat); catHint.textContent = '候補（AIの読み取り）— 変更できます'; }
    else suggest(rc.ocr.text);
    if (f.cur && f.cur !== 'JPY') autoFetchRate();
    const extra = [f.tax != null ? '税額 ' + f.tax : '', f.number ? '番号 ' + f.number : '', f.regNo ? '登録番号 ' + f.regNo : ''].filter(Boolean).join(' / ');
    const viaLabel = { claude: 'AI（Claude）', chatgpt: 'AI（ChatGPT）' }[rc.ocr.via];
    ocrState.textContent = (viaLabel ? viaLabel + 'で読み取りました。' : '') + (filled.length ? '読み取り結果を入力しました（' + filled.join('・') + '）。' : '読み取れた項目がありませんでした。手入力してください。') +
      (unsure.length ? ' ⚠ ' + unsure.join('・') + ' は確認してください。' : '内容を確認してください。') + (f.lowQuality ? ' 画像が不鮮明なため、他の項目もあわせてご確認ください。' : '') + (extra ? ' ' + extra : '');
    if (f.number) { const d = Store.rcs().find(o => o.id !== rc.id && o.ocr && o.ocr.fields && o.ocr.fields.number === f.number && o.ocr.fields.amount === f.amount); if (d) ocrState.textContent += ' ※同じ領収書番号・金額の領収書が登録済みです。'; }
  }
  // 本人が入力済みの項目（利用日・通貨）は、後から読み取りを実行しても変えない
  function keepEntered() { if (fDate.value) touched.add('date'); if (amt() > 0 || fCur.value !== 'JPY') touched.add('cur'); }
  const QUICK_NOTE = '金額・通貨・利用日・カテゴリー・負担区分だけで登録できます（支払先などは任意。後でAIでまとめて補完できます）。';
  /* 領収書をAIで読み取る（入力画面から直接）。結果はこの画面の空欄にだけ入る（入力済みの項目は変えない） */
  async function readVia(kind, rid) {
    if (fBurden && (fBurden.value === 'company' || fBurden.value === 'adv_company')) { toast('会社負担・会社への立替の領収書は、外部の AI へ送りません。手入力か端末内OCR をお使いください', 'warn'); return; }
    keepEntered();
    Receipts.onOcr(rid, applyOcr);
    if (kind === 'gpt') { ocrState.textContent = 'ChatGPT に送ります。回答をコピーして戻り「コピーした回答を取り込む」を押すと、この画面に入力されます。'; await AI.startChatgpt([rid]); }
    else await AI.readOne(rid);
  }
  /* 撮影直後の「読み取り方法」：ChatGPT／AI自動（API）／手入力／画像だけ保存。
     オンラインで API 未設定なら ChatGPT、API 設定済みなら API、オフラインなら手入力・画像だけ保存を先頭（強調）にする */
  const choiceBox = h('div', { class: 'read-choice', id: 'read-choice' });
  let chosen = '';
  function drawChoice() {
    if (!(isNew && isExp && fromReceipt)) return;
    clear(choiceBox);
    const rid = t.receiptIds[0];
    const on = navigator.onLine !== false, api = typeof AI !== 'undefined' && AI.apiConfigured();
    const opt = {
      gpt: ['rc-choice-gpt', 'ChatGPTで読み取る', on ? '追加費用なし。結果をこの画面に入力' : 'オフライン中は使えません', !on, () => { chosen = 'gpt'; drawChoice(); readVia('gpt', rid); }],
      api: ['rc-choice-api', 'AI自動読み取り（API）', !api ? '未設定（設定すると撮るだけで自動入力）' : !on ? 'オフライン中は使えません' : AI.isReading(rid) ? '読み取り中…（結果はこの画面に入力）' : AI.loggedIn() ? 'Claude で自動入力' : 'ログインの期限切れ。押すと Face ID で確認して読み取り', api && !on, () => { chosen = 'api'; drawChoice(); readVia('api', rid); }],
      manual: ['rc-choice-manual', '手入力', '金額・通貨・利用日・カテゴリー・負担区分だけで登録', false, () => { chosen = 'manual'; drawChoice(); ocrState.textContent = QUICK_NOTE; fAmount.focus(); }],
      image: ['tx-image-only', '画像だけ保存', '取引は作らず「未処理」に残す。後で入力・まとめて読み取り', false, () => {
        // 領収書の画像は撮影時に保存済み。取引は作らず「未処理」に残し、後で入力・AIでまとめて読み取る
        finished = true; clearDraft(); sheet.close(); toast('画像を保存しました。領収書の「未処理」から後で入力・AIで読み取れます', 'ok');
      }],
    };
    const order = !on ? ['manual', 'image', 'gpt', 'api'] : api ? ['api', 'gpt', 'manual', 'image'] : ['gpt', 'manual', 'image', 'api'];
    choiceBox.append(h('span', { class: 'field-label', text: '読み取り方法を選ぶ' + (on ? '' : '（オフライン）') }),
      h('div', { class: 'choice-grid' }, order.map((k, i) => { const [id, label, sub, dis, fn] = opt[k];
        return h('button', { type: 'button', class: 'choice-btn' + (i === 0 ? ' primary' : '') + (chosen === k ? ' on' : ''), id, 'data-k': k, disabled: dis, onclick: fn }, h('b', { text: label }), h('small', { text: sub })); })));
  }
  drawChoice();
  window.addEventListener('online', drawChoice); window.addEventListener('offline', drawChoice);
  function drawRc() {
    clear(rcPanel);
    for (const rid of t.receiptIds) {
      const rc = Store.st.rc.get(rid); if (!rc) continue;
      rcPanel.appendChild(h('div', { class: 'rc-item' },
        h('button', { type: 'button', class: 'rc-open', 'aria-label': '領収書を表示', onclick: () => Receipts.view(Store.st.rc.get(rid) || rc) }, Receipts.thumb(rc)),
        h('div', { class: 'rc-acts' },
          btn('ChatGPT', { cls: 'sm', id: 'rc-gpt-read', icon: 'spark', onclick: () => readVia('gpt', rid) }),
          btn('AI自動（API）', { cls: 'sm', id: 'rc-ai-read', onclick: () => readVia('api', rid) }),
          btn('端末内OCR', { cls: 'sm', id: 'rc-device-ocr', onclick: () => { ocrState.textContent = '端末内OCRで読み取り中…'; keepEntered(); Receipts.onOcr(rid, applyOcr); Receipts.runOcr(rid, { device: true }); } }),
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
    // 保存したときに紐付ける（取り消した場合に、取引に載らない「登録済み」の領収書を残さない）
    try { saved = await Receipts.addFiles(files, { txId: null }); }
    catch (e) { toast('領収書の取り込み中にエラーが発生しました（' + ((e && e.message) || '不明') + '）', 'err'); return; }
    for (const rc of saved) { t.receiptIds.push(rc.id); if (t.receiptIds.length === 1) { ocrState.textContent = autoReading() ? '読み取り中…' : '画像を保存しました。'; Receipts.onOcr(rc.id, applyOcr); } }
    drawRc();
  }
  drawRc();
  const autoApi = () => AI.shouldAutoRead() && SendGuard.allowed(t.receiptIds[0]);
  function autoReading() { return typeof AI !== 'undefined' && (autoApi() || AI.deviceOcrAuto()); }
  if (pre.fromReceipt) {
    const rc = Store.st.rc.get(pre.fromReceipt.id) || pre.fromReceipt;
    if (rc.ocr || rc.ocrErr) applyOcr(rc);
    else if (autoReading()) { ocrState.textContent = '読み取り中…（先に手入力しても構いません）'; if (autoApi()) { chosen = 'api'; drawChoice(); } Receipts.onOcr(rc.id, r => { applyOcr(r); drawChoice(); }); }
    else { applyOcr(rc); Receipts.onOcr(rc.id, applyOcr); }
  }

  const body = h('form', { class: 'form', id: 'tx-form', onsubmit: e => { e.preventDefault(); save(); } },
    datalist('dl-payee', txs.filter(x => x.kind === kind).sort((a, b) => (b.date || '').localeCompare(a.date || '')).map(x => x.payee)),
    datalist('dl-desc', txs.filter(x => x.kind === kind).map(x => x.desc)),
    isNew && isExp && fromReceipt ? choiceBox : null,
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: isExp ? '領収書' : '関連書類' }), rcPanel, ocrState),
    h('div', { class: 'amount-row' }, fAmount, curLabel),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '通貨' }), fCur),
    h('div', { class: 'fx-box-wrap' }, (fxBox.append(h('div', { class: 'grid2' }, field('為替レート（1通貨あたり円）', fRate), field('日本円換算額', fJpy)), fxNote, cardNote), fxBox)),
    h('div', { class: 'grid-date-payee' }, field(isExp ? '利用日' : '発生日', fDate), field(isExp ? '支払先' : '支払元', fPayee)),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'カテゴリー' }), fCat, catHint),
    isExp ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '負担区分' }), fBurden) : h('div', { class: 'field' }, h('span', { class: 'field-label', text: '入金状況' }), fPayStatus),
    isExp ? orgField : null,
    isExp ? settleField : null,
    isExp ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '支払い方法' }), fMethod) : null,
    isExp ? cardField : null,
    isExp && billBox.prominent ? billBox.el : null,
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '大会・遠征' }), fTrip),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'プロジェクト' }), fProj),
    h('details', { class: 'more' },
      h('summary', { text: '詳細設定（通常は開かなくて登録できます）' }),
      field('内容', fDesc),
      isExp ? field('実際のカード請求額（円）', fBilled) : h('div', { class: 'grid2' }, field('入金予定日', fDue), field('実際の入金日', fPaid)),
      isExp ? null : h('div', { class: 'field' }, h('span', { class: 'field-label', text: '収入の種類' }), fType),
      isExp ? null : field('所得の区分', fCls, '給与は副業収入・雑所得の集計に含めません'),
      isExp ? field('最終的な自己負担額（円）', fSelf, '空欄なら負担区分から自動計算。一部だけ補助が出た場合などに入力') : null,
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: '管理区分' }), fScope, h('span', { class: 'field-hint', text: '「個人」以外の取引は個人の収支に含めません。通常はプロジェクトの管理区分（' + scopeOf() + '）に従います' })),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: '確定申告上の取り扱い' }), fTax, h('span', { class: 'field-hint', text: 'アプリは判断しません。ご自身で設定してください' })),
      isExp ? field('経費算入割合（%）', fRatio, '家事按分する場合') : null,
      isExp && !billBox.prominent ? billBox.el : null,
      isExp ? billBox.book : null,
      field('メモ', fMemo)));

  const saveBtn = h('button', { type: 'submit', form: 'tx-form', class: 'btn primary big', id: 'tx-save', text: isNew ? '保存' : '変更を保存' });
  const foot = [saveBtn];
  if (isNew && isExp) foot.unshift(h('button', { type: 'button', class: 'btn big', id: 'tx-save-next', text: '保存して次を撮影', onclick: async () => { if (await save(true)) Receipts.capture(true); } }));
  if (!isNew) foot.unshift(h('button', { type: 'button', class: 'btn danger-text', id: 'tx-delete', text: '削除', onclick: async () => {
    if (await confirmDlg('この取引を削除しますか？', { detail: 'ごみ箱に移動します。メニュー「ごみ箱」から元に戻せます。', ok: '削除', danger: true })) { finished = true; clearDraft(); Store.trash('tx', t.id); sheet.close(); toast('ごみ箱に移動しました'); }
  } }));
  /* ---- 入力途中の内容の自動保存（下書き）と、誤って閉じたときの確認 ----
     本人が入力・タップしたときだけ下書きを保存する（OCR・AIによる自動入力だけでは保存・確認しない）。
     アプリが終了・再読み込みされても、次に同じ種類の入力画面を開いたときに復元できる */
  const DRAFT_KEY = 'kh_draft_tx';
  const draftVals = () => ({ amount: fAmount.value, rate: fRate.value, jpy: fJpy.value, billed: fBilled.value, date: fDate.value, payee: fPayee.value, desc: fDesc.value, memo: fMemo.value,
    cur: fCur.value, cat: fCat.value, tax: fTax.value, method: fMethod ? fMethod.value : '', burden: fBurden ? fBurden.value : '', trip: fTrip.value, proj: fProj.value, scope: fScope.value });
  let userEdited = false, finished = false;
  const writeDraft = debounce(() => { if (finished || !userEdited) return; try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ kind, id: t.id, isNew, rcIds: [...t.receiptIds], values: draftVals(), at: nowIso() })); } catch (e) { /* 容量不足等 */ } }, 300);
  const markEdited = e => { if (!e.isTrusted) return; if (e.type === 'click' && !(e.target.closest && e.target.closest('.pick-btn, .seg button, button[role=radio]'))) return; userEdited = true; writeDraft(); };
  body.addEventListener('input', markEdited); body.addEventListener('change', markEdited); body.addEventListener('click', markEdited);
  const clearDraft = () => { try { const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); if (d && d.id === t.id) localStorage.removeItem(DRAFT_KEY); } catch (e) { /* ignore */ } };
  (() => {
    let d = null; try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { /* ignore */ }
    if (!d || d.kind !== kind || Date.now() - Date.parse(d.at) > 7 * 86400000) return;
    const sameTarget = isNew ? (d.isNew && JSON.stringify(d.rcIds || []) === JSON.stringify(t.receiptIds)) : d.id === t.id;
    if (!sameTarget) return;
    const box = h('div', { class: 'banner info', id: 'draft-banner' }, h('span', { text: '前回入力途中の内容があります（' + fmtDate(localDate(d.at)) + ' ' + new Date(d.at).toTimeString().slice(0, 5) + '）' }),
      h('span', { class: 'btn-row' },
        h('button', { type: 'button', class: 'link', id: 'draft-restore', text: '復元する', onclick: () => {
          const v = d.values || {};
          const setIn = (el, x) => { if (el && x != null) el.value = x; };
          setIn(fAmount, v.amount); setIn(fRate, v.rate); setIn(fJpy, v.jpy); setIn(fBilled, v.billed); setIn(fDate, v.date); setIn(fPayee, v.payee); setIn(fDesc, v.desc); setIn(fMemo, v.memo);
          for (const [g, x] of [[fCur, v.cur], [fCat, v.cat], [fTax, v.tax], [fMethod, v.method], [fTrip, v.trip], [fProj, v.proj], [fScope, v.scope]]) if (g && x != null && g.set) g.set(x);
          if (fBurden && v.burden) { if (fBurden.set) fBurden.set(v.burden); else fBurden.value = v.burden; }
          ['amount', 'date', 'payee', 'cur', 'cat', 'method'].forEach(k => touched.add(k));
          t.id = d.id; recalc(); box.remove(); userEdited = true; writeDraft(); toast('入力途中の内容を復元しました', 'ok');
        } }),
        h('button', { type: 'button', class: 'link', id: 'draft-discard', text: '破棄', onclick: () => { localStorage.removeItem(DRAFT_KEY); box.remove(); } })));
    body.insertBefore(box, body.firstChild);
  })();
  // 開いている入力画面の領収書（ChatGPT の回答をこの画面に直接入れるかの判断に使う）
  const formRc = () => [...t.receiptIds];
  Receipts.formRc = formRc;
  const sheet = Sheet.open({ title: (isNew ? '新規' : '') + (isExp ? '支出' : '収入') + (isNew ? '' : 'の編集'), body, footer: foot,
    onClose: () => {
      window.removeEventListener('online', drawChoice); window.removeEventListener('offline', drawChoice);
      if (Receipts.formRc === formRc) Receipts.formRc = null;
      for (const [id, list] of Receipts.waiters) { const rest = list.filter(f => f !== applyOcr); if (rest.length) Receipts.waiters.set(id, rest); else Receipts.waiters.delete(id); } // 閉じた画面への入力待ちを残さない
    },
    confirmClose: async () => {
      if (!userEdited || finished) return true;
      const ok = await confirmDlg('入力中の内容を破棄しますか？', { detail: '「入力に戻る」を押すと続きから入力できます。', ok: '破棄する', cancel: '入力に戻る', danger: true });
      if (ok) clearDraft();
      return ok;
    } });
  updCardUi();
  // 開いた直後に金額欄へカーソルを置く。ただし、その前に本人が別の欄をタップしていたら奪わない
  // （入力中の文字が金額欄に入ってしまう不具合の対策。real-e2e 3 の「支払先が空になる」まれな失敗の原因）
  if (isNew && !pre.fromReceipt) setTimeout(() => { const a = document.activeElement; if (!(a && a !== fAmount && body.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) fAmount.focus(); }, 50);

  async function save(keepGoing) {
    const amount = amt();
    if (!(amount > 0)) { toast('金額を入力してください', 'err'); fAmount.focus(); return false; }
    if (!fDate.value) { toast('利用日を入力してください', 'err'); return false; }
    const cur = fCur.value, fx = cur !== 'JPY';
    let rate = fx ? num(fRate.value) : 1, jpy = fx ? num(fJpy.value) : amount;
    if (fx && !(jpy > 0) && isExp && num(fBilled.value) > 0) { jpy = num(fBilled.value); rate = Math.round(jpy / amount * 10000) / 10000; }
    // 為替レートが分からなくても領収書・外貨金額は保存できる。「レート未確定」のまま登録し、後から修正できる
    const rateMissing = fx && !(jpy > 0);
    if (rateMissing) { rate = 0; jpy = 0; }
    const o = Object.assign({}, existing || {}, {
      id: t.id, kind, date: fDate.value, payee: fPayee.value.trim(), desc: fDesc.value.trim(), amount, cur, rate, jpy: Math.round(jpy), rateMissing: rateMissing || undefined,
      cat: fCat.value, tripId: fTrip.value || null, projId: fProj.value || null, scope: fScope.value || undefined,
      src: (existing && existing.src) || (t.receiptIds.length ? 'receipt' : 'manual'), tax: fTax.value, memo: fMemo.value.trim(), receiptIds: t.receiptIds,
    });
    if (isExp) {
      o.method = fMethod.value; o.burden = fBurden.value; o.billed = num(fBilled.value) || null;
      if (fCard && cardField && !cardField.hidden) { if (fCard.value) o.card = fCard.value; else delete o.card; } else if (!isCardMethod(o.method)) delete o.card;
      o.selfJpy = fSelf.value.trim() === '' ? null : num(fSelf.value);
      o.taxRatio = Math.min(100, Math.max(0, num(fRatio.value === '' ? 100 : fRatio.value)));
      if (o.burden === 'adv_other' && fOrg.value.trim()) o.claimTo = fOrg.value.trim(); else delete o.claimTo;
      if (Calc.isAdv(o)) {
        const prev = (existing && existing.settle) || {};
        o.settle = Object.assign({}, prev, { status: fSettle.value });
        // 未申請から進めるときに、自己負担を除いた額で申請したことを残す（すでに申請した分の額は変えない）
        if (!prev.status || prev.status === 'unfiled') { delete o.settle.net; if (fSettle.value !== 'unfiled' && o.selfJpy != null) o.settle.net = true; }
        if (fSettle.value === 'settled') { o.settle.date = fSettleDate.value || today(); o.settle.amount = fSettleAmt.value.trim() === '' ? null : num(fSettleAmt.value); }
      } else o.settle = null;
      billBox.apply(o);
      if (o.method) Prefs.set({ method: o.method, cur, curAt: Date.now() });   // 外貨は24時間だけ次回の初期値にする（遠征中の連続入力用）
    } else {
      o.dueDate = fDue.value || null; o.paidDate = fPaid.value || null; o.payStatus = fPayStatus.value; o.incType = fType.value; o.incCls = fCls.value;
      if (o.payStatus === 'paid' && !o.paidDate) o.paidDate = today();
    }
    if (fx && rate > 0) o.fxSource = lastFx && lastFx.rate === rate ? lastFx : (existing && existing.rate === rate && existing.fxSource) || { src: '手入力・カード請求額', at: nowIso() };
    else if (!fx) delete o.fxSource;
    const rf = t.receiptIds.map(id => Store.st.rc.get(id)).map(r => r && r.ocr && r.ocr.fields).find(Boolean);
    if (rf && isNew) { if (rf.time && !o.time) o.time = rf.time; if (rf.taxRate != null && o.taxRate == null) o.taxRate = rf.taxRate; }
    // 二重計上の防止: カード明細から（領収書なしで）登録済みの同じ支出があれば、新しく作らずに領収書をそちらへ紐付ける
    let twinLinked = false;
    if (isNew && isExp && t.receiptIds.length) {
      const tw = Fin.findCardTwin(o, Store.txs());
      if (tw && (await confirmDlg('カード明細から登録済みの同じ支出があります。この領収書をその支出に紐付けますか？', { detail: fmtDate(tw.date) + ' ' + (tw.payee || '') + ' ' + money(tw.amount, tw.cur) + (tw.cur !== 'JPY' ? '（確定 ' + yen(Calc.eff(tw)) + '）' : '') + '。金額はカード明細の値を使い、空いている項目だけこの入力内容で埋めます。「別の支出として登録」を選ぶと、二重に計上されます。', ok: '紐付ける', cancel: '別の支出として登録' }))) {
        const snap = Object.assign({}, o); Object.keys(o).forEach(k => delete o[k]); Object.assign(o, Fin.mergeTwin(tw, snap));
        twinLinked = true;
      }
    }
    const dups = twinLinked ? [] : Calc.findDuplicates(o, Store.txs());
    if (dups.length && (isNew || existing.date !== o.date || existing.amount !== o.amount)) {
      const d = dups[0];
      if (!(await confirmDlg('同じ日付・金額の取引がすでに登録されています。重複していませんか？', { detail: fmtDate(d.date) + ' ' + (d.payee || '') + ' ' + money(d.amount, d.cur), ok: 'このまま保存' }))) return false;
    }
    Store.put('tx', o);
    learnFromCorrection(t.receiptIds, o);
    if (typeof AI !== 'undefined') for (const rid of t.receiptIds) {
      AI.recordAccuracy(rid, o);
      const rc = Store.st.rc.get(rid); // 入力画面で確認して保存した＝補完の確認は済み
      if (rc && rc.ai && rc.ai.forFill && !rc.ai.filled) Store.put('rc', Object.assign({}, rc, { ai: Object.assign({}, rc.ai, { filled: nowIso() }) }));
    }
    for (const rid of t.receiptIds) { const rc = Store.st.rc.get(rid); if (rc && rc.txId !== o.id) Store.put('rc', Object.assign({}, rc, { txId: o.id, status: 'review' })); }
    if (existing) for (const rid of (existing.receiptIds || [])) if (!t.receiptIds.includes(rid)) { const rc = Store.st.rc.get(rid); if (rc) Store.put('rc', Object.assign({}, rc, { txId: null })); }
    { const R = Store.st.settings.rates || {}; if (fx && rate > 0 && R[cur] !== rate) Store.saveSettings({ rates: Object.assign({}, R, { [cur]: rate }) }); } // 開いた時点の設定の写しで上書きしない
    finished = true; clearDraft();
    sheet.close();
    toast((isNew ? '保存しました' : '変更を保存しました') + (rateMissing ? '（為替レート未確定。後で修正してください）' : ''), rateMissing ? 'warn' : 'ok');
    return true;
  }
  return sheet;
}

/* 支出の支払状況・請求書の情報（予納金・遠征後の請求書など、K-40）。
   未払い・請求書の支出では目立つ位置に、それ以外は「詳細設定」の中に出す。payStatus が無い支出は支払済み（今までどおり） */
function billFields(t, existing) {
  const isBillTx = !!(t.bill || t.payStatus === 'unpaid');
  const fPay = seg('f-paystat-exp', [['paid', '支払済み'], ['unpaid', '未払い']], t.payStatus === 'unpaid' ? 'unpaid' : 'paid', v => { if (v === 'paid' && !fPaid.value) fPaid.value = today(); });
  const fDue = inp('f-due-exp', 'date', t.dueDate || ''), fPaid = inp('f-paid-exp', 'date', t.paidDate || '');
  const fBook = inp('f-book', 'date', t.bookDate || '');
  const fStage = pickGrid('f-stage', Billing.STAGES, (t.bill && t.bill.stage) || '', { noneLabel: t.bill ? null : '請求書ではない' });
  const b = t.bill || {};
  const AMT = { deposit: '予納金', total_cost: '遠征費総額', additional: '追加請求額', refund: '返金額', paid: '支払済み額', billed: '請求額' };
  const info = [b.event ? '大会: ' + b.event + (b.eventNo ? '（' + b.eventNo + '）' : '') : '', b.from ? '遠征期間: ' + fmtDate(b.from) + (b.to ? '〜' + fmtDate(b.to) : '') : '', b.issue ? '発行日: ' + fmtDate(b.issue) : '',
    b.amounts ? Object.keys(b.amounts).map(k => (AMT[k] || k) + ' ' + yen(b.amounts[k])).join('・') : '', b.refundDue ? '返金予定 ' + yen(b.refundDue) + (t.refundJpy > 0 ? '（返金済み ' + yen(t.refundJpy) + '）' : '') : '',
    b.final ? '遠征後の精算書を記録済み' : '', b.part ? '内訳: ' + b.part + '（分けた請求の一部。合計 ' + yen(b.groupTotal || 0) + '）' : ''].filter(Boolean);
  const bd = b.breakdown || [];
  const canSplit = !!existing && !b.group && bd.length >= 2 && (t.cur || 'JPY') === 'JPY' && !(t.refundJpy > 0);
  const el = h('div', { class: 'stack', id: 'f-bill' },
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '支払状況' }), fPay, h('span', { class: 'field-hint', text: '請求書を読み取っただけでは支払済みにしません。振込明細・カード明細と照合すると支払済みになります' })),
    h('div', { class: 'grid2' }, field('支払期限', fDue), field('実際の支払日', fPaid)),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '請求の段階' }), fStage),
    info.length ? h('p', { class: 'note', id: 'f-bill-info', text: info.join(' / ') }) : null,
    bd.length ? h('div', { class: 'field', id: 'f-bill-breakdown' }, h('span', { class: 'field-label', text: '請求書の内訳（読み取り結果）' }),
      h('ul', { class: 'note' }, bd.map(x => h('li', { text: x.item + ' ' + yen(x.amount) }))),
      canSplit ? btn('内訳ごとに支出を分ける', { cls: 'sm', id: 'f-bill-split', onclick: () => splitBill(t.id) }) : null) : null);
  const book = field('経費計上日（確定申告）', fBook, '空欄なら利用日。支払った年に固定しません。税理士と相談して変えられます');
  return { el, book, prominent: isBillTx, apply: o => {
    const wasUnpaid = !!(existing && existing.payStatus === 'unpaid');
    if (fPay.value === 'unpaid') { o.payStatus = 'unpaid'; if (fPaid.value) o.paidDate = fPaid.value; else delete o.paidDate; }
    else if (wasUnpaid || o.payStatus) { o.payStatus = 'paid'; o.paidDate = fPaid.value || (wasUnpaid ? today() : o.paidDate || null); if (wasUnpaid) o.paidVia = 'manual'; }
    else if (fPaid.value) o.paidDate = fPaid.value;
    if (fDue.value) o.dueDate = fDue.value; else delete o.dueDate;
    if (fBook.value) o.bookDate = fBook.value; else delete o.bookDate;
    if (fStage.value) o.bill = Object.assign({}, o.bill || {}, { stage: fStage.value });
  } };
}
/* 請求書の内訳ごとに支出を分ける（本人が選んだときだけ）。支払いは1回のままなので、まとめて支払済みにする */
async function splitBill(id) {
  const t = Store.st.tx.get(id); if (!t || t.del) return;
  const parts = Billing.split(t, i => uid('t'));
  if (!parts) { toast('この支出は内訳で分けられません（円の支出で、内訳の合計が金額以下のときだけ）', 'warn'); return; }
  if (!(await confirmDlg('内訳ごとに ' + parts.length + '件の支出に分けますか？', { detail: parts.map(p => p.desc + ' ' + yen(p.amount)).join('\n') + '\n合計は変わりません（' + yen(t.amount) + '）。支払いは1回として扱い、まとめて支払済みになります。カテゴリーは分けた後に選んでください。', ok: '分ける' }))) return;
  parts.forEach(p => Store.put('tx', p));
  Sheet.closeAll(); toast(parts.length + '件に分けました', 'ok');
}

/* 本人の修正を次回以降に活かす: 領収書から読み取った支払先を本人が直した場合、その対応を覚える（端末の設定に保存・バックアップ対象） */
function learnFromCorrection(receiptIds, tx) {
  try {
    const rc = (receiptIds || []).map(id => Store.st.rc.get(id)).find(r => r && r.ocr && r.ocr.fields && r.ocr.fields.payee);
    if (!rc || !tx.payee) return;
    const raw = norm(rc.ocr.fields.payee);
    if (!raw || raw === norm(tx.payee)) return;
    const S = Store.st.settings, cur = S.payeeLearned || {};
    if (cur[raw] === tx.payee) return;
    const next = Object.assign({}, cur, { [raw]: tx.payee });
    const keys = Object.keys(next); if (keys.length > 500) delete next[keys[0]]; // 古いものから整理（上限500件）
    Store.saveSettings({ payeeLearned: next });
  } catch (e) { console.warn('[学習] 保存できませんでした', e); }
}

/* 「＋」ボタンのメニュー */
function openAddMenu() {
  const s = Sheet.open({ title: '追加', body: h('div', { class: 'add-menu' },
    h('button', { type: 'button', class: 'add-item primary', id: 'add-camera', onclick: () => { s.close(); Receipts.capture(true); } }, icon('camera', 28), h('span', {}, h('b', { text: '領収書を撮影' }), h('small', { text: '画像を保存。AIで自動入力、または手入力' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-file', onclick: () => { s.close(); Receipts.capture(false); } }, icon('image', 28), h('span', {}, h('b', { text: '写真・PDFから追加' }), h('small', { text: '複数選択できます' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-paste', onclick: () => { s.close(); Receipts.paste(); } }, icon('copy', 28), h('span', {}, h('b', { text: 'コピーした画像を貼り付け' }), h('small', { text: 'スクリーンショット・Web の領収書など（Mac は ' + Clip.keyHint() + ' でも可）' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-shots', onclick: () => { s.close(); Shots.open(); } }, icon('image', 28), h('span', {}, h('b', { text: 'スクショ・領収書をまとめて取り込む' }), h('small', { text: '領収書・Alipay/WeChat Pay の決済履歴・カード明細を混ぜたまま。AI が見分けて照合' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-card', onclick: () => { s.close(); openCardImport(); } }, icon('card', 28), h('span', {}, h('b', { text: 'カード明細を取り込む' }), h('small', { text: 'PDF・スクリーンショット・CSV・コピーした明細・ChatGPT の回答（領収書とは別）' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-exp', onclick: () => { s.close(); openTxForm('exp'); } }, icon('exp', 28), h('span', {}, h('b', { text: '支出を手入力' }))),
    h('button', { type: 'button', class: 'add-item', id: 'add-inc', onclick: () => { s.close(); openTxForm('inc'); } }, icon('inc', 28), h('span', {}, h('b', { text: '収入を登録' })))) });
}
