/* ocr.js — 領収書の文字読み取り（端末内処理）と項目抽出 */
'use strict';
const Ocr = (() => {
  const z2h = s => s.replace(/[０-９Ａ-Ｚａ-ｚ．，：／－￥]/g, c => c === '￥' ? '¥' : String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

  function parseAmt(s, cur) {
    s = s.replace(/\s/g, '');
    if (/^\d{1,3}(\.\d{3})*,\d{2}$/.test(s) || /^\d+,\d{2}$/.test(s) && cur !== 'JPY') s = s.replace(/\./g, '').replace(',', '.');
    else { s = s.replace(/,/g, ''); if ((cur === 'JPY' || !cur) && /^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ''); }
    const n = parseFloat(s); return isFinite(n) ? n : null;
  }
  const NUM = /\d{1,3}(?:[,.]\d{3})+(?:[.,]\d{2})?|\d+(?:[.,]\d{1,2})?/g;
  function numsIn(line, cur) {
    const out = [];
    for (const m of line.matchAll(NUM)) {
      const tok = m[0];
      if (/^\d{9,}$/.test(tok.replace(/[.,]/g, ''))) continue;            // 電話・登録番号など
      const v = parseAmt(tok, cur); if (v != null) out.push(v);
    }
    return out;
  }
  function detectCurrency(t) {
    const T = t.toUpperCase();
    const tests = [['HKD', /HK\$|HKD/], ['SGD', /S\$|SGD/], ['TWD', /NT\$|TWD/], ['CNY', /RMB|CNY|人民币|人民幣/], ['EUR', /€|EUR\b/], ['GBP', /£|GBP/],
      ['CHF', /CHF/], ['KRW', /₩|KRW/], ['AUD', /A\$|AUD/], ['CAD', /C\$|CAD/], ['USD', /US\$|USD/], ['JPY', /¥|円|JPY/], ['USD', /\$/]];
    for (const [c, re] of tests) if (re.test(T)) return c;
    return /[ぁ-んァ-ヶ]/.test(t) ? 'JPY' : '';
  }
  const TOTAL_STRONG = /総合計|領収金額|ご請求金額|請求金額|お支払い?金額|ご利用金額|お買上げ?金額|GRANDTOTAL|AMOUNTDUE|BALANCEDUE|TOTALDUE|TOTALAMOUNT|AMOUNTPAID|TOTALTTC|GESAMTBETRAG/i;
  const TOTAL_WEAK = /合計|お会計|TOTAL|AMOUNT|MONTANT|SUMME|TOTALE|IMPORTE|金額/i;
  const NOT_TOTAL = /小計|SUBTOTAL|SUB-TOTAL|お預|お釣|釣銭|CHANGE|TENDER|点数|ポイント|POINT|対象|税率|内税|外税|消費税|VAT|GST|TAX/i;
  const TAX_RE = /消費税|内税|外税|税額|VAT|GST|\bTAX\b|TVA|MWST|IVA/i;
  const TITLE_RE = /^(領収[書証]|レシート|RECEIPT|INVOICE|TAXINVOICE|お買上げ?明細|ご利用明細|納品書|請求書|明細書|毎度ありがとうございます.*|THANKYOU.*)$/i;

  /* OCRテキスト → 入力候補。確定はせず、必ず本人が確認・修正する */
  function parse(textRaw) {
    const text = z2h(String(textRaw || ''));
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const compact = lines.map(l => l.replace(/[\s　]+/g, ''));
    const res = { date: '', payee: '', amount: null, cur: '', tax: null, number: '', desc: '', regNo: '' };
    res.cur = detectCurrency(text);
    // 日付
    for (const l of compact) {
      let d = normDate(l);
      if (!d) { const m = l.match(/(?:^|[^\d])(\d{2})[\/.](\d{1,2})[\/.](\d{1,2})(?:[^\d]|$)/); if (m && +m[1] >= 20 && +m[1] <= 40 && +m[2] <= 12 && +m[3] <= 31) d = '20' + m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]); }
      if (d && d >= '2015-01-01' && d <= '2040-12-31') { res.date = d; break; }
    }
    // 合計金額
    const cur = res.cur || 'JPY';
    const valueAt = i => {
      const strip = compact[i].replace(/\d{1,3}%/g, '');
      let v = numsIn(strip, cur);
      if (!v.length && compact[i + 1] && !TOTAL_WEAK.test(compact[i + 1])) v = numsIn(compact[i + 1], cur);
      return v.length ? v[v.length - 1] : null;
    };
    let strong = null, weak = null;
    compact.forEach((l, i) => {
      if (TOTAL_STRONG.test(l)) { const v = valueAt(i); if (v != null && (strong == null || v > strong)) strong = v; }
      else if (TOTAL_WEAK.test(l) && !NOT_TOTAL.test(l)) { const v = valueAt(i); if (v != null && (weak == null || v >= weak)) weak = v; }
    });
    res.amount = strong != null ? strong : weak;
    if (res.amount == null) {
      let best = null;
      compact.forEach(l => {
        if (NOT_TOTAL.test(l)) return;
        const m = [...l.matchAll(/[¥$€£]\s*([\d.,]+)|([\d.,]+)円/g)];
        for (const x of m) { const v = parseAmt(x[1] || x[2], cur); if (v != null && v < 1e8 && (best == null || v > best)) best = v; }
      });
      res.amount = best;
    }
    // 税額
    for (let i = 0; i < compact.length; i++) {
      if (TAX_RE.test(compact[i]) && !/登録番号|税込|TAXINVOICE|TAXID/i.test(compact[i])) {
        const v = numsIn(compact[i].replace(/\d{1,2}(\.\d)?%/g, ''), cur);
        const c = v.filter(x => res.amount == null || x < res.amount);
        if (c.length) { res.tax = c[c.length - 1]; break; }
      }
    }
    // 支払先（先頭付近の、タイトルでも数字でもない行）
    for (let i = 0; i < Math.min(lines.length, 8); i++) {
      const c = compact[i];
      if (c.length < 2 || TITLE_RE.test(c)) continue;
      if (/^[\d\-\/.:()+¥,年月日時分\s]+$/.test(c) || /TEL|電話|〒|FAX|HTTP|WWW\.|@/i.test(c) || normDate(c)) continue;
      if (!/[A-Za-zぁ-んァ-ヶ一-龠]{2,}/.test(c)) continue;
      res.payee = (/[ぁ-んァ-ヶ一-龠]/.test(lines[i]) ? c : lines[i]).replace(/様$|御中$/, '').slice(0, 40);
      break;
    }
    // 番号
    let m = text.match(/登録番号[\s:：]*(T\s*\d[\d\s]{12,})/);
    if (m) res.regNo = m[1].replace(/\s/g, '');
    m = text.replace(/登録番号[\s:：]*T\s*\d[\d\s]{12,}/, '').match(/(?:領収書?番号|レシート番号|伝票番号|取引番号|Receipt\s*(?:No\.?|#|Number)|Invoice\s*(?:No\.?|#|Number)|\bNo\.?)[\s:：#]*([A-Z0-9][A-Z0-9\-]{2,19})/i);
    if (m && /\d/.test(m[1])) res.number = m[1];
    // 但し書き
    m = text.replace(/\s/g, '').match(/但し?[、,]?(.{1,20}?)として/);
    if (m) res.desc = m[1];
    return res;
  }

  const CAT_RULES = [
    ['航空券', /ANA|JAL|全日空|日本航空|航空|AIRLINE|AIRWAYS|FLIGHT|PEACH|JETSTAR|LUFTHANSA|EMIRATES|CATHAY|QATAR|搭乗/i],
    ['宿泊費', /HOTEL|ホテル|\bINN\b|旅館|宿泊|AIRBNB|BOOKING\.COM|HOSTEL|東横|アパ|民宿/i],
    ['交通費', /\bJR|鉄道|TAXI|タクシー|UBER|GRAB|SUICA|PASMO|バス|METRO|地下鉄|高速|ETC|駐車|PARKING|ガソリン|RAIL|TRAIN|新幹線|乗車|運賃|交通/i],
    ['大会参加費', /ENTRY|エントリー|参加費|参加料|FIE\b|協会|LICEN[CS]E|登録料/i],
    ['フェンシング用具', /FENCING|フェンシング|ALLSTAR|UHLMANN|LEON\s?PAUL|\bPBT\b|ABSOLUTE|ブレード|BLADE|東京フェンシング商会/i],
    ['ウェア', /ユニクロ|UNIQLO|NIKE|ADIDAS|ASICS|MIZUNO|ウェア|アパレル/i],
    ['トレーニング費', /\bGYM|ジム|FITNESS|フィットネス|トレーニング/i],
    ['コンディショニング費', /整骨|鍼|マッサージ|治療院|整体|接骨|PHYSIO|MASSAGE|薬局|ドラッグ|PHARMACY|クリニック|病院/i],
    ['施設利用料', /体育館|施設利用|利用料|アリーナ|スポーツセンター/i],
    ['通信費', /DOCOMO|ドコモ|SOFTBANK|ソフトバンク|KDDI|\bSIM\b|WI-?FI|通信|ESIM/i],
    ['消耗品費', /AMAZON|アマゾン|ヨドバシ|ダイソー|文具|コピー|キンコーズ|100円/i],
    ['食費', /RESTAURANT|CAF[EÉ]|レストラン|食堂|弁当|スーパー|セブン|ファミリーマート|ローソン|STARBUCKS|スターバックス|マクドナルド|FOOD|COFFEE|BISTRO|居酒屋|カフェ|ベーカリー|BAKERY/i],
  ];
  /* カテゴリー候補: ①過去の同じ支払先 ②キーワード。候補に過ぎないので必ず変更可能 */
  function suggestCat(payee, text, history, kind) {
    const k = norm(payee);
    if (k && history) {
      const cnt = {};
      for (const t of history) if (t.kind === (kind || 'exp') && t.cat && norm(t.payee) === k) cnt[t.cat] = (cnt[t.cat] || 0) + 1;
      const best = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
      if (best) return { cat: best[0], why: '過去の登録' };
    }
    if (kind === 'inc') return null;
    const hay = (payee || '') + ' ' + (text || '');
    for (const [cat, re] of CAT_RULES) if (re.test(hay)) return { cat, why: 'キーワード' };
    return null;
  }

  /* ---- Tesseract（端末内OCR。画像は外部に送信されない） ---- */
  let workerP = null;
  const vendor = () => new URL('vendor/', document.baseURI).href;
  function getWorker(onProgress) {
    if (!workerP) {
      if (!window.Tesseract) return Promise.reject(new Error('OCRエンジンを読み込めませんでした'));
      const v = vendor();
      // 言語データは同梱ファイルから読み込む（vendor/ocr-worker.js が取得先を差し替える）。外部サーバーへは取りに行かない
      workerP = Tesseract.createWorker(['jpn', 'eng'], 1, {
        workerPath: v + 'ocr-worker.js', corePath: v.replace(/\/$/, ''), langPath: v.replace(/\/$/, ''),
        workerBlobURL: false, gzip: true,
        logger: m => { if (Ocr.onProgress) Ocr.onProgress(m); },
      }).catch(e => { workerP = null; throw e; });
    }
    return workerP;
  }
  async function pdfFirstPage(blob) {
    if (!window.pdfjsLib) throw new Error('PDFエンジンを読み込めませんでした');
    pdfjsLib.GlobalWorkerOptions.workerSrc = vendor() + 'pdf.worker.min.js';
    const doc = await pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
    const page = await doc.getPage(1);
    const tc = await page.getTextContent();
    let text = '', lastY = null;
    for (const it of tc.items) { const y = it.transform[5]; if (lastY != null && Math.abs(y - lastY) > 2) text += '\n'; else if (text) text += ' '; text += it.str; lastY = y; }
    const vp = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas'); canvas.width = vp.width; canvas.height = vp.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    return { text: text.trim(), canvas };
  }
  /* blob(画像/PDF) → {text, fields} */
  async function recognize(blob) {
    let source, text = '';
    if (blob.type === 'application/pdf') {
      const p = await pdfFirstPage(blob);
      if (p.text.replace(/\s/g, '').length >= 20) return { text: p.text, fields: parse(p.text), via: 'pdf-text' };
      source = p.canvas;
    } else source = await Img.toCanvas(blob, 2200);
    const w = await getWorker();
    const r = await w.recognize(source);
    text = (r.data && r.data.text) || '';
    return { text, fields: parse(text), via: 'tesseract' };
  }
  /* 任意機能: Claudeに画像を送って読み取る（設定でONにし、ボタンを押したときだけ実行） */
  async function recognizeWithClaude(blob) {
    const sample = Store.st.caps.sample;
    if (!sample) throw new Error('この表示環境ではClaude読み取りを利用できません');
    let img = blob;
    if (blob.type === 'application/pdf') { const p = await pdfFirstPage(blob); img = await new Promise(r => p.canvas.toBlob(r, 'image/jpeg', 0.85)); }
    else img = await Img.compress(blob, 1800, 0.85);
    const prompt = 'この画像は領収書またはレシートです。記載内容だけを読み取り、次のキーを持つJSONオブジェクトのみを返してください。' +
      '読み取れない項目は null にし、推測で補わないでください。' +
      '{"date":"YYYY-MM-DD","payee":"店舗名・支払先","amount":合計金額の数値,"currency":"ISO通貨コード","tax":税額の数値,"desc":"支払い内容の要約(20字以内)","number":"領収書番号","text":"読み取った全文"}';
    const j = await sample.json(prompt, { images: [img], cache: false });
    const f = { date: normDate(j.date) || '', payee: j.payee || '', amount: j.amount != null ? num(j.amount) : null, cur: (j.currency || '').toUpperCase(), tax: j.tax != null ? num(j.tax) : null, number: j.number || '', desc: j.desc || '', regNo: '' };
    return { text: j.text || '', fields: f, via: 'claude' };
  }
  return { parse, parseAmt, suggestCat, recognize, recognizeWithClaude, detectCurrency, onProgress: null };
})();
if (typeof module !== 'undefined') module.exports = Ocr;
