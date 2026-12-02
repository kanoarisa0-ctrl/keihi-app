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
  const TOTAL_STRONG = /総合計|領収金額|ご請求金額|請求金額|お支払い?金額|ご利用金額|お買上げ?金額|應付金額|应付金额|實付金額|实付金额|總金額|总金额|消費合計|GRANDTOTAL|AMOUNTDUE|BALANCEDUE|TOTALDUE|TOTALAMOUNT|AMOUNTPAID|TOTALTTC|GESAMTBETRAG/i;
  const TOTAL_WEAK = /合計|合计|總計|总计|總額|总额|應付|应付|實付|实付|お会計|TOTAL|AMOUNT|MONTANT|SUMME|TOTALE|IMPORTE|金額/i;
  const NOT_TOTAL = /小計|小计|SUBTOTAL|SUB-TOTAL|お預|お釣|釣銭|找零|找續|折扣|CHANGE|TENDER|点数|ポイント|POINT|対象|税率|稅率|内税|外税|消費税|消费税|稅額|税额|VAT|GST|TAX/i;
  const TAX_RE = /消費税|消费税|内税|外税|税額|稅額|税额|VAT|GST|\bTAX\b|TVA|MWST|IVA/i;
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
  /* カテゴリー候補: ①過去の同じ支払先（直近の登録を優先＝修正内容がそのまま次回に反映される）②キーワード */
  function suggestCat(payee, text, history, kind) {
    const k = norm(payee);
    if (k && history) {
      const matches = history.filter(t => t.kind === (kind || 'exp') && t.cat && norm(t.payee) === k);
      if (matches.length) {
        const latest = matches.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updated || '').localeCompare(a.updated || ''))[0];
        return { cat: latest.cat, why: '前回の登録（' + fmtDate(latest.date) + '）' };
      }
    }
    if (kind === 'inc') return null;
    const hay = (payee || '') + ' ' + (text || '');
    for (const [cat, re] of CAT_RULES) if (re.test(hay)) return { cat, why: 'キーワード' };
    return null;
  }

  /* ---- 支払先のOCR誤認識対策 ---- */
  function levenshtein(a, b) {
    a = String(a); b = String(b);
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, i) => i);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }
  /* 意味不明な文字列（記号・数字ばかり、極端に短い/長い）をそのまま確定しない */
  function looksSanePayee(s) {
    s = String(s || '').trim();
    if (s.length < 2 || s.length > 40) return false;
    if (/^[\d\s\-.:/()¥$€£,]+$/.test(s)) return false;
    const letters = (s.match(/[A-Za-zぁ-んァ-ヶ一-龠]/g) || []).length;
    return letters / s.length >= 0.4;
  }
  /* よくあるチェーン店の表記ゆれ（OCR結果・英語表記・略称など）を正規の店名に統一する。
     支店名などが付いた固有の店名（例:「セブンイレブン渋谷店」）まで丸めてしまわないよう、
     文字列全体がそのチェーン名・表記ゆれだけに一致する場合に限って正規化する */
  const CHAIN_ALIASES = [
    [/^(7-?\s?eleven|7-?11|セブン\s*-?\s*イレブン)$/i, 'セブンイレブン'],
    [/^(family\s?mart|ファミリー\s*マート|ファミマ)$/i, 'ファミリーマート'],
    [/^(lawson|ローソン)$/i, 'ローソン'],
    [/^(starbucks(\s*coffee)?|スターバックス|スタバ)$/i, 'スターバックス'],
    [/^(mcdonald'?s?|マクドナルド)$/i, 'マクドナルド'],
    [/^(uniqlo|ユニクロ)$/i, 'ユニクロ'],
    [/^(don\s*quijote|ドン\s*キホーテ|ドンキ(ホーテ)?)$/i, 'ドン・キホーテ'],
    [/^(muji|無印良品)$/i, '無印良品'],
    [/^(amazon(\.co\.jp)?|アマゾン)$/i, 'Amazon'],
  ];
  function normalizeChainName(s) {
    const t = String(s || '').trim();
    for (const [re, canon] of CHAIN_ALIASES) if (re.test(t)) return canon;
    return t;
  }
  /* OCRで読み取った支払先を、過去の登録履歴と照合して訂正する。
     近い名称が履歴にあればそちらを採用（OCRの誤認識を自動訂正・confident:true）。
     無ければ読み取り結果をそのまま使うが、文字列が不自然なら confident:false にして確認を促す。 */
  function correctPayee(raw, history) {
    raw = String(raw || '').trim();
    if (!raw) return null;
    const aliased = normalizeChainName(raw);
    if (aliased !== raw) return { payee: aliased, confident: true }; // 既知チェーンの表記ゆれは確定的に正規化
    const names = [...new Set((history || []).map(t => t.payee).filter(Boolean))];
    let best = null, bestDist = Infinity;
    for (const name of names) {
      if (name === raw) return { payee: raw, confident: true };
      const d = levenshtein(norm(raw), norm(name));
      if (d < bestDist) { bestDist = d; best = name; }
    }
    if (best != null) {
      const maxLen = Math.max(norm(raw).length, norm(best).length) || 1;
      if (bestDist > 0 && bestDist <= Math.max(1, Math.floor(maxLen * 0.3))) return { payee: best, confident: true };
    }
    return { payee: raw, confident: looksSanePayee(raw) };
  }

  /* ---- Tesseract（端末内OCR。画像は外部に送信されない） ---- */
  let workerP = null;
  const vendor = () => new URL('vendor/', document.baseURI).href;
  /* Promiseにタイムアウトを付ける。WASM/Workerの初期化が（ブラウザ固有の問題などで）
     応答しなくなった場合でも、アプリが無反応のまま固まらないようにする */
  function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(message)), ms); });
    return Promise.race([promise, timeout]).then(v => { clearTimeout(timer); return v; }, e => { clearTimeout(timer); throw e; });
  }
  /* ワーカーを破棄する（タイムアウト・致命的エラー後、次回は新しいワーカーで再試行できるようにする） */
  function resetWorker() {
    const p = workerP; workerP = null;
    if (p) p.then(w => w.terminate && w.terminate()).catch(() => {});
  }
  /* 初回のページ読み込み時に <script src="vendor/tesseract.min.js"> が何らかの理由で失敗していた場合、
     「再読み取り」操作のたびに毎回動的に読み込みを試みる。ページを再読み込みしなくても、通信や端末の
     状態が回復していれば次の再試行で復帰できるようにするため（静的な<script>タグは一度失敗すると
     二度と再試行されないため、再読み取りボタンが永久に失敗し続けてしまう問題への対策） */
  let scriptLoadP = null;
  function ensureTesseractScript() {
    if (window.Tesseract) return Promise.resolve();
    if (scriptLoadP) return scriptLoadP;
    scriptLoadP = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = vendor() + 'tesseract.min.js';
      s.onload = () => { window.Tesseract ? resolve() : reject(new Error('tesseract.min.js は読み込めましたが内容が不正です。')); };
      s.onerror = () => reject(new Error('OCRエンジン（vendor/tesseract.min.js）を読み込めませんでした。この端末に保存されていないか、通信できない可能性があります。'));
      document.head.appendChild(s);
    }).catch(e => { scriptLoadP = null; throw e; });
    return scriptLoadP;
  }
  function getWorker() {
    if (!workerP) {
      const v = vendor();
      // 言語データは同梱ファイルから読み込む（vendor/ocr-worker.js が取得先を差し替える）。外部サーバーへは取りに行かない
      workerP = ensureTesseractScript().then(() => Tesseract.createWorker(['jpn', 'eng'], 1, {
        workerPath: v + 'ocr-worker.js', corePath: v.replace(/\/$/, ''), langPath: v.replace(/\/$/, ''),
        workerBlobURL: false, gzip: true,
        logger: m => { if (Ocr.onProgress) Ocr.onProgress(m); },
      })).catch(e => { workerP = null; throw e; });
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
  /* blob(画像/PDF) → {text, fields}。各段階にタイムアウトを設け、WASM/Workerが応答しなくなっても
     「保存したまま無反応」にはならず、一定時間で必ずエラーとして確定する（再試行できる状態になる） */
  async function recognize(blob) {
    let source, text = '';
    if (blob.type === 'application/pdf') {
      const p = await withTimeout(pdfFirstPage(blob), 20000, 'PDFの読み込みがタイムアウトしました。');
      if (p.text.replace(/\s/g, '').length >= 20) return { text: p.text, fields: parse(p.text), via: 'pdf-text' };
      source = p.canvas;
    } else source = await withTimeout(Img.toCanvas(blob, 2200), 15000, '画像の読み込みがタイムアウトしました。');
    try {
      const w = await withTimeout(getWorker(), 30000, 'OCRエンジンの準備がタイムアウトしました（端末内に保存されたデータを読み込めない可能性があります）。');
      const r = await withTimeout(w.recognize(source), 45000, '文字の読み取りがタイムアウトしました。');
      text = (r.data && r.data.text) || '';
      return { text, fields: parse(text), via: 'tesseract' };
    } catch (e) {
      resetWorker();
      throw e;
    }
  }
  /* 「再試行」操作からの明示的なリセット用 */
  function resetOcrEngine() { resetWorker(); }
  return { parse, parseAmt, suggestCat, recognize, correctPayee, looksSanePayee, normalizeChainName, resetOcrEngine, detectCurrency, onProgress: null };
})();
if (typeof module !== 'undefined') module.exports = Ocr;
