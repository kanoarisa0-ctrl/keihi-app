/* core.js — 共通ユーティリティと初期マスタ */
'use strict';
const APP_VERSION = '2.20.0';
const SCHEMA_VERSION = 1;
/* プレビュー版の判定: 本番のURL（kanoarisa0-ctrl.github.io）とテスト用の localhost 以外で開かれたときだけ true。
   プレビューでは本番データと保存場所（オリジン）が別になる。保存できない環境では、その場限りのメモリに保存する */
const IS_PREVIEW = typeof location !== 'undefined' && !/^(kanoarisa0-ctrl\.github\.io|localhost|127\.0\.0\.1)$/.test(location.hostname);
if (IS_PREVIEW && typeof window !== 'undefined') {
  try { window.localStorage.setItem('__t', '1'); window.localStorage.removeItem('__t'); }
  catch (e) {
    const m = new Map();
    const mem = { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear(), key: i => [...m.keys()][i] || null, get length() { return m.size; } };
    try { Object.defineProperty(window, 'localStorage', { value: mem, configurable: true }); } catch (e2) { /* 置き換えできない環境 */ }
  }
}

/* ---------- DOM ---------- */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'multiple') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (s, r) => (r || document).querySelector(s);
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

/* ---------- 重いライブラリの遅延読み込み ----------
   起動時に不要な Excel / PDF ライブラリは、使う直前に読み込む（起動を速くするため）。
   ファイルは Service Worker が VENDOR_ASSETS としてキャッシュ済みなので、オフラインでも読み込める。
   失敗したら次回また読み込みを試みる（一度の失敗で永久に使えなくならないように） */
const LIBS = { xlsx: ['vendor/xlsx.full.min.js', 'XLSX'], pdf: ['vendor/pdf.min.js', 'pdfjsLib'], jszip: ['vendor/jszip.min.js', 'JSZip'], tesseract: ['vendor/tesseract.min.js', 'Tesseract'] };
const libLoads = {};
function loadLib(name) {
  const [src, global] = LIBS[name];
  if (window[global]) return Promise.resolve(window[global]);
  if (libLoads[name]) return libLoads[name];
  libLoads[name] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL(src, document.baseURI).href;
    s.onload = () => { window[global] ? resolve(window[global]) : reject(new Error(src + ' の内容が不正です')); };
    s.onerror = () => { s.remove(); reject(new Error('ライブラリ（' + src + '）を読み込めませんでした。通信状態を確認して、もう一度お試しください。')); };
    document.head.appendChild(s);
  }).catch(e => { delete libLoads[name]; throw e; });
  return libLoads[name];
}

/* ---------- 値 ---------- */
const pad2 = n => String(n).padStart(2, '0');
function today() { const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function nowIso() { return new Date().toISOString(); }
/* ISO日時（UTC）→ 端末の現地日付 YYYY-MM-DD（UTCのまま切り出すと日本時間0〜9時に前日になるため） */
function localDate(iso) { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? String(iso).slice(0, 10) : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
/* 端末の時刻（HH:MM）。ISO の文字列をそのまま切り出すと UTC の時刻になる */
function localTime(iso) { const d = new Date(iso); return isNaN(d) ? '' : pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function uid(prefix) {
  const yy = String(new Date().getFullYear()).slice(2);
  return prefix + yy + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function num(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (v == null) return 0;
  let s = String(v).trim().replace(/[０-９．－]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  let neg = /^\(.*\)$/.test(s) || /^[¥￥$€£\s]*[-−▲△]/.test(s);
  // 小数点にカンマを使う表記（欧州の領収書・地域設定が欧州のiPhoneの数字キー: 28,50 / 1.234,56）。1,234 のような3桁区切りは従来どおり
  const digits = s.replace(/[^0-9.,]/g, '');
  if (/^\d+,\d{1,2}$/.test(digits) || /^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(digits)) s = digits.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3}){2,}$/.test(digits)) s = digits.replace(/\./g, ''); // 1.234.567（点が2つ以上なら桁区切り）
  s = s.replace(/[^0-9.]/g, '');
  const n = parseFloat(s);
  return isFinite(n) ? (neg ? -n : n) : 0;
}
function yen(n) { const v = Math.round(n || 0); return (v < 0 ? '−¥' : '¥') + Math.abs(v).toLocaleString('ja-JP'); } // 負の金額は「−¥1,000」
function money(n, cur) {
  if (!cur || cur === 'JPY') return yen(n);
  return cur + ' ' + (Math.round((n || 0) * 100) / 100).toLocaleString('ja-JP', { maximumFractionDigits: 2 });
}
function fmtDate(d) { if (!d) return ''; const p = d.split('-'); return p.length === 3 ? p[0] + '/' + p[1] + '/' + p[2] : d; }
function shortDate(d) { if (!d) return ''; const p = d.split('-'); return p.length === 3 ? +p[1] + '/' + +p[2] : d; }
/* さまざまな日付表記を YYYY-MM-DD に。変換できなければ '' */
function normDate(v) {
  if (v == null || v === '') return '';
  // Excel の日付は、昔の時差に秒の端数がある地域（シンガポール・パリ・香港・上海など）では前の日の 23:59:35 のように読まれる → 1分進めてから日付にする（CHANGELOG 105）
  if (v instanceof Date && !isNaN(v)) v = new Date(+v + 60000);
  if (v instanceof Date && !isNaN(v)) return v.getFullYear() + '-' + pad2(v.getMonth() + 1) + '-' + pad2(v.getDate());
  if (typeof v === 'number' && v > 20000 && v < 80000) { // Excelシリアル値
    const d = new Date(Math.round((v - 25569) * 86400000));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  let s = String(v).trim().replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  let m = s.match(/(20\d{2})\s*[-\/.年]\s*(\d{1,2})\s*[-\/.月]\s*(\d{1,2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/令和\s*(\d{1,2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})/);
  if (m) return valid(2018 + +m[1], +m[2], +m[3]);
  m = s.match(/民[國国]\s*(\d{1,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})/); // 台湾の民国暦（香港・台湾の領収書）
  if (m) return valid(1911 + +m[1], +m[2], +m[3]);
  m = s.match(/^(20\d{2})(\d{2})(\d{2})$/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/(\d{1,2})\s*[-\/.]\s*(\d{1,2})\s*[-\/.]\s*(20\d{2})/); // 日/月/年（欧州式を優先、月>12なら入替）
  if (m) { let d = +m[1], mo = +m[2]; if (mo > 12 && d <= 12) { const t = d; d = mo; mo = t; } return valid(+m[3], mo, d); }
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  m = s.match(/(\d{1,2})\s*([A-Za-z]{3})[a-z]*\.?,?\s*(20\d{2})/);
  if (m && MON[m[2].toLowerCase()]) return valid(+m[3], MON[m[2].toLowerCase()], +m[1]);
  m = s.match(/([A-Za-z]{3})[a-z]*\.?\s*(\d{1,2}),?\s*(20\d{2})/);
  if (m && MON[m[1].toLowerCase()]) return valid(+m[3], MON[m[1].toLowerCase()], +m[2]);
  return '';
  function valid(y, mo, d) {
    if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return ''; // 2/30 など、暦に無い日付は読まない
    return y + '-' + pad2(mo) + '-' + pad2(d);
  }
}
function norm(s) { return String(s || '').toLowerCase().replace(/[\s　・\-‐－.,、。()（）株式会社㈱]/g, ''); }
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function sum(arr, f) { let s = 0; for (const x of arr) s += f(x) || 0; return s; }
function groupBy(arr, f) { const m = new Map(); for (const x of arr) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }

/* ---------- 初期マスタ（設定画面で追加・変更可能） ---------- */
const DEFAULT_SETTINGS = {
  schema: SCHEMA_VERSION,
  expCats: [
    ['航空券', 1], ['宿泊費', 1], ['交通費', 1], ['大会参加費', 1], ['合宿費', 1], ['フェンシング用具', 1], ['ウェア', 1],
    ['トレーニング費', 1], ['指導料', 1], ['施設利用料', 1], ['食費', 1], ['コンディショニング費', 1], ['通信費', 0],
    ['消耗品費', 0], ['イベント運営費', 0], ['広告・広報費', 0], ['その他', 0],
  ].map(([name, sport]) => ({ name, sport: !!sport })),
  incCats: [
    ['スポンサー収入', 'misc'], ['個人レッスン', 'misc'], ['出張指導', 'misc'], ['合宿・イベント', 'misc'], ['講演', 'misc'],
    ['応援金', 'misc'], ['賞金', 'misc'], ['給与', 'salary'], ['その他', 'misc'],
  ].map(([name, cls]) => ({ name, cls })),
  currencies: ['JPY', 'USD', 'EUR', 'HKD', 'CNY', 'TWD', 'SGD'],
  rates: {},            // 通貨ごとの直近入力レート（入力補助のみ。過去取引には影響しない）
  methods: ['クレジットカード', '現金', '電子決済', '銀行振込', 'その他'],
  projTypes: ['個人レッスン', '出張指導', 'フェンシングキャンプ', 'ベテラン向け練習会', '応援プロジェクト', 'スポンサー活動', 'その他'],
  scopes: ['個人', 'TEAM TOHOKU PROJECT', 'MFJ'],   // 管理区分。「個人」以外は個人収支に含めない
  ticket: { unitPrice: 10000, perUnit: 1, bonusEvery: 0, bonusTickets: 0, expiryMonths: 0 },
  company: '',          // 所属企業名（精算メール文面用。任意）
};
const BURDENS = [
  ['self', '自己負担'], ['company', '会社負担'], ['adv_company', '会社への立替'], ['adv_other', 'その他団体への立替'], ['other', 'その他'],
];
const BURDEN_LABEL = Object.fromEntries(BURDENS);
const SETTLE = [['unfiled', '未申請'], ['filed', '申請済み'], ['checking', '確認中'], ['settled', '精算済み']];
const SETTLE_LABEL = Object.fromEntries(SETTLE);
const TAX = [['review', '要確認'], ['target', '申告対象'], ['exclude', '対象外']];
const TAX_LABEL = Object.fromEntries(TAX);
const INC_CLS = [['misc', '副業・雑所得'], ['salary', '給与'], ['other', 'その他']];
const INC_CLS_LABEL = Object.fromEntries(INC_CLS);
const RC_STATUS = { new: '未処理', review: '確認待ち', done: '登録済み', wait: '精算待ち', settled: '精算済み', keep: '保管のみ' };

if (typeof module !== 'undefined') module.exports = { num, normDate, norm, localDate, localTime, sum, groupBy, yen, today, uid, fmtDate, shortDate, DEFAULT_SETTINGS, BURDENS, SETTLE, TAX, TAX_LABEL, INC_CLS };
