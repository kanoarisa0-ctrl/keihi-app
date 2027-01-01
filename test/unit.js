/* 単体テスト: 集計ロジックとOCRテキスト解析。 node test/unit.js */
const assert = require('assert');
const core = require('../js/core.js');
Object.assign(global, core, { pad2: n => String(n).padStart(2, '0') });
const Calc = require('../js/calc.js');
const Ocr = require('../js/ocr.js');
let n = 0; const t = (name, f) => { f(); n++; console.log('ok  ' + name); };

t('Store.flush は保存中の書き込みを待つ（同じ名前の関数を2つ定義して上書きしない。CHANGELOG 69）', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'store.js'), 'utf8');
  const defs = src.match(/\bfunction flush\s*\(/g) || [];
  assert.strictEqual(defs.length, 1, 'js/store.js の function flush が ' + defs.length + ' 個（後の定義が前の定義を上書きする）');
  assert.ok(/function flush\(\)\s*\{\s*return Promise\.all\(\[\.\.\.writes\.values\(\)\]/.test(src), 'flush が保存中の書き込みを待っていない');
});
t('num / normDate', () => {
  assert.strictEqual(core.num('¥1,234'), 1234); assert.strictEqual(core.num('１２３'), 123); assert.strictEqual(core.num('(500)'), -500);
  assert.strictEqual(core.normDate('2026/3/5'), '2026-03-05'); assert.strictEqual(core.normDate('2026年11月30日'), '2026-11-30');
  assert.strictEqual(core.normDate('令和8年1月2日'), '2026-01-02'); assert.strictEqual(core.normDate(46000), '2025-12-09');
  assert.strictEqual(core.normDate('15/03/2026'), '2026-03-15'); assert.strictEqual(core.normDate('Mar 5, 2026'), '2026-03-05'); assert.strictEqual(core.normDate('abc'), ''); // 暦に無い日付は読まない
  assert.deepStrictEqual(['2026/2/30', '2026-02-29', '2028-02-29', '2026/4/31', '2026/12/31'].map(core.normDate), ['', '', '2028-02-29', '', '2026-12-31']);
  // 台湾の民国暦（香港・台湾の領収書でよく使われる）
  assert.strictEqual(core.normDate('民國115年11月28日'), '2026-11-28'); assert.strictEqual(core.normDate('民国113年1月2日'), '2024-01-02');
});

t('OCR: 支払先の誤認識訂正・意味不明な文字列の除外', () => {
  const history = [
    { kind: 'exp', payee: 'セブンイレブン渋谷店', cat: '食費' },
    { kind: 'exp', payee: 'ホテルサンプル東京', cat: '宿泊費' },
  ];
  // OCRの軽微な誤読（1文字違い）は過去の支払先に自動訂正される
  assert.deepStrictEqual(Ocr.correctPayee('セブンイレブン渋谷店', history), { payee: 'セブンイレブン渋谷店', confident: true });
  assert.strictEqual(Ocr.correctPayee('セブンイレブン渋各店', history).payee, 'セブンイレブン渋谷店');
  assert.strictEqual(Ocr.correctPayee('セブンイレブン渋各店', history).confident, true);
  // 初めての支払先はそのまま使うが、文字列として自然なら confident
  assert.strictEqual(Ocr.correctPayee('新しいカフェ', history).confident, true);
  // 記号・数字だらけの意味不明な文字列は confident:false にして確認を促す
  assert.strictEqual(Ocr.looksSanePayee('1234-5678'), false);
  assert.strictEqual(Ocr.looksSanePayee('###$$$'), false);
  assert.strictEqual(Ocr.looksSanePayee('スターバックスコーヒー'), true);
  assert.strictEqual(Ocr.correctPayee(null, history), null);
});

t('OCR: よくあるチェーン店の表記ゆれを正規の店名に統一する（支店名は残す）', () => {
  assert.strictEqual(Ocr.normalizeChainName('7-ELEVEN'), 'セブンイレブン');
  assert.strictEqual(Ocr.normalizeChainName('7-11'), 'セブンイレブン');
  assert.strictEqual(Ocr.normalizeChainName('7-eleven'), 'セブンイレブン');
  assert.strictEqual(Ocr.normalizeChainName('セブン-イレブン'), 'セブンイレブン');
  assert.strictEqual(Ocr.normalizeChainName('ファミマ'), 'ファミリーマート');
  assert.strictEqual(Ocr.normalizeChainName('スタバ'), 'スターバックス');
  // 支店名が付いている場合は丸めない（固有の店舗名として履歴に残す）
  assert.strictEqual(Ocr.normalizeChainName('セブンイレブン渋谷店'), 'セブンイレブン渋谷店');
  assert.deepStrictEqual(Ocr.correctPayee('7-ELEVEN', []), { payee: 'セブンイレブン', confident: true });
  assert.deepStrictEqual(Ocr.correctPayee('7-11', []), { payee: 'セブンイレブン', confident: true });
});

t('OCR: カテゴリー提案は直近の登録を優先する（修正内容が次回に反映される）', () => {
  const history = [
    { kind: 'exp', payee: 'ABC商店', cat: '食費', date: '2026-01-01' },
    { kind: 'exp', payee: 'ABC商店', cat: '食費', date: '2026-02-01' },
    { kind: 'exp', payee: 'ABC商店', cat: '消耗品費', date: '2026-03-01' }, // 利用者が最後にこちらへ修正
  ];
  const s = Ocr.suggestCat('ABC商店', '', history, 'exp');
  assert.strictEqual(s.cat, '消耗品費');
});

t('OCR: 中国語（繁体字・簡体字）の合計・日付キーワード検出', () => {
  const r1 = Ocr.parse('台北小吃店\n2026年11月28日\n合計\n總額 NT$350');
  assert.strictEqual(r1.date, '2026-11-28');
  const r2 = Ocr.parse('香港茶餐廳\nHK$128\n應付金額 HK$128');
  assert.strictEqual(r2.amount, 128);
});

t('OCR: 支払い方法を本文から推測する（現金/クレジット/電子決済）。手がかりが無ければ空のまま', () => {
  assert.strictEqual(Ocr.parse('現金 ¥1,960').method, 'cash');
  assert.strictEqual(Ocr.parse('クレジットカード ¥1,960\nVISA').method, 'card');
  assert.strictEqual(Ocr.parse('PayPayで支払い').method, 'emoney');
  assert.strictEqual(Ocr.parse('合計 ¥1,960').method, '');
});

t('OCR: 年が読み取れない日付は「月日＋時刻」の裏付けがある場合のみ低信頼度で採用し、未来日にはしない', () => {
  const r1 = Ocr.parse('レシート\n不明12月25日 12:35\n合計 ¥500');
  assert.strictEqual(r1.date.slice(5), '12-25');
  assert.strictEqual(r1.dateConfident, false);
  // 時刻などの裏付けが一切ない「月日だけ」の数字の並びは誤検出が多いため採用しない
  const r2 = Ocr.parse('部門01 3月15日\n金額 ¥500'); // 時刻の記載がない
  assert.strictEqual(r2.date, '');
  // 正しく年月日が読み取れた場合は dateConfident:true のまま
  const r3 = Ocr.parse('2026年10月07日 12:35\n合計 ¥500');
  assert.strictEqual(r3.date, '2026-10-07');
  assert.strictEqual(r3.dateConfident, true);
});

t('OCR: 実際のレシート画像のOCR結果に近い、ノイズの多いテキストでも最低限の項目を拾う', () => {
  // 実機で報告された領収書（インドレストラン、現金払い）をTesseractで読み取った際の出力に近い例（店名・住所・電話は架空の値に置換済み）。
  // 画像のスキュー・低コントラストにより文字化けが多いが、前処理後は住所・電話・日付・税額のキーワードの
  // 一部が読み取れるようになることを確認済み（このテストはそのうち再現性のある部分のみを対象にする）
  const text = 'Sarnple サン プル\nイン ド 外 スト ラン & バ ー\n東京 都 見本 区 架空 町 1- 2\n電話 : 03-0000-0000\nn25 年 10 月 7 日 12:35\n部 門 01 ¥980\n合計 8.0% ¥1,960\n内税 ¥145\n現金 ¥1,960';
  const r = Ocr.parse(text);
  // 年は「今日より先にならない最も近い年」と推定する。テストを動かす日で答えが変わる（以前は 2026 と決め打ちで、2027-10-07 から失敗するところだった）
  const [ty, tm, td] = [new Date().getFullYear(), new Date().getMonth() + 1, new Date().getDate()];
  const guess = (tm > 10 || (tm === 10 && td >= 7) ? ty : ty - 1) + '-10-07';
  assert.strictEqual(r.date, guess, 'ガタつきのある年表記でも月日と時刻の組み合わせで低信頼度の日付を推定できること');
  assert.strictEqual(r.dateConfident, false);
  assert.strictEqual(r.method, 'cash', '「現金」の文字列から支払い方法を推測できること');
  assert.ok(r.tax === 145 || r.amount === 1960, '税額または合計金額のどちらかは正しく読み取れること');
});
const P = new Map([['pj1', { id: 'pj1', scope: '個人' }], ['pj2', { id: 'pj2', scope: 'TEAM TOHOKU PROJECT' }]]);
const cats = [{ name: '航空券', sport: true }, { name: '通信費', sport: false }];
const txs = [
  { id: 'a', kind: 'exp', date: '2026-11-03', amount: 100, cur: 'USD', rate: 150, jpy: 15000, billed: 15300, burden: 'self', cat: '航空券' },
  { id: 'b', kind: 'exp', date: '2026-11-10', amount: 20000, cur: 'JPY', jpy: 20000, burden: 'adv_company', settle: { status: 'unfiled' }, cat: '通信費' },
  { id: 'c', kind: 'exp', date: '2026-11-11', amount: 30000, cur: 'JPY', jpy: 30000, burden: 'adv_company', settle: { status: 'settled', amount: 28000 }, cat: '航空券' },
  { id: 'd', kind: 'exp', date: '2026-11-12', amount: 5000, cur: 'JPY', jpy: 5000, burden: 'company', cat: '通信費' },
  { id: 'e', kind: 'inc', date: '2026-11-15', amount: 50000, cur: 'JPY', jpy: 50000, payStatus: 'unpaid', incType: 'cash', incCls: 'misc', cat: '個人レッスン' },
  { id: 'f', kind: 'inc', date: '2026-11-25', amount: 300000, cur: 'JPY', jpy: 300000, payStatus: 'paid', incType: 'cash', incCls: 'salary', cat: '給与' },
  { id: 'g', kind: 'inc', date: '2026-11-20', amount: 80000, cur: 'JPY', jpy: 80000, payStatus: 'paid', incType: 'cash', incCls: 'misc', projId: 'pj2' },
  { id: 'h', kind: 'exp', date: '2026-10-01', amount: 9000, cur: 'JPY', jpy: 9000, burden: 'self', cat: '通信費', taxRatio: 50, tax: 'target' },
  { id: 'i', kind: 'inc', date: '2026-11-21', amount: 10000, cur: 'JPY', jpy: 10000, incType: 'inkind', incCls: 'misc' },
];
t('自己負担・会社負担・立替', () => {
  assert.strictEqual(Calc.eff(txs[0]), 15300);           // カード請求額を優先
  assert.strictEqual(Calc.selfOf(txs[1]), 0);            // 未精算の立替は自己負担0（別途未精算として表示）
  assert.strictEqual(Calc.selfOf(txs[2]), 2000);         // 3万立替→2.8万精算 = 差額2千円が自己負担
  assert.strictEqual(Calc.selfOf(txs[3]), 0);
  assert.strictEqual(Calc.unsettledOf(txs[1]), 20000); assert.strictEqual(Calc.unsettledOf(txs[2]), 0);
});
t('月次サマリー: 精算金は収入に入らない・給与/現物/別管理区分は除外', () => {
  const s = Calc.summary(txs, P, cats, '2026-11');
  assert.strictEqual(s.income, 50000); assert.strictEqual(s.salary, 300000); assert.strictEqual(s.inkind, 10000);
  assert.strictEqual(s.expense, 15300 + 2000); assert.strictEqual(s.paid, 15300 + 20000 + 30000 + 5000);
  assert.strictEqual(s.company, 20000 + 28000 + 5000); assert.strictEqual(s.advance, 50000);
  assert.strictEqual(s.sport, 15300 + 30000); assert.strictEqual(s.balance, 50000 - 17300);
  const y = Calc.summary(txs, P, cats, '2026'); assert.strictEqual(y.expense, 17300 + 9000);
});
t('未精算・未入金', () => { const o = Calc.outstanding(txs); assert.deepStrictEqual(o, { unsettled: 20000, unsettledN: 1, unsettledMiss: 0, unpaid: 50000, unpaidN: 1, unpaidMiss: 0, overpay: 0, overpayN: 0, billUnpaid: 0, billUnpaidN: 0 }); });
t('月別', () => { const m = Calc.monthly(txs, P, 2026); assert.strictEqual(m[10].income, 50000); assert.strictEqual(m[9].expense, 9000); assert.strictEqual(m.length, 12); });
t('確定申告集計: 区分どおり・算入割合', () => {
  const r = Calc.taxReport(txs, P, 2026);
  assert.strictEqual(r.miscExpense, 4500); assert.strictEqual(r.review.length, 7); assert.strictEqual(r.miscIncome, 0);
});
t('重複検知', () => {
  assert.strictEqual(Calc.findDuplicates({ id: 'x', kind: 'exp', date: '2026-11-12', amount: 5000, cur: 'JPY', payee: '' }, txs).length, 1);
  assert.strictEqual(Calc.findDuplicates({ id: 'x', kind: 'exp', date: '2026-11-13', amount: 5000, cur: 'JPY' }, txs).length, 0);
});
t('チケット', () => {
  assert.strictEqual(Calc.ticketsFor(30000, { unitPrice: 10000, perUnit: 1 }), 3);
  assert.strictEqual(Calc.ticketsFor(100000, { unitPrice: 10000, perUnit: 1, bonusEvery: 10, bonusTickets: 2 }), 12);
  assert.deepStrictEqual(Calc.ticketState({ id: 's', tickets: 3, expiry: '2026-01-01' }, [{ supId: 's', count: 2 }, { supId: 'z', count: 9 }], '2026-12-01'), { issued: 3, used: 2, left: 1, expired: true });
});
t('精算額の按分：少額の支出が多くても、合計が一致し、0円未満・支払額超えにならない（CHANGELOG 106）', () => {
  let seed = 7; const R = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let k = 0; k < 2000; k++) {
    const txs = Array.from({ length: 1 + R(12) }, () => ({ jpy: 1 + R(R(3) ? 20000 : 5) })), base = txs.reduce((s, t) => s + t.jpy, 0), total = R(base + 1), v = Calc.prorate(txs, total);
    assert.strictEqual(v.reduce((a, b) => a + b, 0), total); assert.ok(v.every((x, i) => x >= 0 && x <= txs[i].jpy), JSON.stringify([txs, total, v]));
  }
});
t('金額の読み取り：通貨記号の後ろのマイナス（¥-1,200）も、返金などのマイナスとして読む（CHANGELOG 109）', () => { assert.deepStrictEqual(['¥-1,200', '￥▲500', '-¥300', '(200)', '¥1,200', '1,234円', '28,50'].map(num), [-1200, -500, -300, -200, 1200, 1234, 28.5]); });
t('精算額の按分', () => { assert.deepStrictEqual(Calc.prorate([{ jpy: 1000 }, { jpy: 2000 }], 2700), [900, 1800]); });
t('OCR解析: 日本語レシート', () => {
  const f = Ocr.parse('セブン-イレブン 渋谷店\n東京都渋谷区1-2-3\nTEL 03-1234-5678\n2026年11月28日(土) 12:34\nおにぎり ¥150\nお茶 ¥138\n小計 ¥288\n(内消費税等 8% ¥21)\n合 計 ¥288\nお預り ¥1,000\nお釣り ¥712\n登録番号 T1234567890123');
  assert.strictEqual(f.date, '2026-11-28'); assert.strictEqual(f.amount, 288); assert.strictEqual(f.cur, 'JPY'); assert.strictEqual(f.tax, 21);
  assert.ok(f.payee.includes('セブン')); assert.strictEqual(f.regNo, 'T1234567890123');
});
t('OCR解析: 領収書・カンマ区切り', () => {
  const f = Ocr.parse('領 収 書\nNo. A-00123\n加納 様\n¥ 12,800 -\n但し 宿泊代として\n2026/10/05\nホテルサンプル東京');
  assert.strictEqual(f.amount, 12800); assert.strictEqual(f.date, '2026-10-05'); assert.strictEqual(f.number, 'A-00123'); assert.strictEqual(f.desc, '宿泊代');
});
t('OCR解析: 海外レシート', () => {
  const f = Ocr.parse('CAFE CENTRAL\n12 Rue de Rivoli, Paris\n15/03/2026 19:22\nPlat du jour 18,50\nEau 4,00\nSubtotal 22,50\nTVA 10% 2,05\nTOTAL EUR 22,50\nMerci');
  assert.strictEqual(f.cur, 'EUR'); assert.strictEqual(f.amount, 22.5); assert.strictEqual(f.date, '2026-03-15'); assert.strictEqual(f.payee, 'CAFE CENTRAL');
  const g = Ocr.parse('Hilton Budapest\nInvoice No: 88213\nMar 5, 2026\nRoom 2 nights\nTotal Amount USD 1,234.56\nVAT 112.23');
  assert.strictEqual(g.amount, 1234.56); assert.strictEqual(g.cur, 'USD'); assert.strictEqual(g.date, '2026-03-05'); assert.strictEqual(g.number, '88213'); assert.strictEqual(g.tax, 112.23);
});
t('カテゴリー候補', () => {
  assert.strictEqual(Ocr.suggestCat('ANA 全日空', '', [], 'exp').cat, '航空券');
  assert.strictEqual(Ocr.suggestCat('謎の店', '', [{ kind: 'exp', payee: '謎の店', cat: '食費' }], 'exp').cat, '食費');
  assert.strictEqual(Ocr.suggestCat('謎の店', '', [], 'exp'), null);
});
const AiPrompt = require('../js/ai-prompt.js');
t('AI読み取り: ChatGPTの回答（コードブロック・前後の説明文つき）から結果を取り出し、番号で領収書に対応づける', () => {
  const answer = '読み取りました。\n```json\n{"batch":"B1","receipts":[' +
    '{"label":"R1","is_receipt":true,"date":"2026-10-07","date_certain":true,"total":1960,"currency":"JPY","tax":145,"payee":"見本食堂","payment_method":"cash","category":"食費","description":"昼食","receipt_number":"0017","invoice_reg_no":"T1234567890123","notes":null},' +
    '{"label":"#2","is_receipt":true,"date":"2026-11-28","date_certain":false,"total":"NT$ 1,250","currency":"twd","tax":null,"payee":"台北 計程車","payment_method":"unknown","category":"交通費","description":"タクシー","receipt_number":null,"invoice_reg_no":null,"notes":"年が不鮮明"},' +
    '{"label":"R9","is_receipt":true,"date":"2026-01-01","date_certain":true,"total":1,"currency":"JPY","tax":null,"payee":"x","payment_method":"cash","category":null,"description":null,"receipt_number":null,"invoice_reg_no":null,"notes":null}' +
    ']}\n```\n以上です。';
  const r = AiPrompt.parseResult(answer, { labels: ['R1', 'R2'], categories: ['食費', '交通費'], today: '2026-12-02' });
  assert.ok(r.ok); assert.strictEqual(r.batch, 'B1');
  assert.strictEqual(r.items.length, 2, 'バッチ外の番号（R9）は無視する');
  const [a, b] = r.items;
  assert.deepStrictEqual([a.label, a.fields.amount, a.fields.cur, a.fields.date, a.fields.dateConfident, a.fields.method, a.fields.cat, a.fields.tax, a.fields.regNo], ['R1', 1960, 'JPY', '2026-10-07', true, 'cash', '食費', 145, 'T1234567890123']);
  assert.deepStrictEqual([b.label, b.fields.amount, b.fields.cur, b.fields.dateConfident, b.fields.method], ['R2', 1250, 'TWD', false, undefined], '金額の記号除去・通貨の大文字化・不確かな日付・支払方法不明');
  assert.deepStrictEqual(r.missing, []);
  const tr = AiPrompt.normalizeItem({ label: 'R1', time: '9:05', tax_rate: 10, total: 100 }, {});
  assert.deepStrictEqual([tr.fields.time, tr.fields.taxRate], ['09:05', 10], '利用時刻・税率');
  assert.strictEqual(AiPrompt.normalizeItem({ label: 'R1', time: '25:99', tax_rate: 80 }, {}).fields.time, undefined);
});
t('AI読み取り: 請求書・遠征費精算書・振込明細・返金の書類（2026-12-21、K-39）: 発行日・支払期限を利用日にしない・請求書は支払済みにしない・予納金を差し引き直さない・失敗の判定', () => {
  const ctx = { labels: ['R1', 'R2', 'R3', 'R4', 'R5'], categories: ['遠征費'], today: '2026-12-21' };
  const r = AiPrompt.parseResult({ batch: null, receipts: [
    { label: 'R1', is_receipt: true, doc_type: 'invoice', billing_stage: 'final', payment_status: 'unpaid', date: null, total: 163780, currency: 'JPY', payee: 'テスト協会', payment_method: 'card', category: '遠征費',
      issue_date: '2026-12-01', due_date: '2027-01-10', period_start: '2026-11-10', period_end: '2026-11-18', event_name: 'テスト大会', event_no: '12',
      amounts: [{ kind: 'total_cost', amount: 313780 }, { kind: 'deposit', amount: '150,000' }, { kind: 'additional', amount: 163780 }, { kind: 'bogus', amount: 1 }, { kind: 'refund', amount: -5 }],
      breakdown: [{ item: '航空券', amount: 210000 }, { item: '', amount: 1 }] },
    { label: 'R2', is_receipt: true, doc_type: 'invoice', payment_status: 'paid', date: '2026-12-05', total: 100, currency: 'JPY', payment_method: 'cash', issue_date: '', due_date: '', amounts: [], breakdown: [] },
    { label: 'R3', is_receipt: true, doc_type: 'receipt', payment_status: 'paid', date: '2026-12-05', total: 100, currency: 'JPY', payment_method: 'cash', issue_date: '', amounts: [], breakdown: [] },
    { label: 'R4', is_receipt: true, date: null, total: null, payee: null },
    { label: 'R5', is_receipt: true, doc_type: 'other', date: '2026-12-05', total: 100 },
  ] }, ctx);
  const [a, b, c, d, e] = r.items;
  assert.strictEqual(a.fields.date, undefined, '発行日を利用日にしない');
  assert.strictEqual(a.fields.issueDate, '2026-12-01'); assert.strictEqual(a.fields.dueDate, '2027-01-10', '支払期限は未来でもよい');
  assert.strictEqual(a.fields.periodFrom, '2026-11-10'); assert.strictEqual(a.fields.periodTo, '2026-11-18');
  assert.strictEqual(a.fields.paid, 'unpaid'); assert.strictEqual(a.fields.method, undefined, '未払いの請求書から支払い方法を決めない');
  assert.strictEqual(a.fields.amount, 163780, '請求額（予納金差引後）をそのまま使う');
  assert.deepStrictEqual(a.fields.amounts, { total_cost: 313780, deposit: 150000, additional: 163780 }, '不正な種類・負の金額は捨てる');
  assert.deepStrictEqual(a.fields.breakdown, [{ item: '航空券', amount: 210000 }]);
  assert.strictEqual(a.fields.event, 'テスト大会'); assert.strictEqual(a.fields.eventNo, '12'); assert.strictEqual(a.fields.stage, 'final');
  assert.strictEqual(b.fields.paid, 'paid'); assert.strictEqual(b.fields.method, 'cash', '支払済みの記載がある請求書は支払い方法を使う');
  assert.strictEqual(b.fields.issueDate, undefined, '空文字は「記載なし」');
  assert.strictEqual(c.fields.docType, undefined, '領収書は従来と同じ形（docType なし）'); assert.strictEqual(c.fields.paid, undefined);
  assert.ok(AiPrompt.isFailed(d.isReceipt, d.fields), '何も読めない結果は失敗'); assert.ok(AiPrompt.isFailed(e.isReceipt, e.fields), 'other は失敗');
  assert.ok(!AiPrompt.isFailed(a.isReceipt, a.fields) && !AiPrompt.isFailed(c.isReceipt, c.fields));
  assert.ok(AiPrompt.isFailed(true, { issueDate: undefined }) && !AiPrompt.isFailed(true, { issueDate: '2026-12-01' }));
  // 構造化出力の形: 新しい項目は必須で、union 型（null）を増やさない
  const P = AiPrompt.RECEIPT_ITEM_SCHEMA.properties;
  for (const k of ['doc_type', 'billing_stage', 'payment_status', 'issue_date', 'due_date', 'period_start', 'period_end', 'event_name', 'event_no', 'amounts', 'breakdown']) { assert.ok(AiPrompt.RECEIPT_ITEM_SCHEMA.required.includes(k), k); assert.ok(!P[k].anyOf, k + ' に null を許すと union 型が増える'); }
  const p = AiPrompt.chatgptPrompt({ batchId: 'K261221-ABCD', labels: ['R1'], categories: ['遠征費'] });
  for (const s of ['請求書', '遠征費精算書', '予納金', '振込', '返金', '支払済みと判断しない', '発行日・請求日・支払期限を date に入れない', '予納金をもう一度差し引かない']) assert.ok(p.includes(s), s);
  assert.ok(AiPrompt.apiPrompt({ count: 1 }).includes('支払済みと判断しない'), 'API の指示文にも同じルール');
});
t('AI読み取り: 安全ルール（未来日・不正な日付は捨てる／一覧外カテゴリーは使わない／支払方法は推測させない）', () => {
  const ctx = { labels: ['R1', 'R2', 'R3'], categories: ['食費'], today: '2026-12-02' };
  const r = AiPrompt.parseResult({ batch: null, receipts: [
    { label: 'R1', date: '2027-05-01', date_certain: true, total: 100, currency: 'JPY', payment_method: 'card', category: '謎カテゴリ' },
    { label: 'R2', date: '2026-02-30', total: -5, currency: 'yen!', payment_method: 'maybe' },
    { label: 'R3', is_receipt: false, date: null, total: null },
  ] }, ctx);
  const [a, b, c] = r.items;
  assert.strictEqual(a.fields.date, undefined, '未来日を採用してはいけない'); assert.ok(a.issues.includes('日付'));
  assert.strictEqual(a.fields.cat, undefined, '一覧にないカテゴリーは採用しない');
  assert.strictEqual(b.fields.date, undefined); assert.strictEqual(b.fields.amount, undefined); assert.strictEqual(b.fields.cur, undefined); assert.strictEqual(b.fields.method, undefined);
  assert.strictEqual(c.isReceipt, false);
  assert.ok(!AiPrompt.parseResult('ごめんなさい、読めませんでした', ctx).ok, 'JSONが無い回答はエラーにする');
  const prompt = AiPrompt.chatgptPrompt({ batchId: 'B9', labels: ['R1', 'R2'], categories: ['食費'], methods: ['現金'], currencies: ['JPY'] });
  assert.ok(/撮影日や今日の日付で補完しない/.test(prompt) && /推測しない/.test(prompt) && /B9/.test(prompt) && /食費/.test(prompt));
});
t('AI読み取り: 番号が無い回答は、件数が一致する場合のみ順番で対応づける', () => {
  const r = AiPrompt.parseResult('[{"total":100,"currency":"JPY"},{"total":200,"currency":"USD"}]', { labels: ['R1', 'R2'], today: '2026-12-02' });
  assert.deepStrictEqual(r.items.map(i => [i.label, i.fields.amount]), [['R1', 100], ['R2', 200]]);
});
t('AI読み取り: 海外の領収書（欧州の小数点カンマ・香港/台湾/中国の通貨・民國紀年）の規則と金額の正規化', () => {
  const n = v => AiPrompt.normalizeItem({ label: 'R1', total: v }).fields.amount;
  assert.strictEqual(n('28,50'), 28.5); assert.strictEqual(n('1.234,56'), 1234.56); assert.strictEqual(n('1,234'), 1234); assert.strictEqual(n('HK$ 1,280.00'), 1280); assert.strictEqual(n(12.5), 12.5);
  const r = AiPrompt.rules({ categories: ['食費'] });
  assert.ok(/HK\$/.test(r) && /NT\$/.test(r) && /民國/.test(r) && /人民币/.test(r) && /日\/月\/年/.test(r) && /28,50/.test(r), '海外の領収書の規則が指示文にない');
});
t('AI読み取り: 費用の目安（1枚あたり・月100/300/500枚）', () => {
  const e = AiPrompt.estimate('claude-haiku-5-5');
  assert.ok(e.perReceiptUsd > 0 && e.perReceiptUsd < 0.01, 'Haiku 5.5 は1枚1セント未満');
  assert.deepStrictEqual(e.monthly.map(m => m.count), [100, 300, 500]);
  assert.ok(AiPrompt.estimate('claude-opus-5-5').perReceiptUsd > e.perReceiptUsd);
  assert.strictEqual(AiPrompt.estimate('unknown-model'), null);
});
t('支払先の訂正: 本人の修正を学習して優先し、短い名前の置き換えは要確認にする', () => {
  const hist = [{ kind: 'exp', payee: 'JR東日本' }, { kind: 'exp', payee: 'スーパーマーケット見本中央店' }];
  const short = Ocr.correctPayee('JR西日本', hist);
  assert.strictEqual(short.confident, false, '短い名前の1文字違いを確定扱いにしてはいけない');
  const long = Ocr.correctPayee('スーパーマーケット見本中央居', hist);
  assert.strictEqual(long.payee, 'スーパーマーケット見本中央店'); assert.strictEqual(long.confident, true);
  const learned = { [core.norm('B4RAT 食堂')]: '見本食堂' };
  const l = Ocr.correctPayee('B4RAT 食堂', hist, learned);
  assert.deepStrictEqual([l.payee, l.confident, l.learned], ['見本食堂', true, true]);
});
t('管理区分: 取引ごとの指定がプロジェクトより優先され、未指定ならプロジェクトに従う（既存データの意味は変わらない）', () => {
  const P = new Map([['pj', { id: 'pj', scope: 'TEAM TOHOKU PROJECT' }]]);
  assert.strictEqual(Calc.isPersonal({ projId: 'pj' }, P), false);
  assert.strictEqual(Calc.isPersonal({ projId: 'pj', scope: '個人' }, P), true);
  assert.strictEqual(Calc.isPersonal({ scope: 'MFJ' }, P), false);
  assert.strictEqual(Calc.isPersonal({}, P), true);
});
/* ---------- カード請求額・カード明細照合・精算書テンプレート・仕訳（js/finance.js） ---------- */
const Fin = require('../js/finance.js');
t('金額の読み取り: 小数点のカンマ（28,50 / 1.234,56）を小数として読み、3桁区切り（1,234）は従来どおり', () => {
  const { num } = core;
  for (const [v, n] of [['12.5', 12.5], ['28,50', 28.5], ['12,5', 12.5], ['1.234,56', 1234.56], ['1,234', 1234], ['1,234.56', 1234.56], ['1,234,567', 1234567], ['1.234.567', 1234567], ['-1.234.567,89', -1234567.89], ['1.234', 1.234], ['¥3,980', 3980], ['０．９９', 0.99], ['-1,5', -1.5], ['', 0]]) assert.strictEqual(num(v), n, v);
});
t('確定申告の修正履歴: 申告に関わる項目の変更だけを前→後で残し、最新20件・年で絞り込み・削除も記録', () => {
  const a = { id: 'h1', kind: 'exp', date: '2026-03-01', amount: 1000, jpy: 1000, cur: 'JPY', cat: '食費', tax: 'review', burden: 'self', memo: 'x' };
  const same = Object.assign({}, a, { memo: 'y', settle: { status: 'filed' } });
  assert.strictEqual(Fin.withHist(a, same, 'T0'), same, 'メモ・精算状況だけの変更は履歴に残さない');
  const b = Fin.withHist(a, Object.assign({}, a, { amount: 1200, jpy: 1200, tax: 'target' }), '2026-12-01T01:00:00Z');
  assert.deepStrictEqual(b.hist, [{ at: '2026-12-01T01:00:00Z', c: { amount: [1000, 1200], jpy: [1000, 1200], tax: ['review', 'target'] } }]);
  const c = Fin.withHist(b, Object.assign({}, b, { del: '2026-12-02' }), '2026-12-02T00:00:00Z');
  assert.deepStrictEqual(c.hist[1].c, { del: [0, 1] });
  let d = c; for (let i = 0; i < 30; i++) d = Fin.withHist(d, Object.assign({}, d, { amount: 2000 + i }), 'T' + String(i).padStart(2, '0'));
  assert.strictEqual(d.hist.length, 20);
  const rows = Fin.historyRows([c, { id: 'h2', date: '2025-01-01', hist: c.hist }], 2026);
  assert.deepStrictEqual(rows.map(r => r.label), ['削除', '金額', '円換算', '確定申告']);
  assert.strictEqual(rows[3].from, '要確認'); assert.strictEqual(rows[3].to, '申告対象');
  assert.strictEqual(Fin.historyRows([c], 2025).length, 0);
});
t('カード確定請求額: 一括修正の対象と、確定額でのレート・円換算の再計算（外貨金額は保持）', () => {
  const list = [
    { id: 'f1', kind: 'exp', date: '2026-11-03', cur: 'USD', amount: 25.5, rate: 150, jpy: 3825, method: 'クレジットカード', fxSource: { src: 'frankfurter.app (ECB)' } },
    { id: 'f2', kind: 'exp', date: '2026-11-04', cur: 'EUR', amount: 10, rate: 0, jpy: 0, method: '楽天カード', rateMissing: true },
    { id: 'f3', kind: 'exp', date: '2026-11-04', cur: 'EUR', amount: 10, rate: 160, jpy: 1600, method: '現金' },
    { id: 'f4', kind: 'exp', date: '2026-11-04', cur: 'EUR', amount: 10, rate: 160, jpy: 1600, method: 'クレジットカード', billed: 1650 },
    { id: 'f5', kind: 'exp', date: '2026-11-04', cur: 'JPY', amount: 1000, rate: 1, jpy: 1000, method: 'クレジットカード' },
    { id: 'f6', kind: 'exp', date: '2026-11-04', cur: 'USD', amount: 5, rate: 150, jpy: 750, method: 'クレジットカード', del: '2026-11-05' },
  ];
  assert.deepStrictEqual(Fin.billedTargets(list).map(x => x.id), ['f1', 'f2']);
  assert.deepStrictEqual(Fin.groupTargets(Fin.billedTargets(list)).map(g => g.key), ['2026-11|クレジットカード', '2026-11|楽天カード']);
  const o = Fin.withBilled(list[0], '3,901', '2026-12-01T00:00:00Z');
  assert.strictEqual(o.billed, 3901); assert.strictEqual(o.jpy, 3901); assert.strictEqual(o.rate, 152.9804); assert.strictEqual(o.amount, 25.5); assert.strictEqual(o.cur, 'USD');
  assert.strictEqual(o.fxSource.src, 'カード確定請求額'); assert.strictEqual(o.fxSource.at, '2026-12-01T00:00:00Z'); assert.strictEqual(o.fxSource.prev.rate, 150);
  const o2 = Fin.withBilled(list[1], 1720, 'x'); assert.ok(!('rateMissing' in o2)); assert.strictEqual(o2.rate, 172);
  assert.strictEqual(Fin.withBilled(list[0], '', 'x'), null);
  assert.strictEqual(list[0].billed, undefined, '元の取引を書き換えてはいけない');
  assert.strictEqual(Calc.eff(o), 3901);
});
t('カード明細: 列の推定・見出し行の推定・行の読み取り（合計行は除外、同じ店・金額の行も区別）', () => {
  const rows = [['会員名', '山田様', ''], ['カード', 'VISA', ''], ['利用日', '利用店名・商品名', '利用者', '支払方法', '利用金額', '支払手数料', '支払総額', '現地通貨額', '通貨略称'],
    ['2026/11/03', 'STARBUCKS COFFEE', '本人', '1回払い', '480', '0', '480', '', ''], ['2026/11/03', 'STARBUCKS COFFEE', '本人', '1回払い', '480', '0', '480', '', ''],
    ['2026/11/05', 'HOTEL PARIS', '本人', '1回払い', '24,512', '0', '24,512', '150.00', 'EUR'], ['', '合計', '', '', '25,472', '', '', '', '']];
  const hi = Fin.guessStmtHeader(rows); assert.strictEqual(hi, 2);
  const m = Fin.guessStmtMap(rows[hi]); assert.deepStrictEqual([m.date, m.payee, m.amount, m.foreign, m.cur], [0, 1, 4, 7, 8]);
  const lines = Fin.parseStatement(rows, hi, m);
  assert.strictEqual(lines.length, 3);
  assert.notStrictEqual(lines[0].fp, lines[1].fp, '同じ日・店・金額の2行目を重複扱いにしない');
  assert.deepStrictEqual([lines[2].date, lines[2].amount, lines[2].foreign, lines[2].cur], ['2026-11-05', 24512, 150, 'EUR']);
  assert.strictEqual(Fin.parseStatement(rows, hi, m)[2].fp, lines[2].fp, '同じ内容なら同じ指紋（再取り込みの重複防止）');
  const jcb = Fin.guessStmtMap(['ご利用日', 'ご利用先など', 'ご利用金額(円)', '支払区分', '現地通貨額', '通貨略称', '換算レート']);
  assert.deepStrictEqual([jcb.date, jcb.payee, jcb.amount, jcb.foreign, jcb.cur], [0, 1, 2, 4, 5]);
});
t('カード明細: 照合スコア（日付±5日・円の金額±1円・外貨金額・暫定円換算±7%・支払先の類似度）と3分類', () => {
  assert.strictEqual(Fin.payeeSim('スターバックス 渋谷店', 'スターバックス'), 1);
  assert.strictEqual(Fin.payeeSim('HOTEL PARIS OPERA', 'Hotel Paris'), 1);
  assert.ok(Fin.payeeSim('ABCマート', 'XYZ商店') < 0.2);
  const txs = [
    { id: 'j1', kind: 'exp', date: '2026-11-03', cur: 'JPY', amount: 480, jpy: 480, payee: 'スターバックス', method: 'クレジットカード' },
    { id: 'u1', kind: 'exp', date: '2026-11-04', cur: 'EUR', amount: 150, rate: 160, jpy: 24000, payee: 'Hotel Paris', method: 'クレジットカード' },
    { id: 'u2', kind: 'exp', date: '2026-11-10', cur: 'USD', amount: 20, rate: 150, jpy: 3000, payee: 'Uber', method: 'クレジットカード' },
    { id: 'j2', kind: 'exp', date: '2026-11-20', cur: 'JPY', amount: 1000, jpy: 1000, payee: 'コンビニA' }, { id: 'j3', kind: 'exp', date: '2026-11-21', cur: 'JPY', amount: 1000, jpy: 1000, payee: 'コンビニB' },
    { id: 'old', kind: 'exp', date: '2026-10-01', cur: 'JPY', amount: 777, jpy: 777 },
    { id: 'inc', kind: 'inc', date: '2026-11-03', cur: 'JPY', amount: 480, jpy: 480 },
  ];
  const L = (idx, date, payee, amount, foreign, cur) => ({ idx, row: idx + 2, date, payee, amount, foreign: foreign || 0, cur: cur || '', fp: 'fp' + idx });
  const lines = [L(0, '2026-11-03', 'STARBUCKS', 480), L(1, '2026-11-06', 'HOTEL PARIS', 24512, 150, 'EUR'), L(2, '2026-11-12', 'UBER TRIP', 3150), L(3, '2026-11-20', 'ローソン', 1000), L(4, '2026-11-20', '書店', 5555), L(5, '2026-10-01', 'X', 777), L(6, '2026-11-25', '返金', -500)];
  const s0 = Fin.scoreCandidate(lines[0], txs[0]); assert.strictEqual(s0.how, 'jpy'); assert.strictEqual(s0.dd, 0);
  assert.strictEqual(Fin.scoreCandidate(lines[0], txs[6]), null, '収入は照合しない');
  assert.strictEqual(Fin.scoreCandidate(L(9, '2026-11-10', 'S', 480), txs[0]), null, '日付が6日以上離れていれば対象外');
  assert.strictEqual(Fin.scoreCandidate(lines[1], txs[1]).how, 'foreign');
  assert.strictEqual(Fin.scoreCandidate(lines[2], txs[2]).how, 'approx'); // 3150 は暫定 3000 の +5%
  assert.strictEqual(Fin.scoreCandidate(L(9, '2026-11-12', 'UBER', 3300), txs[2]), null, '暫定円換算から7%超ずれていれば外貨金額なしでは候補にしない');
  const res = Fin.matchStatement(lines, txs, { fp5: 'm1' });
  assert.deepStrictEqual(res.map(r => r.status), ['matched', 'matched', 'cands', 'cands', 'none', 'done', 'refund']);
  assert.strictEqual(res[0].pick, 'j1'); assert.strictEqual(res[1].pick, 'u1');
  assert.deepStrictEqual(res[3].cands.map(c => c.id).sort(), ['j2', 'j3'], '同点に近い候補が複数なら自動では選ばない');
  // 1つの取引は1行にしか自動で割り当てない
  const dup = Fin.matchStatement([L(0, '2026-11-03', 'STARBUCKS', 480), L(1, '2026-11-03', 'STARBUCKS', 480)], [txs[0]], {});
  assert.strictEqual(dup.filter(r => r.status === 'matched').length, 1); assert.strictEqual(dup[1].status, 'none');
  // 反映: 外貨は確定請求額、円は金額を変えずに照合済みの印だけ。該当なしは新規登録（取り消し用のID付き）
  const sel = new Map([[0, 'j1'], [1, 'u1'], [4, 'new']]);
  const byId = id => txs.find(x => x.id === id);
  const plan = Fin.buildApply(res, sel, byId, { at: 'AT', impId: 'm9', method: '楽天カード', newId: i => 'n' + i });
  const u1 = plan.updates.find(u => u.id === 'u1').after, j1 = plan.updates.find(u => u.id === 'j1').after;
  assert.strictEqual(u1.billed, 24512); assert.strictEqual(u1.jpy, 24512); assert.strictEqual(u1.amount, 150); assert.strictEqual(u1.rate, 163.4133); assert.strictEqual(u1.cardMatched.imp, 'm9');
  assert.strictEqual(j1.amount, 480); assert.strictEqual(j1.jpy, 480); assert.strictEqual(j1.billed, undefined); assert.strictEqual(j1.cardMatched.diff, 0);
  assert.strictEqual(plan.creates.length, 1); const n0 = plan.creates[0];
  assert.deepStrictEqual([n0.kind, n0.amount, n0.cur, n0.jpy, n0.src, n0.importId, n0.method, n0.tax, n0.cat], ['exp', 5555, 'JPY', 5555, 'card-import', 'm9', '楽天カード', 'review', '']);
  assert.deepStrictEqual(plan.fps.sort(), ['fp0', 'fp1', 'fp4']);
  // 取り消し: 元の値に戻る（無かった項目は消える）
  const back = Fin.revert(u1, plan.updates.find(u => u.id === 'u1').before);
  assert.deepStrictEqual([back.billed, back.jpy, back.rate, back.cardMatched], [undefined, 24000, 160, undefined]);
  // 照合済みの取引は次の照合で候補にならない
  assert.strictEqual(Fin.scoreCandidate(lines[0], j1), null);
  // 円の取引で金額が違う場合は差額を記録するだけ（取引の金額は変えない）
  const jd = Fin.buildApply([{ line: L(0, '2026-11-03', 'S', 481), cands: [] }], new Map([[0, 'j1']]), byId, { at: 'AT', impId: 'm', newId: () => 'z' }).updates[0].after;
  assert.strictEqual(jd.amount, 480); assert.strictEqual(jd.cardMatched.diff, 1);
});
t('精算書テンプレート: 列・列名・順番・日付書式・外貨列の有無が出力に反映され、領収書ファイル名がZIPと一致する', () => {
  const [std, simple] = Fin.templates({});
  assert.deepStrictEqual([std.name, simple.name], ['標準', '会社提出用（シンプル）']);
  const txs = [
    { id: 'a', kind: 'exp', date: '2026-11-05', payee: 'Hotel/Paris', cat: '宿泊費', cur: 'EUR', amount: 150, rate: 160, jpy: 24000, billed: 24512, burden: 'adv_company', receiptIds: ['r1', 'r2'], tripId: 'T' },
    { id: 'b', kind: 'exp', date: '2026-11-03', payee: 'タクシー', cat: '交通費', cur: 'JPY', amount: 3000, rate: 1, jpy: 3000, burden: 'adv_company', receiptIds: [] },
  ];
  const rcs = { r1: { id: 'r1', mime: 'image/jpeg' }, r2: { id: 'r2', mime: 'application/pdf' } };
  const ctx = { name: id => (id === 'T' ? 'パリ大会' : '') };
  const r = Fin.buildSettlement({ txs, tpl: std, rcsOf: t => (t.receiptIds || []).map(id => rcs[id]), ctx, title: 'パリ大会' });
  const det = r.sheets['精算明細'];
  assert.deepStrictEqual(Object.keys(det[0]), ['No.', '利用日', '支払先', '内容', 'カテゴリー', '大会・遠征', '通貨', '金額（外貨）', '為替レート', 'カード請求額', '精算対象額(円)', '円換算の状態', '支払い方法', '領収書ファイル名', 'メモ']);
  assert.deepStrictEqual(det.map(x => x['No.']), [1, 2]); assert.strictEqual(det[0]['利用日'], '2026-11-03', '日付順');
  assert.strictEqual(det[1]['精算対象額(円)'], 24512, 'カード請求額を優先');
  assert.deepStrictEqual(r.files.map(f => f.name), ['02_2026-11-05_Hotel_Paris_24512-1.jpg', '02_2026-11-05_Hotel_Paris_24512-2.pdf']);
  assert.strictEqual(det[1]['領収書ファイル名'], r.files.map(f => f.name).join(' / '));
  assert.deepStrictEqual(r.sheets['領収書一覧'].map(x => x['領収書ファイル名']), r.files.map(f => f.name));
  assert.strictEqual(r.total, 27512); assert.ok(r.sheets['サマリー'].some(x => x['項目'] === '宿泊費（1件）' && x['内容'] === 24512));
  const r2 = Fin.buildSettlement({ txs, tpl: simple, rcsOf: t => (t.receiptIds || []).map(id => rcs[id]), ctx });
  const d2 = r2.sheets['経費明細'];
  assert.deepStrictEqual(Object.keys(d2[0]), ['No.', '利用日', '支払先', 'カテゴリー', '精算対象額(円)', '領収書ファイル名']);
  assert.deepStrictEqual(d2.map(x => x['カテゴリー']), ['交通費', '宿泊費'], 'カテゴリー別に並ぶ'); assert.strictEqual(d2[0]['利用日'], '2026/11/03');
  // 利用者が変更したテンプレート（列名変更・並べ替え・外貨列を含めない設定）
  const custom = Object.assign({}, std, { includeForeign: false, dateFormat: 'M/D', columns: [{ key: 'claim', label: '請求額' }, { key: 'date', label: '日付' }, { key: 'cur' }, { key: 'trip' }] });
  const d3 = Fin.renderRows(custom, [{ t: txs[0], no: 1, files: [] }], ctx);
  assert.deepStrictEqual(d3, [{ '請求額': 24512, '日付': '11/5', '大会・遠征': 'パリ大会' }]);
  assert.deepStrictEqual(Fin.templates({ settleTemplates: [custom] }).map(x => x.id), [std.id]);
});
t('二重申請の防止: 精算済み・他の未精算の申請に含まれる取引は対象外、自分の申請の取引は対象', () => {
  const b = { id: 'B1', title: '11月分', status: 'filed' };
  const get = id => (id === 'B1' ? b : null);
  assert.strictEqual(Fin.eligibility({ settle: { status: 'unfiled' } }, get).ok, true);
  assert.strictEqual(Fin.eligibility({}, get).ok, true);
  const e = Fin.eligibility({ settle: { status: 'filed', batchId: 'B1' } }, get); assert.strictEqual(e.ok, false); assert.ok(/11月分/.test(e.reason));
  assert.strictEqual(Fin.eligibility({ settle: { status: 'settled', batchId: 'B1' } }, get).ok, false);
  assert.strictEqual(Fin.eligibility({ settle: { status: 'filed', batchId: 'B1' } }, get, 'B1').ok, true);
});
t('仕訳CSV: 勘定科目の対応（初期値・変更）、合計が確定申告の申告対象の収入・経費と一致、給与・現物・精算金は含めない', () => {
  const P = new Map();
  const txs = [
    { id: 'e1', kind: 'exp', date: '2026-03-02', cat: '航空券', amount: 50000, cur: 'JPY', jpy: 50000, burden: 'self', tax: 'target', payee: 'ANA' },
    { id: 'e2', kind: 'exp', date: '2026-03-05', cat: '通信費', amount: 10000, cur: 'JPY', jpy: 10000, burden: 'self', tax: 'target', taxRatio: 30 },
    { id: 'e3', kind: 'exp', date: '2026-03-06', cat: '謎の費目', amount: 2000, cur: 'JPY', jpy: 2000, burden: 'self', tax: 'target' },
    { id: 'e4', kind: 'exp', date: '2026-03-07', cat: '宿泊費', amount: 30000, cur: 'JPY', jpy: 30000, burden: 'adv_company', settle: { status: 'settled', amount: 30000 }, tax: 'target' },
    { id: 'e5', kind: 'exp', date: '2026-03-08', cat: '食費', amount: 900, cur: 'JPY', jpy: 900, burden: 'self', tax: 'review' },
    { id: 'i1', kind: 'inc', date: '2026-04-01', cat: '個人レッスン', amount: 80000, cur: 'JPY', jpy: 80000, incCls: 'misc', incType: 'cash', tax: 'target', payee: '生徒A' },
    { id: 'i2', kind: 'inc', date: '2026-04-02', cat: '賞金', amount: 20000, cur: 'JPY', jpy: 20000, incCls: 'misc', incType: 'cash', tax: 'target' },
    { id: 'i3', kind: 'inc', date: '2026-04-25', cat: '給与', amount: 300000, cur: 'JPY', jpy: 300000, incCls: 'salary', tax: 'target' },
    { id: 'i4', kind: 'inc', date: '2026-04-26', cat: 'スポンサー収入', amount: 10000, cur: 'JPY', jpy: 10000, incCls: 'misc', incType: 'inkind', tax: 'target' },
  ];
  const rep = Calc.taxReport(txs, P, 2026);
  const rows = Fin.journalRows(rep, Fin.accounts({}));
  assert.deepStrictEqual(Object.keys(rows[0]), ['日付', '借方勘定科目', '借方金額', '貸方勘定科目', '貸方金額', '摘要', '取引先', '税区分']);
  const exp = rows.filter(r => r['貸方勘定科目'] === '事業主借'), inc = rows.filter(r => r['借方勘定科目'] === '事業主貸');
  assert.strictEqual(core.sum(exp, r => r['借方金額']), rep.miscExpense); assert.strictEqual(core.sum(inc, r => r['貸方金額']), rep.miscIncome);
  assert.strictEqual(rep.miscExpense, 50000 + 3000 + 2000); assert.strictEqual(rep.miscIncome, 100000);
  assert.deepStrictEqual(exp.map(r => r['借方勘定科目']), ['旅費交通費', '通信費', '雑費']);
  assert.deepStrictEqual(inc.map(r => r['貸方勘定科目']), ['売上高', '雑収入']);
  assert.strictEqual(rows[0]['日付'], '2026/03/02'); assert.strictEqual(rows[0]['取引先'], 'ANA');
  const rows2 = Fin.journalRows(rep, Fin.accounts({ accountMap: { exp: { '通信費': '通信費(按分)' }, expCredit: '未払金', taxClass: '対象外' } }));
  assert.strictEqual(rows2[1]['借方勘定科目'], '通信費(按分)'); assert.strictEqual(rows2[1]['貸方勘定科目'], '未払金'); assert.strictEqual(rows2[0]['借方勘定科目'], '旅費交通費'); assert.strictEqual(rows2[0]['税区分'], '対象外');
  assert.deepStrictEqual(Fin.reviewReasons({ kind: 'exp', tax: 'review', cat: '', receiptIds: [] }), ['確定申告の区分が要確認', 'カテゴリー未設定', '領収書なし']);
  assert.deepStrictEqual(Fin.reviewReasons({ kind: 'inc', tax: 'target', cat: '賞金' }), []);
});
t('精算金は収入に二重計上しない（立替の精算・カード確定額の反映・申請のどの段階でも収入は変わらない）', () => {
  const P = new Map(), cats = [];
  const base = [
    { id: 'i', kind: 'inc', date: '2026-05-01', cat: '講演', amount: 50000, cur: 'JPY', jpy: 50000, incCls: 'misc', tax: 'target' },
    { id: 'a', kind: 'exp', date: '2026-05-02', cat: '航空券', amount: 1000, cur: 'USD', rate: 150, jpy: 150000, burden: 'adv_company', method: 'クレジットカード', settle: { status: 'unfiled' }, tax: 'target' },
  ];
  const s0 = Calc.summary(base, P, cats, '2026'), t0 = Calc.taxReport(base, P, 2026);
  assert.strictEqual(s0.income, 50000); assert.strictEqual(s0.self, 0); assert.strictEqual(Calc.unsettledOf(base[1]), 150000);
  // カード確定請求額を反映 → 未精算の立替額は変わるが収入は不変
  const billed = [base[0], Fin.withBilled(base[1], 152000, 'x')];
  assert.strictEqual(Calc.summary(billed, P, cats, '2026').income, 50000); assert.strictEqual(Calc.unsettledOf(billed[1]), 152000);
  // 申請済み・確認中でも収入は不変
  for (const status of ['filed', 'checking']) { const x = [base[0], Object.assign({}, billed[1], { settle: { status, batchId: 'B' } })]; assert.strictEqual(Calc.summary(x, P, cats, '2026').income, 50000); assert.strictEqual(Calc.taxReport(x, P, 2026).miscIncome, 50000); }
  // 精算済み（満額）: 自己負担0・収入は増えない・経費にも入らない
  const full = [base[0], Object.assign({}, billed[1], { settle: { status: 'settled', amount: 152000 } })];
  const s1 = Calc.summary(full, P, cats, '2026'), t1 = Calc.taxReport(full, P, 2026);
  assert.strictEqual(s1.income, 50000); assert.strictEqual(s1.self, 0); assert.strictEqual(t1.miscIncome, t0.miscIncome); assert.strictEqual(t1.miscExpense, 0); assert.strictEqual(t1.advSettled, 152000);
  assert.strictEqual(Calc.outstanding(full).unsettled, 0);
  // 一部精算: 差額だけが自己負担（経費）になり、収入はやはり不変
  const part = [base[0], Object.assign({}, billed[1], { settle: { status: 'settled', amount: 140000 } })];
  assert.strictEqual(Calc.summary(part, P, cats, '2026').income, 50000); assert.strictEqual(Calc.selfOf(part[1]), 12000); assert.strictEqual(Calc.taxReport(part, P, 2026).miscExpense, 12000);
  // 仕訳にも精算金は収入として出てこない
  const j = Fin.journalRows(Calc.taxReport(part, P, 2026), Fin.accounts({}));
  assert.strictEqual(core.sum(j.filter(r => r['借方勘定科目'] === '事業主貸'), r => r['貸方金額']), 50000);
  assert.strictEqual(Calc.monthly(full, P, 2026)[4].income, 50000);
});
t('更新管理: 版数表記が全ファイルで一致し、Service Worker が公開ファイルをすべてキャッシュ対象にしている', () => {
  const fs = require('fs'), path = require('path'), root = path.join(__dirname, '..');
  const sw = fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const swVer = (sw.match(/^const APP_VERSION = '([^']+)';$/m) || [])[1];
  const coreVer = (fs.readFileSync(path.join(root, 'js/core.js'), 'utf8').match(/^const APP_VERSION = '([^']+)';$/m) || [])[1];
  assert.strictEqual(coreVer, pkg.version, 'js/core.js と package.json の版数が違う');
  assert.strictEqual(swVer, pkg.version, 'service-worker.js と package.json の版数が違う');
  // デプロイ時に BUILD_ID を置換するため、この行の形を変えてはいけない（.github/workflows/deploy.yml）
  assert.ok(/^const BUILD_ID = 'dev';$/m.test(sw), "service-worker.js に const BUILD_ID = 'dev'; の行が無い");
  const listed = new Set((sw.match(/'\.\/[^']+'/g) || []).map(x => x.slice(3, -1)));
  const files = [...fs.readdirSync(path.join(root, 'js')).map(f => 'js/' + f), ...fs.readdirSync(path.join(root, 'vendor')).flatMap(f => fs.statSync(path.join(root, 'vendor', f)).isDirectory() ? fs.readdirSync(path.join(root, 'vendor', f)).map(g => 'vendor/' + f + '/' + g) : ['vendor/' + f]), ...fs.readdirSync(path.join(root, 'icons')).map(f => 'icons/' + f)];
  const missing = files.filter(f => !listed.has(f));
  assert.deepStrictEqual(missing, [], 'Service Worker のキャッシュ一覧に無いファイルがある（オフラインで読めなくなる）');
});
t('マニフェスト: ホーム画面のアプリを継続利用できる（start_url/scope 不変・id なし）、アイコンが公開・キャッシュされる', () => {
  const fs = require('fs'), path = require('path'), root = path.join(__dirname, '..');
  const m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.strictEqual(m.start_url, './'); assert.strictEqual(m.scope, './');
  assert.ok(!('id' in m), 'manifest に id を追加すると既存のホーム画面アプリと別物扱いになりうる');
  for (const sc of m.shortcuts || []) assert.ok(/^\.\//.test(sc.url), 'ショートカットの URL がアプリの範囲外: ' + sc.url);
  assert.ok(!m.share_target || /^\.\//.test(m.share_target.action), '共有の受け先がアプリの範囲外');
  const deploy = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
  assert.ok(/cp -r [^\n]*\bicons\b[^\n]* dist\//.test(deploy), 'deploy.yml が icons/ を公開フォルダにコピーしていない');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const refs = [...m.icons.map(i => i.src), ...[...html.matchAll(/<link rel="(?:apple-touch-icon|icon)"[^>]*href="([^"]+)"/g)].map(x => x[1])];
  assert.ok(refs.some(r => /apple-touch-icon/.test(html) && /icon-180\.png$/.test(r)));
  for (const r of refs) assert.ok(fs.existsSync(path.join(root, r)), 'アイコンが無い: ' + r);
});
const Backup = require('../js/backup.js');
t('バックアップ: 画像をサイズ・枚数の上限でファイルに分け、1ファイル目にデータ分の容量を見込む', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: 'r' + i, size: 100 }));
  const p = Backup.planParts(items, { maxBytes: 350, maxImages: 3, firstReserve: 120 });
  assert.deepStrictEqual(p.map(x => x.length), [2, 3, 3, 2]); // 1ファイル目は 120 + 200 で満杯
  assert.deepStrictEqual(p.flat().map(x => x.id), items.map(x => x.id)); // 漏れ・重複なし
  assert.deepStrictEqual(Backup.planParts([], { maxBytes: 10, maxImages: 2, firstReserve: 50 }), [[]]); // 画像なしでもデータのファイルは作る
  const big = Backup.planParts([{ id: 'a', size: 5 }, { id: 'b', size: 999 }, { id: 'c', size: 5 }], { maxBytes: 100, maxImages: 80 });
  assert.deepStrictEqual(big.map(x => x.map(y => y.id)), [['a'], ['b'], ['c']]); // 上限超えの1枚は単独
  // データだけで上限を超える場合も画像は2ファイル目以降へ
  assert.deepStrictEqual(Backup.planParts([{ id: 'a', size: 5 }], { maxBytes: 100, maxImages: 80, firstReserve: 200 }).map(x => x.length), [0, 1]);
  assert.strictEqual(Backup.fileName(new Date(2026, 11, 2, 9, 5), 3, 12), 'MYFINANCE_backup_20261202_0905_part03-of-12.keihibackup');
});
t('バックアップ: 復元の統合は id ごとに updated の新しい方を採用し、何度復元しても重複しない', () => {
  const local = { tx: new Map([['a', { id: 'a', updated: '2026-02-01' }], ['b', { id: 'b', updated: '2026-03-01' }]]), rc: new Map(), misc: new Map() };
  const data = { app: 'keihi', tx: [{ id: 'a', updated: '2026-01-01' }, { id: 'b', updated: '2026-04-01' }, { id: 'c', updated: '2026-01-01', del: '2026-01-02' }, { foo: 1 }], rc: [{ id: 'r1', updated: '2026-01-01' }], misc: [] };
  const get = (k, id) => local[k].get(id);
  const p = Backup.planRecords(data, get);
  assert.deepStrictEqual(p.add.map(x => x[1].id), ['c', 'r1']); // ごみ箱のデータも復元対象
  assert.deepStrictEqual(p.update.map(x => x[1].id), ['b']);
  assert.strictEqual(p.skip, 1); assert.strictEqual(p.bad, 1);
  for (const [k, d] of [...p.add, ...p.update]) local[k].set(d.id, d);
  const p2 = Backup.planRecords(data, get);
  assert.strictEqual(p2.add.length + p2.update.length, 0);
  assert.strictEqual(Backup.planRecords({ app: 'other' }, get), null);
});
t('バックアップ: 端末の設定から秘密情報（ログイン情報・トークン）を除き、ファイルの組み合わせを検査する', () => {
  const out = Backup.sanitizeLocal({ kh_ai_cfg: JSON.stringify({ mode: 'api', proxyUrl: 'https://x', session: { token: 'SECRET' }, apiToken: 'T' }), kh_last: '{"method":"cash"}', sb_key: 'k', kh_ocrspace_key: 'k2' });
  assert.deepStrictEqual(JSON.parse(out.kh_ai_cfg), { mode: 'api', proxyUrl: 'https://x' });
  assert.ok(!('sb_key' in out) && !('kh_ocrspace_key' in out));
  assert.ok(!JSON.stringify(out).includes('SECRET'));
  const c = Backup.checkParts([{ backupId: 'x', index: 1, total: 4 }, { backupId: 'x', index: 3, total: 4 }, { backupId: 'x', index: 3, total: 4 }]);
  assert.deepStrictEqual(c.missing, [2, 4]); assert.deepStrictEqual(c.present, [1, 3]); assert.deepStrictEqual(c.dup, [3]);
  assert.strictEqual(Backup.checkParts([{ backupId: 'x', index: 1, total: 1 }, { backupId: 'y', index: 1, total: 1 }]).error, 'mixed');
  assert.strictEqual(Backup.extFor('image/png'), 'png'); assert.strictEqual(Backup.extFor('application/pdf'), 'pdf');
  assert.strictEqual(Backup.sniffMime(Uint8Array.from([0x89, 0x50, 0x4E, 0x47, 13, 10, 26, 10, 0, 0, 0, 13])), 'image/png');
  assert.strictEqual(Backup.sniffMime(Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0, 0, 0, 0])), 'application/pdf');
});
t('バックアップ状況: 未実施→必要、直後→不要、14日超→必要、30件超の変更→必要、通知は3日に1回', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const rec = n => Array.from({ length: n }, (_, i) => ['tx', { id: 't' + i, updated: '2026-12-01T00:00:00Z' }]);
  assert.strictEqual(Backup.computeStatus(null, [], now).needed, false); // データが無ければ不要
  const s0 = Backup.computeStatus(null, rec(3), now);
  assert.strictEqual(s0.needed, true); assert.strictEqual(s0.lastAt, null); assert.strictEqual(s0.ageDays, null); assert.strictEqual(s0.itemsSinceBackup, 3); assert.ok(/一度も/.test(s0.reason));
  const s1 = Backup.computeStatus('2026-12-02T00:00:00Z', rec(40).concat([['misc', { id: 'settings', updated: '2026-12-02T01:00:00Z' }]]), now);
  assert.deepStrictEqual([s1.needed, s1.ageDays, s1.itemsSinceBackup, s1.reason], [false, 0, 0, '']);
  const s2 = Backup.computeStatus('2026-11-10T00:00:00Z', rec(2), now);
  assert.strictEqual(s2.needed, true); assert.strictEqual(s2.ageDays, 22); assert.ok(/22日/.test(s2.reason));
  const many = rec(31).map(([k, r]) => [k, Object.assign({}, r, { updated: '2026-12-02T06:00:00Z' })]);
  const s3 = Backup.computeStatus('2026-12-01T00:00:00Z', many, now);
  assert.strictEqual(s3.needed, true); assert.strictEqual(s3.itemsSinceBackup, 31); assert.strictEqual(s3.changes.tx, 31);
  assert.strictEqual(Backup.computeStatus('2026-12-01T00:00:00Z', many.slice(0, 30), now).needed, false);
  assert.strictEqual(Backup.shouldRemindAt(s3, null, now), true);
  assert.strictEqual(Backup.shouldRemindAt(s3, '2026-11-30T13:00:00Z', now), false);
  assert.strictEqual(Backup.shouldRemindAt(s3, '2026-11-29T11:00:00Z', now), true);
  assert.strictEqual(Backup.shouldRemindAt(s1, null, now), false);
});
t('ホームの「やること」: 件数の判定が取引一覧の絞り込みと同じ定義で数えられる', () => {
  const td = '2026-12-02';
  const base = { kind: 'exp', date: '2026-11-01', cat: '食費', payee: 'A', cur: 'JPY', amount: 100, jpy: 100, method: '現金', burden: 'self', tax: 'review' };
  const txs = [
    Object.assign({}, base, { id: 1 }),                                   // 何もなし（申告区分の要確認のみ）
    Object.assign({}, base, { id: 2, cat: '' }),                          // 要確認: カテゴリー未設定
    Object.assign({}, base, { id: 3, payee: ' ' }),                       // 要確認: 支払先未入力
    Object.assign({}, base, { id: 4, date: '2026-12-25' }),               // 要確認: 未来の日付
    Object.assign({}, base, { id: 5, cur: 'USD', rateMissing: true }),    // レート未確定
    Object.assign({}, base, { id: 6, cur: 'EUR', method: 'クレジットカード', billed: null, jpy: 3200 }), // カード請求額未確定
    Object.assign({}, base, { id: 7, cur: 'EUR', method: 'デビットカード', billed: 3300 }),             // 請求額入力済み → 対象外
    Object.assign({}, base, { id: 8, cur: 'EUR', method: '現金' }),                                    // カード以外 → 対象外
    Object.assign({}, base, { id: 9, burden: 'adv_company' }),                                         // 未申請（settle なし）
    Object.assign({}, base, { id: 10, burden: 'adv_other', settle: { status: 'unfiled' } }),           // 未申請
    Object.assign({}, base, { id: 11, burden: 'adv_company', settle: { status: 'filed' } }),           // 未精算
    Object.assign({}, base, { id: 12, burden: 'adv_company', settle: { status: 'checking' } }),        // 未精算
    Object.assign({}, base, { id: 13, burden: 'adv_company', settle: { status: 'settled' } }),         // 精算済み → 対象外
    { id: 14, kind: 'inc', date: '2026-10-01', cat: '賞金', payee: 'B', cur: 'JPY', jpy: 5000, payStatus: 'unpaid', incType: 'cash', dueDate: '2026-11-01', tax: 'target' }, // 未入金（期日超過）
    { id: 15, kind: 'inc', date: '2026-10-01', cat: '賞金', payee: 'B', cur: 'JPY', jpy: 5000, incType: 'inkind', tax: 'target' },  // 現物 → 対象外
    { id: 16, kind: 'inc', date: '2026-10-01', cat: '賞金', payee: 'B', cur: 'JPY', jpy: 5000, payStatus: 'paid', incType: 'cash', tax: 'target' },
  ];
  const c = Calc.todoCounts(txs, td, '2026');
  assert.deepStrictEqual([c.review, c.noCat, c.noPayee, c.future], [3, 1, 1, 1]);
  assert.strictEqual(c.ratemissing, 1); assert.strictEqual(c.cardbill, 1); assert.strictEqual(c.cardbillAmt, 3200);
  assert.deepStrictEqual([c.unfiled, c.unfiledOther, c.unsettled, c.filed, c.checking], [2, 1, 2, 1, 1]);
  assert.deepStrictEqual([c.unpaid, c.unpaidAmt, c.late], [1, 5000, 1]);
  assert.strictEqual(c.taxReview, 13);
  // 一覧の絞り込み（#tx?f=...）は同じ判定を使う
  for (const k of Calc.TX_FLAGS) {
    const n2 = txs.filter(x => Calc.txFlag(k, x, td)).length;
    assert.strictEqual(n2, c[k], k + ' の件数が一致しない');
  }
  assert.strictEqual(Calc.txFlag('nope', txs[0], td), false);
});

t('同期: 受信した内容の判定（新しい方を残し、もう一方は競合コピー。削除と編集なら編集を残す）', () => {
  const { SyncLogic: L } = require('../js/cloud.js');
  const U = 'user-1';
  const row = (data, rev, extra) => Object.assign({ kind: 'tx', id: 't1', data: Object.assign({ id: 't1' }, data), deleted: !!data.del, rev, device_id: 'dB' }, extra || {});
  // この端末に無い → 受け取る（同期の管理情報を付ける）
  let r = L.resolve({ local: null, row: row({ amount: 1, updated: '2026-01-01T00:00:00Z' }, 5), dirty: false, uid: U, device: 'dA' });
  assert.strictEqual(r.action, 'take'); assert.deepStrictEqual(r.doc._sync, { r: 5, u: U }); assert.strictEqual(r.rows, null);
  // 受け取り済み（自分が送ったもの）→ 何もしない
  const synced = { id: 't1', amount: 1, updated: '2026-01-01T00:00:00Z', _sync: { r: 5, u: U } };
  assert.strictEqual(L.resolve({ local: synced, row: row({ amount: 1 }, 5), dirty: false, uid: U }).action, 'skip');
  // 別アカウントで同期した rev は基準にしない
  assert.strictEqual(L.baseRev({ _sync: { r: 9, u: 'other' } }, U), null);
  // この端末に未送信の変更が無い → 相手の変更は（時計がずれていても）そのまま受け取る
  r = L.resolve({ local: synced, row: row({ amount: 2, updated: '2025-12-31T00:00:00Z' }, 7), dirty: false, uid: U });
  assert.strictEqual(r.action, 'take'); assert.strictEqual(r.doc.amount, 2); assert.strictEqual(r.doc._sync.r, 7);
  // 両方で変更・内容が同じ → rev だけ更新
  const mine = { id: 't1', amount: 3, updated: '2026-01-03T00:00:00Z', _sync: { r: 5, u: U } };
  r = L.resolve({ local: mine, row: row({ amount: 3, updated: '2026-01-03T00:00:00Z' }, 8), dirty: true, uid: U });
  assert.strictEqual(r.action, 'adopt'); assert.strictEqual(r.rows, null);
  // 両方で変更・この端末の方が新しい → この端末を残して送り直す。相手の値は conf に付ける
  r = L.resolve({ local: mine, row: row({ amount: 4, updated: '2026-01-02T00:00:00Z' }, 8), dirty: true, uid: U, device: 'dA' });
  assert.strictEqual(r.action, 'keep'); assert.strictEqual(r.doc.amount, 3); assert.strictEqual(r.doc._sync.r, 8);
  assert.deepStrictEqual(r.flagged, ['money']); assert.strictEqual(r.doc.conf.g.money[0].v.amount, 4); assert.ok(!('_sync' in L.pushItem('tx', r.doc, U, 'd').data));
  // 両方で変更・相手の方が新しい → 相手の値を仮に使う。この端末の値は conf に付けて送り直す（消えない）
  r = L.resolve({ local: mine, row: row({ amount: 5, updated: '2026-01-04T00:00:00Z' }, 9), dirty: true, uid: U });
  assert.strictEqual(r.action, 'keep'); assert.strictEqual(r.doc.amount, 5); assert.strictEqual(r.doc.conf.g.money[0].v.amount, 3); assert.ok(r.doc.updated > '2026-01-04T00:00:00Z');
  // 削除 vs 編集: 削除の方が新しくても編集を残す（両方向）
  r = L.resolve({ local: mine, row: row({ amount: 3, del: '2026-01-09T00:00:00Z', updated: '2026-01-09T00:00:00Z' }, 9), dirty: true, uid: U });
  assert.strictEqual(r.action, 'keep'); assert.ok(!r.doc.del); assert.deepStrictEqual(r.flagged, ['del']);
  r = L.resolve({ local: Object.assign({}, mine, { del: '2026-01-09T00:00:00Z', updated: '2026-01-09T00:00:00Z' }), row: row({ amount: 7, updated: '2026-01-02T00:00:00Z' }, 9), dirty: true, uid: U });
  assert.strictEqual(r.doc.amount, 7); assert.ok(!r.doc.del); assert.deepStrictEqual(r.flagged.sort(), ['del', 'money']);
  // 両方で削除した → 削除のまま（ごみ箱にある間は知らせない。違う値は、戻したときに選べるように残す）
  r = L.resolve({ local: Object.assign({}, mine, { del: 'x1', updated: '2026-01-05T00:00:00Z' }), row: row({ del: 'x2', updated: '2026-01-06T00:00:00Z' }, 9), dirty: true, uid: U });
  assert.ok(r.doc.del); assert.strictEqual(r.doc.conf.g.del, undefined);
  // 同時刻なら端末IDで決める（両方の端末で同じ結論になる）
  const tie = { id: 't1', amount: 1, updated: '2026-01-07T00:00:00Z', _sync: { r: 5, u: U } };
  const a = L.resolve({ local: tie, row: row({ amount: 2, updated: '2026-01-07T00:00:00Z' }, 9, { device_id: 'dB' }), dirty: true, uid: U, device: 'dA' });
  const b = L.resolve({ local: Object.assign({}, tie, { amount: 2 }), row: row({ amount: 1, updated: '2026-01-07T00:00:00Z' }, 9, { device_id: 'dA' }), dirty: true, uid: U, device: 'dB' });
  assert.strictEqual(a.doc.amount, b.doc.amount);
  // サーバーの deleted だけが立っている行も削除として扱う
  assert.ok(L.rowDoc({ id: 'x', data: {}, deleted: true, client_updated: '2026-01-01T00:00:00Z' }).del);
});
t('同期: 送信内容・画像の保管場所の引き継ぎ・競合コピーは送らない・再試行の間隔', () => {
  const { SyncLogic: L } = require('../js/cloud.js');
  const it = L.pushItem('rc', { id: 'r1', name: 'a.jpg', updated: '2026-01-01T00:00:00Z', del: '2026-01-02T00:00:00Z', _sync: { r: 3, u: 'U' } }, 'U', 'dA');
  assert.deepStrictEqual([it.kind, it.id, it.deleted, it.base_rev, it.device_id, it.client_updated], ['rc', 'r1', true, 3, 'dA', '2026-01-01T00:00:00Z']);
  assert.ok(!('_sync' in it.data));
  assert.strictEqual(L.pushItem('tx', { id: 't' }, 'U', 'd').base_rev, null);
  // 相手の版を採用しても、この端末が知っている画像の保管場所は失わない
  const r = L.resolve({ local: { id: 'r1', name: 'x', updated: '1', cloud: { path: 'U/r1' }, _sync: { r: 1, u: 'U' } }, row: { kind: 'rc', id: 'r1', rev: 2, data: { id: 'r1', name: 'y', updated: '2' } }, dirty: false, uid: 'U' });
  assert.deepStrictEqual(r.doc.cloud, { path: 'U/r1' });
  // 内容が同じでも、画像の保管場所を相手が知らなければ送り直す
  const k = L.resolve({ local: { id: 'r1', name: 'x', updated: '1', cloud: { path: 'U/r1' }, _sync: { r: 1, u: 'U' } }, row: { kind: 'rc', id: 'r1', rev: 2, data: { id: 'r1', name: 'x', updated: '1' } }, dirty: true, uid: 'U' });
  assert.strictEqual(k.action, 'keep');
  assert.strictEqual(L.syncable('misc', { id: 'syncconflict_tx_t1_x', _t: 'conflict' }), false);
  assert.strictEqual(L.syncable('misc', { id: 'settings', _t: 'settings' }), true);
  assert.strictEqual(L.syncable('images', { id: 'r1' }), false);
  assert.ok(L.same({ a: 1, b: { c: 2 }, _sync: { r: 1 } }, { b: { c: 2 }, a: 1 }));
  assert.ok(!L.same({ a: 1 }, { a: 2 }));
  // 古い内容を元にした保存: 間にこの端末自身の送信しか無ければ同期情報を引き継ぐ。他の端末の変更を受け取っていたら引き継がない
  const sent = { id: 'r1', cloud: { path: 'U/r1' }, _sync: { r: 7, u: 'U', f: null } };
  assert.deepStrictEqual(L.carry(sent, { id: 'r1', ocr: 1 })._sync, { r: 7, u: 'U', f: null });
  assert.deepStrictEqual(L.carry(sent, { id: 'r1' }).cloud, { path: 'U/r1' });
  assert.deepStrictEqual(L.carry({ id: 'r1', _sync: { r: 9, u: 'U', f: 7 } }, { id: 'r1', _sync: { r: 7, u: 'U' } })._sync.r, 9);
  assert.strictEqual(L.carry({ id: 'r1', _sync: { r: 9, u: 'U' } }, { id: 'r1', _sync: { r: 7, u: 'U' } })._sync.r, 7, '他の端末の変更を受け取った後は引き継がない');
  assert.strictEqual(L.carry({ id: 'r1', _sync: { r: 9, u: 'U', f: 8 } }, { id: 'r1', _sync: { r: 7, u: 'U' } })._sync.r, 7);
  assert.strictEqual(L.backoff(0), 0); assert.ok(L.backoff(2) > L.backoff(1)); assert.strictEqual(L.backoff(30), 30 * 60 * 1000);
});
t('設定の合わせ方: 同期と復元で、カテゴリー・登録カード・学習内容を丸ごと失わない', () => {
  const { SyncLogic: L } = require('../js/cloud.js'), Backup = require('../js/backup.js');
  const full = { id: 'settings', _t: 'settings', updated: '2026-12-20', expCats: [{ name: '独自' }], cards: [{ id: 'c1', name: 'A' }], payeeLearned: { x: 1 }, lastBackup: { at: '2026-12-20' } };
  const thin = { id: 'settings', _t: 'settings', updated: '2026-12-22', lastBackup: { at: '2026-12-22' } };
  const m = L.mergeSettings(thin, full, true);
  assert.deepStrictEqual([m.doc.expCats, m.doc.cards, m.doc.payeeLearned, m.doc.lastBackup.at, m.lost], [full.expCats, full.cards, { x: 1 }, '2026-12-22', false]);
  const c = L.mergeSettings(Object.assign({}, full, { company: '新', updated: '2026-12-23' }), Object.assign({}, full, { company: '旧' }), false);
  assert.strictEqual(c.doc.company, '新'); assert.strictEqual(c.lost, true, '採用しなかった値は控えに残す');
  assert.strictEqual(L.mergeSettings(Object.assign({}, full, { company: '新', updated: '2026-12-23' }), Object.assign({}, full, { company: '旧' }), true).doc.company, '旧', '初めての端末はサーバーの設定を優先');
  const plan = (cur, d) => Backup.planRecords({ app: 'keihi', misc: [d] }, () => cur);
  // この端末の設定の方が新しい（中身はほとんど無い）→ 無い項目を補う
  let p = plan(Object.assign({ _sync: { r: 3, u: 'U' } }, thin), full); assert.strictEqual(p.update.length, 1);
  let d = p.update[0][1]; assert.deepStrictEqual([d.expCats, d.cards, d.lastBackup.at, d._sync], [full.expCats, full.cards, '2026-12-22', { r: 3, u: 'U' }]);
  // バックアップの方が新しい（中身はほとんど無い）→ この端末の項目を残す
  d = plan(full, thin).update[0][1]; assert.deepStrictEqual([d.expCats, d.cards, d.payeeLearned], [full.expCats, full.cards, { x: 1 }]);
  // この端末で変えた値は、古いバックアップで戻さない
  const newer = Object.assign({}, full, { expCats: [{ name: '変更後' }], updated: '2026-12-23' }); p = plan(newer, full);
  assert.deepStrictEqual([p.update.length, p.skip], [0, 1]);
});
t('同期: 秘密のキー（secret / service_role）は端末に入れさせない', () => {
  const { SyncLogic: L } = require('../js/cloud.js');
  const jwt = role => 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ iss: 'supabase', role })).toString('base64url') + '.sig';
  assert.strictEqual(L.secretKey('sb_secret_abc123'), true);
  assert.strictEqual(L.secretKey(jwt('service_role')), true);
  assert.strictEqual(L.secretKey(jwt('anon')), false);
  assert.strictEqual(L.secretKey('sb_publishable_abc123'), false);
  assert.strictEqual(L.secretKey('test-anon-key'), false);
  assert.strictEqual(L.secretKey('a.b.c'), false);
});
/* ---------- v2.8.0 カード明細の照合強化 ---------- */
t('カード: 下4桁だけを保存（番号全体・記号は捨てる）・カードの一覧と表示名', () => {
  assert.strictEqual(Fin.last4('**** **** **** 1234'), '1234');
  assert.strictEqual(Fin.last4('1234'), '1234');
  assert.strictEqual(Fin.last4(''), '');
  const S = { cards: [{ id: 'c1', name: '楽天', last4: '1234' }, { id: 'c2', name: '旧', del: 'x' }] };
  assert.deepStrictEqual(Fin.cards(S).map(c => c.id), ['c1']);
  assert.match(Fin.cardLabel(S.cards[0]), /楽天.*1234/);
  assert.ok(Fin.isCard({ method: 'Amex', card: 'c1' }), 'カードを選んだ支出はカード払い');
});
t('ChatGPT のカード明細 JSON: 日付・金額・外貨・手数料込みの請求額・返金・記載日・カード下4桁を読み、読めない行は除外', () => {
  const p = Fin.parseAiStatement({ batch: 'S1', kind: 'card_statement', card_last4: '9876', lines: [
    { date: '2026-11-05', post_date: '2026-11-08', payee: 'HOTEL PARIS', amount_jpy: '24,512', fee_jpy: 400, foreign_amount: 150, currency: 'eur', refund: false },
    { date: '2026/11/06', payee: 'CAFE', amount_jpy: 1200, refund: true },
    { date: '', payee: '合計', amount_jpy: 999 },
  ] });
  assert.ok(p.ok); assert.strictEqual(p.lines.length, 2); assert.deepStrictEqual(p.bad, [3]);
  const [a, b] = p.lines;
  assert.strictEqual(a.amount, 24912, '請求額は手数料込み'); assert.strictEqual(a.fee, 400);
  assert.strictEqual(a.foreign, 150); assert.strictEqual(a.cur, 'EUR'); assert.strictEqual(a.post, '2026-11-08'); assert.strictEqual(a.card4, '9876');
  assert.strictEqual(b.amount, -1200, '返金はマイナス'); assert.strictEqual(b.date, '2026-11-06');
  assert.strictEqual(Fin.parseAiStatement({ foo: 1 }).ok, false);
  const again = Fin.parseAiStatement({ lines: [{ date: '2026-11-05', payee: 'HOTEL PARIS', amount_jpy: 24512, fee_jpy: 400 }] });
  assert.strictEqual(again.lines[0].fp, a.fp, '同じ明細を2回取り込んでも同じ指紋（重複防止）');
});
t('別形式の同じ明細（CSV と ChatGPT）は取り込み済みとして重複させない', () => {
  const prior = [{ date: '2026-11-05', payee: 'HOTEL PARIS OPERA', amount: 24912, foreign: 150 }];
  const line = { idx: 0, date: '2026-11-05', payee: 'Hotel Paris Opéra', amount: 24912, foreign: 150, cur: 'EUR', fp: 'x' };
  assert.ok(Fin.sameUse(prior[0], line));
  assert.ok(!Fin.sameUse(prior[0], Object.assign({}, line, { amount: 24000 })));
  const r = Fin.matchStatement([line], [], {}, { prior });
  assert.strictEqual(r[0].status, 'done'); assert.ok(r[0].dupOf);
});
t('外貨の照合: 記載日のずれ（最大10日）・カード違いは対象外・覚えた表記ゆれ・レート未確定は店名と日付で候補', () => {
  const tx = { id: 'a', kind: 'exp', date: '2026-11-01', payee: 'ホテル パリ', amount: 150, cur: 'EUR', rate: 160, jpy: 24000, method: '楽天カード', card: 'c1' };
  const line = { idx: 0, date: '2026-11-09', post: '2026-11-09', payee: 'HTL PARIS 123', amount: 24912, foreign: 150, cur: 'EUR', fp: 'f' };
  const c1 = { id: 'c1', last4: '1234' }, c2 = { id: 'c2', last4: '5555' }, cardOf = t => (t.card === 'c1' ? c1 : null);
  assert.ok(Fin.scoreCandidate(line, tx, { card: c1, cardOf }), '8日のずれでも外貨の金額が同じなら候補');
  assert.strictEqual(Fin.scoreCandidate(line, tx, { card: c2, cardOf }), null, '別のカードの明細とは照合しない');
  assert.strictEqual(Fin.scoreCandidate(Object.assign({}, line, { card4: '9999' }), tx, { cardOf }), null, '下4桁が違えば対象外');
  assert.strictEqual(Fin.scoreCandidate(Object.assign({}, line, { date: '2026-11-15', post: null }), tx, {}), null, '10日を超えたら対象外');
  const r = Fin.matchStatement([Object.assign({}, line, { date: '2026-11-02' })], [tx], {}, { card: c1, cardOf });
  assert.strictEqual(r[0].status, 'matched', '利用日が近く外貨の金額が同じなら、店名の表記が違っても確実な一致');
  assert.notStrictEqual(Fin.matchStatement([line], [tx], {}, { card: c1, cardOf })[0].status, 'matched', '8日離れていれば確認を求める');
  const noRate = { id: 'b', kind: 'exp', date: '2026-11-02', payee: 'Le Petit Cafe', amount: 12, cur: 'EUR', rate: 0, jpy: 0, rateMissing: true, method: 'クレジットカード' };
  const l2 = { idx: 1, date: '2026-11-03', payee: 'LE PETIT CAFE', amount: 2010, fp: 'g' };
  const s2 = Fin.scoreCandidate(l2, noRate, {}); assert.ok(s2 && s2.how === 'rate' && s2.rate === 167.5, 'レート未確定でも逆算レート（目安と比べて現実的）で候補');
  assert.strictEqual(Fin.scoreCandidate(l2, noRate, { pool: { EUR: [] } }).how, 'rate');
  const noHint = Object.assign({}, noRate, { cur: 'XAU' }); assert.strictEqual(Fin.scoreCandidate(Object.assign({}, l2, {}), noHint, {}).how, 'payee', '参考レートが全く無い通貨は店名と日付で候補');
  assert.notStrictEqual(Fin.matchStatement([l2], [noRate], {}, {})[0].status, 'matched', '店名と日付だけでは自動確定しない');
  const al = Fin.scoreCandidate(Object.assign({}, l2, { payee: 'LPC PARIS 0042' }), noRate, { alias: { [Fin.normP('LPC PARIS 0042')]: Fin.normP('Le Petit Cafe') } });
  assert.ok(al && al.ps === 1, '本人が確定した表記ゆれは一致扱い');
});
t('反映: 確定請求額（手数料込み）と実質レート・暫定との差・申請済みは書き換えない・返金・明細だけの利用は新規', () => {
  const tx = { id: 'a', kind: 'exp', date: '2026-11-01', payee: 'HOTEL', amount: 150, cur: 'EUR', rate: 160, jpy: 24000, method: 'カード', fxSource: { src: 'ECB' } };
  const locked = Object.assign({}, tx, { id: 'L', settle: { status: 'filed' } });
  const lines = [{ idx: 0, date: '2026-11-01', payee: 'HOTEL', amount: 24912, fee: 400, foreign: 150, cur: 'EUR', fp: 'f0' },
    { idx: 1, date: '2026-11-01', payee: 'HOTEL', amount: 24912, foreign: 150, cur: 'EUR', fp: 'f1' },
    { idx: 2, date: '2026-11-03', payee: 'HOTEL', amount: -5000, fp: 'f2' },
    { idx: 3, date: '2026-11-04', payee: 'TAXI', amount: 3300, foreign: 20, cur: 'EUR', fp: 'f3' }];
  const results = lines.map(l => ({ line: l, cands: [], status: 'cands' }));
  const ref = { id: 'r', kind: 'exp', date: '2026-11-02', payee: 'HOTEL', amount: 10000, cur: 'JPY', jpy: 10000, method: 'カード' };
  const byId = { a: tx, L: locked, r: ref };
  const sel = new Map([[0, 'a'], [1, 'L'], [2, 'refund:r'], [3, 'new']]);
  const p = Fin.buildApply(results, sel, id => byId[id], { at: 'T', impId: 'm1', method: 'カード', card: { id: 'c1' }, newId: i => 'n' + i });
  const ua = p.updates.find(u => u.id === 'a').after;
  assert.strictEqual(ua.billed, 24912); assert.strictEqual(ua.amount, 150, '外貨の金額は変えない'); assert.strictEqual(ua.cur, 'EUR');
  assert.strictEqual(ua.rate, Math.round(24912 / 150 * 10000) / 10000, '実質レートを逆算');
  assert.strictEqual(ua.fee, 400); assert.strictEqual(ua.card, 'c1');
  assert.ok(ua.fxSource.prev && ua.fxSource.prev.jpy === 24000, '暫定額を記録');
  assert.strictEqual(ua.cardMatched.fp, 'f0'); assert.ok(ua.cardMatched.before, '解除用に元の値');
  assert.strictEqual(Fin.jpyStatus(ua), 'confirmed'); assert.strictEqual(Fin.jpyStatus(tx), 'provisional'); assert.strictEqual(Fin.jpyStatus({ cur: 'EUR', jpy: 0 }), 'missing');
  const ul = p.updates.find(u => u.id === 'L');
  assert.ok(!(ul.after.billed > 0), '申請済みは確定額を書かない'); assert.strictEqual(ul.after.cardMatched.pendingBilled, 24912); assert.strictEqual(ul.review, 'locked');
  const ur = p.updates.find(u => u.id === 'r').after;
  assert.strictEqual(ur.refundJpy, 5000); assert.strictEqual(Calc.eff(ur), 5000, '返金を差し引いた実際の支払額'); assert.strictEqual(ur.amount, 10000, '元の金額は変えない');
  assert.strictEqual(p.creates.length, 1); assert.strictEqual(p.creates[0].billed, 3300); assert.strictEqual(p.creates[0].cur, 'EUR'); assert.strictEqual(p.creates[0].src, 'card-import');
  assert.deepStrictEqual(p.fps.sort(), ['f0', 'f1', 'f2', 'f3']);
  const back = Fin.revert(ua, p.updates.find(u => u.id === 'a').before);
  assert.strictEqual(back.billed, undefined); assert.strictEqual(back.jpy, 24000); assert.strictEqual(back.cardMatched, undefined); assert.strictEqual(back.fee, undefined);
  const lockedRefund = Fin.buildApply([{ line: lines[2], cands: [], status: 'refund' }], new Map([[2, 'refund:L']]), id => byId[id], { at: 'T', impId: 'm2', newId: i => 'x' + i });
  assert.ok(lockedRefund.updates[0].after.cardRefundPending && !lockedRefund.updates[0].after.refundJpy, '申請済みへの返金は要確認');
});
t('返金の候補と、領収書とカード明細の二重計上防止（カード明細から登録した支出に領収書を紐付け）', () => {
  const orig = { id: 'o', kind: 'exp', date: '2026-11-01', payee: 'SHOP', amount: 50, cur: 'EUR', billed: 8000, jpy: 8000, method: 'カード' };
  const c = Fin.refundCands({ date: '2026-11-10', payee: 'SHOP', amount: -8000 }, [orig]);
  assert.strictEqual(c[0].id, 'o'); assert.ok(c[0].full, '全額の取消');
  assert.strictEqual(Fin.refundCands({ date: '2026-11-10', payee: 'SHOP', amount: -9000 }, [orig]).length, 0, '支払額を超える返金は候補にしない');
  const st = { id: 's', kind: 'exp', date: '2026-11-04', payee: 'TAXI PARIS', amount: 20, cur: 'EUR', billed: 3300, jpy: 3300, rate: 165, src: 'card-import', receiptIds: [], cat: '', memo: 'カード明細から登録', tax: 'review', burden: 'self' };
  const o = { id: 'new', kind: 'exp', date: '2026-11-04', payee: 'Taxi G7', amount: 20, cur: 'EUR', jpy: 3200, cat: '交通費', tripId: 'tr1', receiptIds: ['rc1'], tax: 'target', taxRatio: 100, burden: 'self', memo: '' };
  const tw = Fin.findCardTwin(o, [st]); assert.strictEqual(tw && tw.id, 's');
  assert.strictEqual(Fin.findCardTwin(Object.assign({}, o, { amount: 21 }), [st]), null, '外貨の金額が違えば別の支出');
  assert.strictEqual(Fin.findCardTwin(o, [Object.assign({}, st, { receiptIds: ['x'] })]), null, '領収書付きの支出には紐付けない');
  const m = Fin.mergeTwin(st, o);
  assert.strictEqual(m.id, 's'); assert.strictEqual(m.billed, 3300, '金額はカード明細の確定額'); assert.strictEqual(m.payee, 'TAXI PARIS', '入力済みの項目は残す');
  assert.strictEqual(m.cat, '交通費'); assert.strictEqual(m.tripId, 'tr1'); assert.strictEqual(m.tax, 'target'); assert.deepStrictEqual(m.receiptIds, ['rc1']);
});
t('同じ明細に元の利用と返金がある: 暫定の円換算でも外貨の金額で全額の返金と分かり、確定請求額と返金の両方を1つの更新で反映（v2.10.0）', () => {
  const t1 = { id: 'p1', kind: 'exp', date: '2026-11-02', payee: 'Paris Shop 1', amount: 11, cur: 'EUR', jpy: 1760, rate: 160, method: 'クレジットカード', burden: 'self' };
  const t2 = { id: 'p2', kind: 'exp', date: '2026-11-03', payee: 'Paris Shop 11', amount: 21, cur: 'EUR', jpy: 3360, rate: 160, method: 'クレジットカード', burden: 'self' };
  const rl = { date: '2026-11-08', payee: 'PARIS SHOP 1 REFUND', amount: -1795, foreign: 11, cur: 'EUR' };
  const c = Fin.refundCands(rl, [t1, t2]);
  assert.strictEqual(c[0].id, 'p1', '外貨の金額が同じ支出が最有力'); assert.ok(c[0].full);
  assert.ok(!c[1] || c[0].score - c[1].score >= 20, '次の候補との差がはっきりしている');
  const results = [{ line: { idx: 0, date: '2026-11-02', payee: 'PARIS SHOP 1', amount: 1795, foreign: 11, cur: 'EUR', fp: 'f0' }, cands: [] },
    { line: Object.assign({ idx: 1, fp: 'f1' }, rl), cands: c, status: 'refund' }];
  const sel = new Map([[1, 'refund:p1'], [0, 'p1']]); // 画面での選択順に関係なく、返金は最後に処理する
  const p = Fin.buildApply(results, sel, id => ({ p1: t1, p2: t2 })[id], { at: 'T', impId: 'm1', newId: i => 'n' + i });
  assert.strictEqual(p.updates.length, 1, '同じ支出への更新は1つにまとめる');
  const a = p.updates[0].after;
  assert.strictEqual(a.billed, 1795); assert.strictEqual(a.refundJpy, 1795); assert.strictEqual(Calc.eff(a), 0, '全額返金で実際の支払額は0');
  assert.strictEqual(p.updates[0].before.billed, undefined, '取り消しで戻す値は照合前のもの');
  assert.deepStrictEqual(p.fps.sort(), ['f0', 'f1']);
});
t('精算書: 「円換算の状態」列とサマリーの暫定件数', () => {
  const tpl = Object.assign({}, Fin.BUILTIN_TEMPLATES[0], { columns: [{ key: 'payee', label: '支払先' }, { key: 'jpyStatus', label: '円換算の状態' }] });
  const txs = [{ id: '1', date: '2026-11-01', payee: 'A', cur: 'EUR', amount: 10, jpy: 1600, rate: 160, method: 'クレジットカード', kind: 'exp' }, { id: '2', date: '2026-11-02', payee: 'B', cur: 'EUR', amount: 10, billed: 1650, jpy: 1650 }, { id: '3', date: '2026-11-03', payee: 'C', cur: 'JPY', amount: 500, jpy: 500 }];
  const r = Fin.buildSettlement({ tpl, txs, ctx: {} });
  assert.deepStrictEqual(r.sheets[tpl.sheetName].map(x => x['円換算の状態']), ['暫定（為替レート）', '確定（カード請求額）', '円']);
  assert.ok(r.sheets['サマリー'].some(x => /暫定/.test(x['項目']) && x['内容'] === 1));
  // 現金で利用日のレートを取得済みなら確定（カード明細で変わらない）。直近のレート（暫定）や取得できなかったものは暫定・未確定
  assert.strictEqual(Fin.jpyStatus({ kind: 'exp', cur: 'EUR', amount: 10, jpy: 1600, rate: 160, method: '現金', fxSource: { src: 'frankfurter.app (ECB)' } }), 'rate');
  assert.strictEqual(Fin.jpyStatus({ kind: 'exp', cur: 'EUR', amount: 10, jpy: 1600, rate: 160, method: '現金', fxSource: { provisional: true } }), 'provisional');
  assert.strictEqual(Fin.jpyStatus({ kind: 'exp', cur: 'EUR', amount: 10, jpy: 0, rate: 0, method: '現金' }), 'missing');
  const s = Calc.tripSummary({ id: 'T' }, txs.map(t => Object.assign({ kind: 'exp', tripId: 'T', burden: 'self' }, t)).concat([{ kind: 'exp', tripId: 'T', cur: 'USD', amount: 5, jpy: 0, rateMissing: true, burden: 'self' }]));
  assert.strictEqual(s.confirmed, 1650); assert.strictEqual(s.provisional, 1600); assert.strictEqual(s.nProvisional, 1); assert.strictEqual(s.nMissing, 1);
});
t('為替レートで照合: 逆算レートを参考レート（手数料込み）と比べ、現実的でない候補は隠し、最有力を全体の組み合わせで決める', () => {
  const R = (id, amount, o) => Object.assign({ id, kind: 'exp', date: '2026-11-20', payee: 'Tim Ho Wan', cur: 'HKD', amount, rate: 0, jpy: 0, rateMissing: true, method: 'クレジットカード' }, o);
  const ref = { id: 'ref', kind: 'exp', date: '2026-11-19', payee: 'MTR', cur: 'HKD', amount: 100, rate: 19.8, jpy: 1980, fxSource: { src: 'frankfurter.app (ECB)' }, method: '現金' };
  const txs = [R('a', 55.5), R('b', 42), R('c', 12.5), ref];
  const line = { idx: 0, date: '2026-11-20', payee: 'TIM HO WAN HONG KONG', amount: 1182, fp: 'x0' };
  const pool = Fin.ratePool(txs, [line]);
  assert.strictEqual(Fin.refRate(pool, 'HKD', '2026-11-20').rate, 19.8);
  const sa = Fin.scoreCandidate(line, txs[0], { pool }), sb = Fin.scoreCandidate(line, txs[1], { pool }), sc = Fin.scoreCandidate(line, txs[2], { pool });
  assert.strictEqual(sa.rate, 21.3); assert.strictEqual(sb.rate, 28.14); assert.strictEqual(sc.rate, 94.56);
  assert.ok(!sa.off && sb.off && sc.off, '28円・94円は現実的でない');
  const r = Fin.matchStatement([line], txs, {}, {});
  assert.strictEqual(r[0].status, 'matched', '同じ店・同じ日でレートが現実的な候補が1つだけなら確実');
  assert.strictEqual(r[0].pick, 'a'); assert.deepStrictEqual(r[0].hidden.map(c => c.id).sort(), ['b', 'c']);
  // 店名が違えば、レートだけでは確定しない
  const r2 = Fin.matchStatement([Object.assign({}, line, { payee: 'OCTOPUS CARD' })], txs, {}, {});
  assert.strictEqual(r2[0].status, 'cands'); assert.strictEqual(r2[0].best, 'a');
  // 2つの明細と2枚の領収書: 全体の組み合わせで正しく割り当てる（1枚を2つの明細に使わない）
  const two = Fin.matchStatement([line, Object.assign({}, line, { idx: 1, amount: 900, fp: 'x1' })], txs, {}, {});
  assert.deepStrictEqual(two.map(x => x.pick), ['a', 'b']);
  // 1枚の領収書を2つの明細が同じくらい狙う → どちらも確実とはせず本人に確認
  const clash = Fin.matchStatement([line, Object.assign({}, line, { idx: 1, amount: 1185, fp: 'x2' })], txs, {}, {});
  assert.deepStrictEqual(clash.map(x => x.status), ['cands', 'cands']);
  assert.strictEqual([clash[0].best, clash[1].best].filter(x => x === 'a').length, 1, '最有力の表示も1つの明細だけ');
  // 海外事務手数料が別の列なら除いて比べる・明細に外貨の金額があればそれが参考レートになる
  const fee = Fin.scoreCandidate(Object.assign({}, line, { amount: 1212, fee: 30 }), txs[0], { pool });
  assert.strictEqual(fee.rate, 21.30);
  const p2 = Fin.ratePool([], [{ date: '2026-11-20', amount: 2040, foreign: 100, cur: 'HKD' }]);
  assert.strictEqual(Math.round(Fin.refRate(p2, 'HKD', '2026-11-21').rate * 100) / 100, 20);
  // 外貨の金額が一致しても、通貨が違えば対象外
  assert.strictEqual(Fin.scoreCandidate(Object.assign({}, line, { foreign: 55.5, cur: 'USD' }), txs[0], { pool }), null);
  // 参考レートが目安表だけでも、大きく外れる候補は隠す
  assert.ok(Fin.scoreCandidate(line, txs[1], {}).off);
});
t('会社の領収書を外部の AI へ送らない: 判定（会社・個人・未確認）。未判定は送らない側に倒す', () => {
  const G = require('../js/sendguard.js'), T = (id, burden, rcs, o) => Object.assign({ id, kind: 'exp', burden, receiptIds: rcs }, o);
  const txs = [T('t1', 'company', ['a']), T('t2', 'adv_company', ['b']), T('t3', 'self', ['c']), T('t4', 'company', ['d'], { del: 'x' }), T('t5', 'adv_company', [], { bill: { rcIds: ['e'] } })];
  const com = G.companyRcs(txs), k = rc => G.judge(rc, com, id => txs.find(t => t.id === id));
  assert.deepStrictEqual([...com].sort(), ['a', 'b', 'e']);
  assert.strictEqual(k({ id: 'a', send: 'personal' }), 'company');            // 個人の印があっても、会社の取引に付いていれば送らない
  assert.strictEqual(k({ id: 'x', txId: 't2', send: 'personal' }), 'company'); // 取引の側の一覧に無くても、領収書の側の結び付きで分かる
  assert.strictEqual(k({ id: 'c' }), 'unknown');                               // 自己負担は初期値なので、個人の印の代わりにしない
  assert.strictEqual(k({ id: 'n' }), 'unknown'); assert.strictEqual(k(null), 'unknown'); assert.strictEqual(k({ id: 'n', send: 'おかしな値' }), 'unknown');
  assert.strictEqual(k({ id: 'd', send: 'personal' }), 'ok'); assert.strictEqual(k({ id: 'n', send: 'company' }), 'company');
});
t('一括操作（v2.9.0）: カテゴリー・負担区分・支払い方法・遠征の一括変更、元に戻す、為替レートの対象、領収書、集計', () => {
  global.Fin = Fin; global.Calc = Calc;
  const B = require('../js/bulk.js');
  const T = o => Object.assign({ kind: 'exp', cur: 'JPY', amount: 1000, jpy: 1000, rate: 1, receiptIds: [], burden: 'self', method: '現金', cat: '食費' }, o);
  const txs = [
    T({ id: 'a' }), T({ id: 'b', cat: '交通費' }), T({ id: 'i', kind: 'inc', cat: '賞金', jpy: 5000 }),
    T({ id: 'L', burden: 'adv_company', settle: { status: 'filed' } }),
    T({ id: 'f', cur: 'EUR', amount: 10, jpy: 0, rate: 0, rateMissing: true, method: 'クレジットカード', card: 'cd1', receiptIds: ['r1', 'r2'] }),
  ];
  // カテゴリー: 支出と収入を別々に。「変更しない」なら触れない。同じ値は変更に数えない
  let p = B.plan('cat', txs, { exp: '交通費', inc: B.KEEP });
  assert.deepStrictEqual(p.updates.map(u => u.id), ['a', 'L', 'f']);
  assert.deepStrictEqual(p.updates[0].before, { cat: '食費' });
  assert.deepStrictEqual(p.skipped.map(x => x.id), ['i']);
  // 負担区分: 申請済み・精算済みと収入は変えない。立替にすると未申請になる。立替でなくすと精算状況を外す
  p = B.plan('burden', txs, 'adv_company');
  assert.deepStrictEqual(p.updates.map(u => u.id), ['a', 'b', 'f']);
  assert.deepStrictEqual(p.updates[0].after.settle, { status: 'unfiled' });
  assert.deepStrictEqual(p.skipped.map(x => x.reason).sort(), ['収入', '申請済み・精算済み'].sort());
  const back = B.plan('burden', [p.updates[0].after], 'self').updates[0];
  assert.strictEqual(back.after.settle, null);
  // 精算先は「その他の立替」だけの項目。ほかの負担区分に変えると外し、元に戻すと戻る
  const o = T({ id: 'o', burden: 'adv_other', claimTo: '架空協会', settle: { status: 'unfiled' } }), c = B.plan('burden', [o], 'adv_company').updates[0];
  assert.ok(!('claimTo' in c.after)); assert.strictEqual(B.undo(c.after, c.before).claimTo, '架空協会');
  // 元に戻す: 変えた項目だけを戻す
  const after = Object.assign({}, p.updates[0].after, { memo: '後で書いたメモ' });
  const u = B.undo(after, p.updates[0].before);
  assert.strictEqual(u.burden, 'self'); assert.strictEqual(u.settle, undefined); assert.ok(!('settle' in u)); assert.strictEqual(u.memo, '後で書いたメモ');
  // 支払い方法: カード以外にするとカードの指定を外す。カード払いだけにカードを付ける
  p = B.plan('method', txs, { method: '現金', card: B.KEEP }, { cards: [] });
  const f = p.updates.find(x => x.id === 'f');
  assert.strictEqual(f.after.method, '現金'); assert.ok(!('card' in f.after)); assert.strictEqual(f.before.card, 'cd1');
  p = B.plan('method', txs, { method: '楽天カード', card: 'cd2' }, { cards: [{ id: 'cd2', name: '楽天カード' }] });
  assert.strictEqual(p.updates.find(x => x.id === 'a').after.card, 'cd2');
  assert.ok(!p.updates.some(x => x.id === 'i'));
  // 遠征・プロジェクト: 「なし」で外せる
  p = B.plan('assign', [T({ id: 'x', tripId: 'T1' })], { tripId: '', projId: 'P1' });
  assert.strictEqual(p.updates[0].after.tripId, null); assert.strictEqual(p.updates[0].after.projId, 'P1');
  // 為替レートの一括取得の対象: カード請求額で確定済み・申請済み・手入力・取得済みは除く
  const fx = B.fxTargets([
    T({ id: 'm', cur: 'EUR', amount: 10, rate: 0, rateMissing: true }),
    T({ id: 'p', cur: 'EUR', amount: 10, rate: 160, fxSource: { provisional: true } }),
    T({ id: 'bl', cur: 'EUR', amount: 10, rate: 160, billed: 1700 }),
    T({ id: 'man', cur: 'EUR', amount: 10, rate: 150, fxSource: { src: '手入力' } }),
    T({ id: 'ok', cur: 'EUR', amount: 10, rate: 160, fxSource: { src: 'frankfurter.app (ECB)' } }),
    T({ id: 'lk', cur: 'EUR', amount: 10, rate: 0, jpy: 0, rateMissing: true, burden: 'adv_company', settle: { status: 'settled' } }),
    T({ id: 'jp' }),
  ]);
  assert.deepStrictEqual(fx.targets.map(x => x.id), ['m', 'p', 'lk'], '申請済みでも円換算未確定なら取得する');
  assert.deepStrictEqual(fx.skipped.map(x => x.id), ['bl', 'man', 'ok']);
  // 取得したレート: 利用日のレートは反映。端末の直近のレート（暫定）はレート未確定のものだけに
  const m = T({ id: 'm', cur: 'EUR', amount: 10, rate: 0, jpy: 0, rateMissing: true });
  const w = B.withRate(m, { rate: 161.5, asOf: '2026-11-05' }, 'now');
  assert.strictEqual(w.jpy, 1615); assert.ok(!w.rateMissing); assert.ok(!w.fxSource.provisional);
  assert.ok(B.withRate(m, { rate: 160, provisional: true }, 'now').fxSource.provisional);
  assert.strictEqual(B.withRate(T({ cur: 'EUR', amount: 10, rate: 150, fxSource: { provisional: true } }), { rate: 160, provisional: true }, 'now'), null);
  assert.strictEqual(B.withRate(m, null), null);
  // 領収書: 付いている領収書を重ねずに集める（ごみ箱の領収書は除く）
  const rcs = { r1: { id: 'r1' }, r2: { id: 'r2', del: 'x' } };
  assert.deepStrictEqual(B.receiptsOf(txs, id => rcs[id]), { ids: ['r1'], none: ['a', 'b', 'i', 'L'] });
  // 集計: 円換算未確定は合計に含めず件数を別に（0円の支出と混同しない）
  assert.deepStrictEqual(B.summary(txs), { n: 5, exp: 3000, inc: 5000, miss: 1 });
});
t('金額の正確性（v2.10.0）: 円換算未確定を0円として集計しない・会社負担と自己負担の二重計上なし・精算後の返金・按分', () => {
  const X = o => Object.assign({ kind: 'exp', cur: 'JPY', amount: 0, jpy: 0, rate: 1, burden: 'self', date: '2026-11-10', tax: 'target', taxRatio: 100, receiptIds: [] }, o);
  const a = X({ id: 'a', amount: 10000, jpy: 10000 });
  const c = X({ id: 'c', cur: 'USD', amount: 50, rate: 0, rateMissing: true });
  const e = X({ id: 'e', cur: 'TWD', amount: 900, rate: 0, rateMissing: true, burden: 'adv_company', settle: { status: 'unfiled' } });
  const f = X({ id: 'f', amount: 8000, jpy: 8000, burden: 'company', selfJpy: 3000 });
  const hh = X({ id: 'h', amount: 20000, jpy: 20000, burden: 'adv_company', settle: { status: 'settled', amount: 20000 }, refundJpy: 5000 });
  const i = { id: 'i', kind: 'inc', cur: 'USD', amount: 300, rate: 0, jpy: 0, rateMissing: true, date: '2026-11-11', payStatus: 'unpaid', tax: 'target' };
  const txs = [a, c, e, f, hh, i];
  assert.ok(Calc.isMissing(c) && Calc.isMissing(i) && !Calc.isMissing(a) && !Calc.isMissing(X({ amount: 0, jpy: 0 })), '円の0円は未確定ではない');
  const s = Calc.summary(txs, {}, [], '2026');
  assert.strictEqual(s.nMissing, 2); assert.strictEqual(s.nMissingInc, 1);
  // 自己負担を指定した会社負担: 会社分は残り（二重計上しない）
  assert.strictEqual(Calc.companyOf(f), 5000); assert.strictEqual(Calc.selfOf(f) + Calc.companyOf(f), Calc.eff(f));
  assert.strictEqual(s.self + s.company, s.paid, '自己負担＋会社負担＝支払総額');
  // 精算後の返金: 受け取りすぎた額を残す
  assert.strictEqual(Calc.overpaid(hh), 5000);
  const o = Calc.outstanding(txs);
  assert.strictEqual(o.unsettledN, 1, '円換算未確定の立替も未精算の件数に入る'); assert.strictEqual(o.unsettledMiss, 1); assert.strictEqual(o.unsettled, 0);
  assert.strictEqual(o.unpaidN, 1); assert.strictEqual(o.unpaidMiss, 1); assert.strictEqual(o.overpay, 5000);
  const td = Calc.todoCounts(txs, '2026-12-08');
  assert.strictEqual(td.ratemissing, 3); assert.strictEqual(td.unfiledMiss, 1); assert.strictEqual(td.unpaidMiss, 1);
  // 確定申告: 申告対象のうち未確定の件数
  assert.deepStrictEqual(Calc.taxReport(txs, {}, 2026).missing.map(x => x.id), ['c', 'e', 'i']);
  // 按分: 未確定には 0 円を記録しない
  assert.deepStrictEqual(Calc.prorate([e, a], 9000), [null, 9000]);
  assert.deepStrictEqual(Calc.prorate([a, f], 9000), [5000, 4000]);
  // 遠征: 現金で利用日のレートを取得済みなら確定、カード払いは暫定
  const cash = X({ tripId: 'T', cur: 'EUR', amount: 10, rate: 160, jpy: 1600, method: '現金', fxSource: { src: 'frankfurter.app (ECB)' } });
  const card = X({ tripId: 'T', cur: 'EUR', amount: 10, rate: 160, jpy: 1600, method: 'クレジットカード' });
  const tr = Calc.tripSummary({ id: 'T' }, [cash, card, Object.assign({}, c, { tripId: 'T' })]);
  assert.deepStrictEqual([tr.confirmed, tr.provisional, tr.nProvisional, tr.nMissing], [1600, 1600, 1, 1]);
});
t('按分：合計が一致し、0円未満・申請額超えにならない。全額が自己負担の支出には割り当てない', () => {
  const X = (jpy, o) => Object.assign({ kind: 'exp', cur: 'JPY', rate: 1, amount: jpy, jpy, burden: 'adv_company', settle: { status: 'filed', net: true } }, o);
  assert.deepStrictEqual(Calc.prorate([X(100), X(100), X(100), X(50, { selfJpy: 50 })], 100), [33, 34, 33, 0]);
  const v = Calc.prorate(Array.from({ length: 10 }, () => X(1)), 5); assert.strictEqual(v.reduce((a, b) => a + b, 0), 5); assert.ok(v.every(x => x >= 0 && x <= 1));
});
t('負担と精算の合計の一致（乱数 4,000通り）：総費用＝自己負担＋会社負担＋その他、申請額＝受け取り＋未精算、全画面の集計が同じ', () => {
  let seed = 20270102; const R = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let k = 0; k < 4000; k++) {
    const txs = Array.from({ length: 1 + R(8) }, (_, i) => {
      const jpy = 1 + R(R(3) ? 20000 : 5), burden = ['self', 'company', 'adv_company', 'adv_other', 'other'][R(5)], adv = /^adv/.test(burden);
      return { id: 'x' + i, kind: 'exp', date: '2027-01-10', cur: 'JPY', rate: 1, amount: jpy, jpy, burden, projId: 'P', tripId: 'T', selfJpy: R(3) ? null : R(jpy + 1), settle: adv ? { status: 'unfiled' } : null };
    });
    const sum = (l, f) => l.reduce((n, t) => n + f(t), 0), check = st => {
      const p = Calc.projectSummary({ id: 'P', budget: 1000 }, txs), r = Calc.tripSummary({ id: 'T' }, txs), o = Calc.outstanding(txs);
      assert.strictEqual(p.total, p.expense + p.company + p.other, st); assert.strictEqual(p.total, r.total); assert.strictEqual(p.expense, r.self); assert.strictEqual(p.company, r.company);
      assert.strictEqual(p.unsettled, r.unsettled); assert.strictEqual(p.unsettled, o.unsettled); assert.strictEqual(p.budgetLeft, 1000 - p.total);
      for (const t of txs) { const s = Calc.selfOf(t); assert.ok(s >= 0 && s <= Calc.eff(t), st + JSON.stringify(t)); assert.ok(Calc.companyOf(t) >= 0 && Calc.companyOf(t) + s <= Calc.eff(t), st + JSON.stringify(t)); }
    };
    check('未申請');
    // 申請 → 一部の受け取り → 精算済み（画面の applyBatch と同じ形）
    const adv = txs.filter(Calc.isAdv), claim = sum(adv, Calc.claimOf), own = sum(adv, t => +t.selfJpy || 0);
    const set = (st, got, amount) => { const net = adv.map(Calc.isNetClaim), g = got ? Calc.prorate(adv, got) : [], a = amount == null ? [] : Calc.prorate(adv, amount); adv.forEach((t, i) => { t.settle = Object.assign({ status: st, amount: amount == null ? null : a[i] }, g[i] > 0 ? { got: g[i] } : {}, net[i] ? { net: true } : {}); }); };
    set('filed'); check('申請済み'); assert.strictEqual(sum(adv, Calc.claimOf), claim);
    const got = R(claim + 1); set('checking', got); check('一部'); assert.strictEqual(sum(adv, Calc.settledAmt), got); assert.strictEqual(sum(adv, Calc.unsettledOf), claim - got);
    const fin = R(2) ? claim : got; set('settled', 0, fin); check('精算済み'); assert.strictEqual(sum(adv, Calc.settledAmt), fin); assert.strictEqual(sum(adv, Calc.unsettledOf) + sum(adv, Calc.overpaid), 0);
    assert.strictEqual(sum(adv, Calc.selfOf), own + claim - fin, '自己負担＝決めた額＋受け取れなかった差額');
  }
});
t('ChatGPT の回答の判別（v2.10.2）: カード利用明細を領収書と誤認しない。kind を優先し、無ければバッチ番号の接頭辞（K＝領収書・S＝明細）で判定', () => {
  const st = { batch: 'S261208-RQ9K', kind: 'card_statement', card_last4: '1234', lines: [{ date: '2026-12-01', payee: 'A', amount_jpy: 100 }] };
  const txt = '読み取りました\n```json\n' + JSON.stringify(st) + '\n```';
  assert.deepStrictEqual([AiPrompt.classifyAnswer(txt).type, AiPrompt.classifyAnswer(txt).batch], ['statement', 'S261208-RQ9K']);
  assert.strictEqual(AiPrompt.extractJson(txt), null, '明細を領収書の回答として読まない');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ batch: 'S261208-AB12', lines: [] })).type, 'statement');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ lines: [{ date: '2026-12-01', amount_jpy: 1 }] })).type, 'statement');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ batch: 'K261208-AB12', receipts: [] })).type, 'receipt');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ batch: 'K261208-AB12', kind: 'receipts', receipts: [{ label: 'R1' }] })).batch, 'K261208-AB12');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify([{ label: 'R1', total: 100 }])).type, 'receipt');
  assert.strictEqual(AiPrompt.classifyAnswer('回答なし').type, 'unknown');
  // kind はバッチ番号より優先
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ batch: 'K261208-AB12', kind: 'card_statement', lines: [] })).type, 'statement');
  assert.ok(AiPrompt.extractJson(JSON.stringify({ batch: 'K261208-AB12', receipts: [{ label: 'R1' }] })).receipts);
});
t('年またぎ（v2.17.0）: 年の書かれていない明細を1月に読むと、12月の利用は前年になる。変更履歴は経費計上日の年で出る・時刻は端末の時刻', () => {
  const R = Date, at = iso => { global.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(iso); } static now() { return R.parse(iso); } }; };
  const txt = '12/28  カフェ  1,320\n1/3  売店  580';
  try {
    at('2027-01-05T03:00:00Z'); assert.deepStrictEqual(Fin.parseTextStatement(txt).map(x => x.date), ['2026-12-28', '2027-01-03']);
    at('2026-12-30T03:00:00Z'); assert.deepStrictEqual(Fin.parseTextStatement('12/28  カフェ  1,320').map(x => x.date), ['2026-12-28']);
    // 明細に請求の年月があるときは、いつ読んでも同じ
    at('2027-06-01T03:00:00Z'); assert.deepStrictEqual(Fin.parseTextStatement('2027年1月お支払い分\n' + txt).map(x => x.date), ['2026-12-28', '2027-01-03']);
  } finally { global.Date = R; }
  const x = { id: 'b1', date: '2026-12-30', bookDate: '2027-01-05', hist: [{ at: '2026-12-31T23:00:00.000Z', c: { tax: ['review', 'target'] } }] };
  assert.strictEqual(Fin.historyRows([x], 2027).length, 1); assert.strictEqual(Fin.historyRows([x], 2026).length, 0);
  const d = new Date('2026-12-31T23:00:00.000Z');
  assert.strictEqual(core.localTime('2026-12-31T23:00:00.000Z'), String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'));
});
t('明細テキストの読み取り（v2.11.0）: コピーした明細・PDF の文字から利用の行（日付・店名・金額・外貨・返金）。合計などの行は除く。下4桁', () => {
  const txt = ['テストカード ご利用明細 2026年12月お支払い分', 'カード番号 ****-****-****-1234', '利用日\t利用店名\t利用者\t支払方法\t利用金額',
    '2026/11/03\tセブン－イレブン 新宿店\t本人\t1回払い\t1,320\t0\t1,320', '2026/11/05  7-ELEVEN HONG KONG  本人  1回払い  2,450', '  現地利用額 120.50 HKD  換算レート 19.53',
    '2026/11/08  AMAZON.CO.JP  本人  1回払い  -3,980', '11/10\tスターバックス\t580円', 'ご請求金額合計  1,000,000', '2026/12/27 お支払日'].join('\n');
  const l = Fin.parseTextStatement(txt);
  assert.deepStrictEqual(l.map(x => [x.date, x.payee, x.amount_jpy, x.foreign_amount, x.currency, x.refund]), [
    ['2026-11-03', 'セブン-イレブン 新宿店', 1320, null, null, false], ['2026-11-05', '7-ELEVEN HONG KONG', 2450, 120.5, 'HKD', false],
    ['2026-11-08', 'AMAZON.CO.JP', 3980, null, null, true], ['2026-11-10', 'スターバックス', 580, null, null, false]]);
  assert.strictEqual(Fin.textLast4(txt), '1234');
  assert.strictEqual(Fin.textLast4('カード番号の下4桁: 9876'), '9876');
  assert.strictEqual(Fin.textLast4('お問い合わせ 0120-123-456'), '');
  const p = Fin.parseAiStatement({ lines: l }); assert.ok(p.ok); assert.strictEqual(p.lines[2].amount, -3980);
  // PDF の文字（位置付き）を行にまとめる
  assert.deepStrictEqual(Fin.pdfTextLines([{ str: '1,320', x: 450, y: 700, w: 30, h: 10 }, { str: '2026/12/01', x: 50, y: 700.5, w: 60, h: 10 }, { str: 'カフェ', x: 130, y: 700, w: 30, h: 10 }, { str: '見出し', x: 50, y: 760, w: 30, h: 14 }]),
    ['見出し', '2026/12/01  カフェ  1,320']);
  // 指示文: 明細のテキストを含める・PDF を添付する場合
  const AiPrompt = require('../js/ai-prompt.js');
  const pr = AiPrompt.statementPrompt({ batchId: 'S261208-TEST', pages: 0, text: '2026/12/01 カフェ 1,320' });
  assert.ok(/明細のテキスト/.test(pr) && pr.includes('2026/12/01 カフェ 1,320') && !/画像 1 枚/.test(pr));
  assert.ok(/PDF 1 件/.test(AiPrompt.statementPrompt({ batchId: 'S1', pdf: 1 })));
  assert.ok(/画像 2 枚/.test(AiPrompt.statementPrompt({ batchId: 'S1', pages: 2 })));
  // Claude API で明細を読むとき（2026-12-16）：ページの重なりだけを除く・テキストは行の区切りで分ける
  { const L = (d, p, a, r) => ({ date: d, payee: p, amount_jpy: a, refund: !!r });
    const m = AiPrompt.mergeStatementPages([[L('2026-11-01', 'A', 100), L('2026-11-02', 'B', 200)], [L('2026-11-02', ' b ', 200), L('2026-11-03', 'C', 300)], [L('2026-11-04', 'D', 400)]]);
    assert.deepStrictEqual(m.lines.map(x => x.payee), ['A', 'B', 'C', 'D']); assert.strictEqual(m.overlap, 1);
    const m2 = AiPrompt.mergeStatementPages([[L('2026-11-02', 'B', 200)], [L('2026-11-02', 'B', 200, true)]]); // 返金は別の行
    assert.strictEqual(m2.lines.length, 2);
    const m3 = AiPrompt.mergeStatementPages([[L('2026-11-01', 'A', 100), L('2026-11-01', 'A', 100)], [L('2026-11-01', 'A', 100), L('2026-11-01', 'A', 100)]]);
    assert.strictEqual(m3.lines.length, 2, '同じ行が続く場合も、重なりは最長の一致の分だけ');
    const t = AiPrompt.splitStatementText(Array.from({ length: 2000 }, (_, i) => '2026/11/' + (i % 28 + 1) + ' SHOP ' + i + ' 1,000').join('\n'));
    assert.ok(t.length >= 2 && t.every(x => x.length <= 30000)); assert.strictEqual(t.join('\n').split('\n').length, 2000);
    assert.deepStrictEqual(AiPrompt.splitStatementText(''), []);
    const ap = AiPrompt.statementApiPrompt({ card: '楽天"カード', text: '11/05 SHOP 1,000' });
    assert.ok(/楽天 カード/.test(ap) && /SHOP 1,000/.test(ap) && !/```json/.test(ap)); }
});
t('照合の全体最適（v2.12.0）: 同じ店・同じ日の複数の利用を、明細全体と支出全体の組み合わせで割り当てる。1つの支出を複数の行に紐付けない', () => {
  // 1行ずつ高い順に取ると 80+50=130、全体では 78+79=157（正解）
  assert.deepStrictEqual(Fin.assignMax([[{ id: 'a', score: 80 }, { id: 'b', score: 78 }], [{ id: 'a', score: 79 }, { id: 'b', score: 50 }]]), ['b', 'a']);
  assert.deepStrictEqual(Fin.assignMax([[{ id: 'a', score: 80 }], [{ id: 'a', score: 70 }], []]), ['a', null, null]);
  const T = (id, date, payee, amount, cur, jpy) => ({ id, kind: 'exp', date, payee, amount, cur: cur || 'JPY', jpy: jpy == null ? (cur && cur !== 'JPY' ? 0 : amount) : jpy, rate: cur && cur !== 'JPY' ? 0 : 1, rateMissing: cur && cur !== 'JPY' && !jpy ? true : undefined, method: 'クレジットカード', receiptIds: [] });
  const txs = [T('s1', '2026-11-03', 'スターバックス 新宿', 580), T('s2', '2026-11-03', 'スターバックス 新宿', 580), T('s3', '2026-11-03', 'スターバックス 新宿', 720),
    T('e1', '2026-11-05', 'CAFE DE FLORE', 12, 'EUR'), T('e2', '2026-11-05', 'CAFE DE FLORE', 20, 'EUR')];
  const L = (idx, date, payee, amount) => ({ idx, fp: 'fp' + idx, date, payee, amount });
  const lines = [L(0, '2026-11-03', 'STARBUCKS COFFEE SHINJUKU', 720), L(1, '2026-11-03', 'スターバックス新宿', 580), L(2, '2026-11-03', 'スターバックス新宿', 580),
    L(3, '2026-11-06', 'CAFE DE FLORE PARIS', 3350), L(4, '2026-11-06', 'CAFE DE FLORE PARIS', 2010)];
  const r = Fin.matchStatement(lines, txs, {}, { rateHints: { EUR: 165 } });
  const pick = r.map(x => x.pick || x.best);
  assert.strictEqual(pick[0], 's3');
  assert.deepStrictEqual(pick.slice(1, 3).sort(), ['s1', 's2'], '同じ金額の2回の利用が同じ支出に割り当てられた: ' + pick);
  assert.deepStrictEqual(pick.slice(3), ['e2', 'e1'], '外貨の同じ店・同じ日の利用の割り当て: ' + pick);
  assert.strictEqual(new Set(pick).size, pick.length, '1つの支出を複数の行に割り当てた');
  // 外貨: 現実的なレートになる組み合わせが1つだけなら確実な一致。もう一方（レートが不自然）は隠した候補
  assert.deepStrictEqual(r.slice(3).map(x => [x.status, x.hidden.map(c => c.id)]), [['matched', ['e1']], ['matched', ['e2']]]);
  // 円の金額・店名・日付が同じ2行と2つの支出: どちらに割り当てても同じなので確実な一致（別々の支出に）
  assert.deepStrictEqual(r.slice(1, 3).map(x => x.status), ['matched', 'matched']);
  // 曖昧（同じ金額の支出が別の店で2つ）なものは自動確定しない
  const amb = Fin.matchStatement([L(0, '2026-11-20', 'コンビニ', 1000)], [T('c1', '2026-11-20', 'コンビニA', 1000), T('c2', '2026-11-21', 'コンビニB', 1000)], {});
  assert.strictEqual(amb[0].status, 'cands');
});
t('1件のカード決済に複数の支出（v2.13.0）: 組み合わせの候補（外貨の合計・円の合計）、1件ずつの弱い候補より優先、請求額・手数料を金額の割合で分ける', () => {
  const E = o => Object.assign({ kind: 'exp', method: 'クレジットカード', receiptIds: [], cur: 'JPY', rate: 1 }, o);
  const txs = [E({ id: 'm1', date: '2026-11-03', payee: 'Restaurant Lumière', cur: 'EUR', amount: 30, rate: 0, jpy: 0, rateMissing: true }), E({ id: 'm2', date: '2026-11-03', payee: 'Restaurant Lumière', cur: 'EUR', amount: 20, rate: 0, jpy: 0, rateMissing: true }),
    E({ id: 'k1', date: '2026-11-04', payee: 'ラーメン一番', amount: 1200, jpy: 1200 }), E({ id: 'k2', date: '2026-11-04', payee: 'ラーメン一番', amount: 800, jpy: 800 }), E({ id: 'x', date: '2026-11-03', payee: 'Other', cur: 'EUR', amount: 50, rate: 0, jpy: 0, rateMissing: true, cardMatched: { at: 'x' } })];
  const L = [{ idx: 0, fp: 'a', date: '2026-11-03', payee: 'RESTAURANT LUMIERE PARIS', amount: 8650, fee: 250, foreign: 50, cur: 'EUR' }, { idx: 1, fp: 'b', date: '2026-11-04', payee: 'ﾗｰﾒﾝ一番', amount: 2000 }, { idx: 2, fp: 'c', date: '2026-11-09', payee: 'AMAZON', amount: 5000 }];
  const r = Fin.matchStatement(L, txs, {}, { rateHints: { EUR: 165 } });
  assert.strictEqual(r[0].best, 'multi:m1,m2'); assert.strictEqual(r[0].status, 'cands', '組み合わせを自動で確定した');
  assert.strictEqual(r[1].best, 'multi:k1,k2');
  assert.ok(!(r[2].multi || []).length && r[2].best == null, '関係のない行に組み合わせを出した');
  assert.deepStrictEqual(Fin.multiIds('multi:a,b'), ['a', 'b']); assert.strictEqual(Fin.multiIds('a'), null);
  const p = Fin.buildApply(r, new Map([[0, r[0].best], [1, r[1].best], [2, 'skip']]), id => txs.find(t => t.id === id), { at: 'now', impId: 'm', newId: i => 'n' + i });
  const u = Object.fromEntries(p.updates.map(x => [x.id, x.after]));
  assert.strictEqual(u.m1.billed + u.m2.billed, 8650, '請求額の合計が明細と違う');
  assert.deepStrictEqual([u.m1.billed, u.m2.billed, u.m1.fee, u.m2.fee], [5190, 3460, 150, 100]);
  assert.deepStrictEqual(u.m1.cardMatched.group, ['m1', 'm2']); assert.strictEqual(u.m1.cardMatched.fp, 'a');
  assert.deepStrictEqual([u.k1.cardMatched.share, u.k2.cardMatched.share, u.k1.cardMatched.diff, u.k2.cardMatched.diff], [1200, 800, 0, 0]);
  assert.strictEqual(p.creates.length, 0); assert.deepStrictEqual(p.fps.sort(), ['a', 'b', 'c']);
  // 同じ支出を2つの決済に使わない
  const p2 = Fin.buildApply(r, new Map([[0, 'multi:m1,m2'], [1, 'multi:m1,k1']]), id => txs.find(t => t.id === id), { at: 'now', impId: 'm', newId: i => 'n' + i });
  assert.deepStrictEqual(p2.updates.map(x => x.id).sort(), ['m1', 'm2']);
});
t('照合の確信度（v2.14.0）: 金額・レートが近いだけで店名・日付が離れた支出や、現金・振込の支出を「有力」にしない。電子決済は除外しない', () => {
  const E = o => Object.assign({ kind: 'exp', method: 'クレジットカード', receiptIds: [], cur: 'HKD', rate: 0, jpy: 0, rateMissing: true }, o);
  const dis = E({ id: 'dis', date: '2026-12-05', payee: 'Hong Kong Disneyland', amount: 100 });
  const L1 = [{ idx: 0, fp: 'a', date: '2026-12-01', payee: 'CIRCLE K', amount: 2000, foreign: 100, cur: 'HKD' }];
  const r1 = Fin.matchStatement(L1, [dis], {}, { rateHints: { HKD: 20 } });
  assert.strictEqual(r1[0].best == null, true, '店名・日付が離れた支出を有力にした');
  const c = (r1[0].cands || []).find(x => x.id === 'dis'); assert.ok(!c || c.weak, '弱い候補の印がない');
  const cash = E({ id: 'cs', date: '2026-12-01', payee: 'Circle K', amount: 100, method: '現金' });
  const r2 = Fin.matchStatement(L1, [cash], {}, { rateHints: { HKD: 20 } });
  assert.strictEqual(r2[0].best == null, true, '現金の支出を有力にした'); assert.ok(r2[0].cands[0].nonCard);
  const ep = E({ id: 'ep', date: '2026-12-01', payee: 'Circle K', amount: 100, method: '電子決済' });
  const r3 = Fin.matchStatement(L1, [ep], {}, { rateHints: { HKD: 20 } });
  assert.strictEqual(r3[0].best, 'ep', '電子決済の支出を除外した');
});
t('自動更新（v2.14.1）: 旧版の画面（v2.14.0 以前）の判定・HTTP キャッシュを使わない更新確認・version.json はキャッシュしない', () => {
  const fs = require('fs'), path = require('path');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
  const src = sw.slice(sw.indexOf('function isOldPageCache'), sw.indexOf('\n}\n', sw.indexOf('function isOldPageCache')) + 2);
  const isOld = new Function(src + '; return isOldPageCache;')();
  assert.strictEqual(isOld('keihi-app-2.13.0-4cb4046e27ed'), true);
  assert.strictEqual(isOld('keihi-app-2.14.0-c213b6238767'), true);
  assert.strictEqual(isOld('keihi-app-1.9.9-x'), true);
  assert.strictEqual(isOld('keihi-app-2.14.1-x'), false);
  assert.strictEqual(isOld('keihi-app-2.15.0-x'), false);
  assert.strictEqual(isOld('keihi-app-3.0.0-x'), false);
  assert.strictEqual(isOld('keihi-vendor-v1'), false);
  assert.ok(/endsWith\('\/version\.json'\)\) return;/.test(sw), 'version.json をキャッシュしてしまう');
  assert.ok(!/unregister|indexedDB|localStorage/.test(sw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'Service Worker がデータや登録に触れている');
  const up = fs.readFileSync(path.join(__dirname, '..', 'js', 'updater.js'), 'utf8');
  assert.ok(/updateViaCache: 'none'/.test(up));
  assert.ok(!/unregister\(|indexedDB\.|localStorage\.clear|caches\.delete/.test(up), '更新の処理がデータ・キャッシュを消している');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.ok(html.includes('<script src="./js/updater.js"></script>') && !html.includes('serviceWorker.register'), 'index.html の登録が二重');
});
t('まとめ取り込み（2026-12-17）: 回答の判別（M…）・種類・複数の決済・不正な値の除外', () => {
  const SC = require('../js/shotcore.js');
  const E = (o) => Object.assign({ date: '2026-11-05', date_certain: true, time: null, payee: null, payee_alt: [], amount: null, currency: null, amount_jpy: null, fee_jpy: null, card_last4: null, payment_method: 'unknown', service: null, order_no: null, refund: false, category: null, description: null }, o);
  const ans = { batch: 'M261217-ABCD', kind: 'shots', images: [
    { label: 'R1', doc_type: 'payment_history', service: '支付宝 Alipay', card_last4: null, entries: [E({ time: '12:35', payee: '星巴克', payee_alt: ['Starbucks', '星巴克'], amount: '38.00', currency: 'cny', card_last4: '尾号1234' }), E({ time: '18:02', payee: '海底捞', amount: 256.5, currency: 'CNY' }), E({ date: null, amount: 10 }), E({ amount: null })] },
    { label: 'R9', doc_type: 'other', service: null, card_last4: null, entries: [] },
    { label: 'R2', doc_type: 'weird', service: null, card_last4: null, entries: [E({ amount: 5 })] }] };
  const text = 'どうぞ\n```json\n' + JSON.stringify(ans) + '\n```';
  assert.strictEqual(AiPrompt.classifyAnswer(text).type, 'shots');
  assert.strictEqual(AiPrompt.classifyAnswer(JSON.stringify({ batch: 'M261217-ABCD', images: [] })).type, 'shots', 'kind が無くても M… で判別');
  assert.strictEqual(AiPrompt.extractJson(text), null, 'まとめ取り込みの回答を領収書として読まない');
  const p = AiPrompt.parseShots(text, { labels: ['R1', 'R2'], today: '2026-12-17' });
  assert.ok(p.ok); assert.strictEqual(p.images.length, 2, '依頼に無い番号（R9）は除く');
  const im = p.images[0];
  assert.strictEqual(im.docType, 'payment_history'); assert.strictEqual(im.service, 'alipay');
  assert.strictEqual(im.entries.length, 2, '1枚の複数の決済を取り出し、日付・金額の無い行は除く');
  assert.deepStrictEqual([im.entries[0].amount, im.entries[0].cur, im.entries[0].card4, im.entries[0].time], [38, 'CNY', '1234', '12:35']);
  assert.deepStrictEqual(im.entries[0].alts, ['Starbucks'], '同じ表記の別名は除く');
  assert.strictEqual(p.images[1].docType, 'other', '知らない種類は other');
  const sp = AiPrompt.shotsPrompt({ batchId: 'M261217-ABCD', labels: ['R1'], categories: ['食費'] });
  assert.ok(/M261217-ABCD/.test(sp) && /payment_history/.test(sp) && /payee_alt/.test(sp) && /食費/.test(sp));
  assert.ok(/撮影日や今日の日付で補わない/.test(AiPrompt.shotRules({})) && /推測しない/.test(AiPrompt.shotRules({})));
  assert.deepStrictEqual(SC.DOC_LABEL.payment_history, '決済履歴');
});
t('まとめ取り込み: 同じ決済をまとめる（複数のスクショ・決済履歴と紙の領収書）・同じ画像の同じ内容は別の決済・カード明細の重なりを除く', () => {
  const SC = require('../js/shotcore.js');
  const e = o => Object.assign({ date: '2026-11-05', dateConfident: true, time: null, payee: null, alts: [], amount: 0, cur: 'CNY', jpy: null, fee: null, card4: null, method: null, service: null, orderNo: null, refund: false, cat: null, desc: null }, o);
  const img = (docType, entries, card4) => ({ docType, service: null, card4: card4 || null, entries });
  const shots = [
    { rcId: 'a', image: img('payment_history', [e({ time: '12:35', payee: '星巴克', alts: ['Starbucks'], amount: 38, service: 'alipay', method: 'emoney', card4: '1234' }), e({ time: '18:02', payee: '海底捞', amount: 256.5 }), e({ time: '19:10', payee: '全家', amount: 12 }), e({ time: '19:40', payee: '全家', amount: 12 })]) },
    { rcId: 'b', image: img('payment_history', [e({ time: '18:02', payee: '海底捞火锅', amount: 256.5 }), e({ time: '19:10', payee: '全家', amount: 12 })]) }, // a と重なったスクショ
    { rcId: 'c', image: img('paper_receipt', [e({ time: '12:31', payee: 'STARBUCKS COFFEE 上海', amount: 38, cat: '食費' })]) },
    { rcId: 'd', image: img('paper_receipt', [e({ payee: 'TAXI 上海', amount: 50 })]) },
    { rcId: 'f', image: img('payment_history', [e({ payee: '滴滴出行', amount: 50 })]) }, // d と金額・日付だけ一致（別名なし・時刻なし）
    { rcId: 's1', image: img('card_statement', [e({ payee: 'ALIPAY*STARBUCKS', amount: 38, jpy: 812 }), e({ date: '2026-11-06', payee: 'HOTEL', amount: 500, jpy: 10650 }), e({ date: '2026-11-06', payee: 'HOTEL', amount: 500, jpy: 10650 })], '1234') },
    { rcId: 's2', image: img('card_statement', [e({ date: '2026-11-06', payee: 'HOTEL', amount: 500, jpy: 10650 }), e({ date: '2026-11-07', payee: 'MUSEUM', amount: 60, jpy: 1290 })], '1234') },
    { rcId: 'x', image: img('other', []) },
  ];
  const b = SC.build(shots, { txs: [], cardBy4: l => (l === '1234' ? { id: 'card1' } : null), tripFor: () => 'trip1' });
  const by = p => b.cands.filter(c => (c.payee || '').includes(p));
  const sb = by('STARBUCKS');
  assert.strictEqual(sb.length, 1, '決済履歴と紙の領収書（中国語と英語の店名）を1件に');
  assert.deepStrictEqual(sb[0].rcIds.sort(), ['a', 'c']); assert.ok(sb[0].alts.includes('星巴克'));
  assert.strictEqual(sb[0].method, 'card'); assert.strictEqual(sb[0].cardId, 'card1'); assert.strictEqual(sb[0].tripId, 'trip1'); assert.strictEqual(sb[0].cat, '食費');
  assert.strictEqual(sb[0].conf, 'high');
  assert.strictEqual(by('海底捞').length, 1, '重なったスクショの同じ決済は1件');
  assert.strictEqual(b.cands.filter(c => c.payee === '全家').length, 2, '同じ画像の同じ店・同じ金額の2回の決済は別々');
  const fm = b.cands.filter(c => c.payee === '全家').find(c => c.rcIds.length === 2); assert.ok(fm, '別の画像の同じ時刻の決済はまとめる');
  const taxi = by('TAXI')[0], didi = by('滴滴')[0];
  assert.ok(taxi && didi && taxi !== didi, '決め手が無いものはまとめない');
  assert.strictEqual(taxi.conf, 'low'); assert.ok(taxi.reasons.some(r => /同じ決済の可能性/.test(r)), '要確認にする');
  // カード明細: 重なって写った行は除き、同じ画像の中の同じ行（2泊分など）は残す
  const g = b.stmt.groups; assert.strictEqual(g.length, 1); assert.strictEqual(g[0].card4, '1234');
  assert.strictEqual(g[0].lines.length, 4, JSON.stringify(g[0].lines)); assert.strictEqual(g[0].lines.filter(l => l.payee === 'HOTEL').length, 2); assert.strictEqual(b.stmt.dup, 1);
  const P = Fin.parseAiStatement({ card_last4: g[0].card4, lines: g[0].lines }); assert.ok(P.ok && P.lines.length === 4 && P.lines[0].foreign === 38 && P.lines[0].cur === 'CNY');
  assert.strictEqual(b.counts.byType.other, 1);
  // 候補 → 支出
  const tx = SC.txOf(sb[0], { burden: 'adv_company', method: '楽天カード', importId: 'M1' });
  assert.deepStrictEqual([tx.amount, tx.cur, tx.card, tx.burden, tx.src, tx.time], [38, 'CNY', 'card1', 'adv_company', 'shots', '12:35']);
  assert.ok(tx.receiptIds.length === 2 && tx.payeeAlt.includes('星巴克'));
});
t('まとめ取り込み: 登録済みの支出と同じ決済を見つける（二重登録の防止）・別表記の店名でカード明細と照合できる', () => {
  const SC = require('../js/shotcore.js');
  const c = { date: '2026-11-05', dateConfident: true, time: '12:35', payee: '星巴克', alts: ['Starbucks'], amount: 38, cur: 'CNY' };
  const tx = (o) => Object.assign({ kind: 'exp', date: '2026-11-05', cur: 'CNY', amount: 38, rate: 21, jpy: 798, payee: 'Starbucks Coffee' }, o);
  assert.strictEqual(SC.findExisting(c, [tx({ id: 't1' })])[0].id, 't1');
  assert.strictEqual(SC.findExisting(c, [tx({ id: 't2', amount: 39 })]).length, 0, '金額が違う');
  assert.strictEqual(SC.findExisting(c, [tx({ id: 't3', payee: 'KFC' })]).length, 0, '店名も時刻も違う');
  assert.strictEqual(SC.findExisting(c, [tx({ id: 't4', payee: 'KFC', time: '12:40' })])[0].id, 't4', '時刻が一致');
  assert.strictEqual(SC.findExisting(c, [tx({ id: 't5', del: '2026-11-06' })]).length, 0, 'ごみ箱は対象外');
  const b = SC.build([{ rcId: 'r', image: { docType: 'paper_receipt', entries: [Object.assign({ fee: null, jpy: null, refund: false }, c)] } }], { txs: [tx({ id: 't1' }), tx({ id: 't9', payee: 'STARBUCKS 2' })] });
  assert.ok(b.cands[0].existingAmb && b.cands[0].conf === 'low', '登録済みの候補が複数なら要確認');
  // 別表記・決済サービスの接頭辞
  assert.strictEqual(Fin.payeeSim('ALIPAY*STARBUCKS SHANGHAI', 'Starbucks'), 1);
  assert.ok(Fin.payeeSim('WECHAT PAY*HAIDILAO', '海底捞') < 0.5);
  assert.strictEqual(Fin.payeeSimT('WECHAT PAY*HAIDILAO', { payee: '海底捞', payeeAlt: ['Haidilao Hot Pot'] }), 1);
  const line = { idx: 0, date: '2026-11-05', payee: 'ALIPAY*HAIDILAO', amount: 5480, foreign: 256.5, cur: 'CNY', fp: 'x' };
  const t1 = { id: 'h1', kind: 'exp', date: '2026-11-05', payee: '海底捞', payeeAlt: ['Haidilao'], cur: 'CNY', amount: 256.5, rate: 0, jpy: 0, method: 'クレジットカード' };
  const r = Fin.matchStatement([line], [t1], {}, { rateHints: { CNY: 21 } });
  assert.strictEqual(r[0].status, 'matched', JSON.stringify(r[0]));
  const ap = Fin.buildApply(r, new Map([[0, 'h1']]), id => (id === 'h1' ? t1 : null), { at: 'now', impId: 'm1', newId: () => 'n' });
  assert.strictEqual(ap.updates[0].after.billed, 5480); assert.strictEqual(ap.updates[0].after.rate, 21.3645, 'カード明細の円の請求額から実質の為替レートを逆算');
});
t('まとめ取り込み: 手数料・割引・返金（元の支出に反映）・読み取り結果の修正（元の値を残す）・候補のキーが並び順で変わらない', () => {
  const SC = require('../js/shotcore.js');
  const E = (o) => Object.assign({ date: '2026-11-05', date_certain: true, time: null, payee: null, payee_alt: [], amount: null, currency: null, amount_jpy: null, fee_jpy: null, fee: null, discount: null, card_last4: null, payment_method: 'unknown', service: null, order_no: null, refund: false, category: null, description: null }, o);
  const p = AiPrompt.parseShots({ images: [{ label: 'R1', doc_type: 'e_receipt', entries: [E({ payee: '滴滴出行', amount: 45.6, currency: 'CNY', fee: 1.2, discount: -5 }), E({ payee: 'X', amount: 3, currency: 'CNY', fee: 0, discount: 'abc' })] }] }, { labels: ['R1'] });
  const en = p.images[0].entries;
  assert.deepStrictEqual([en[0].feeLocal, en[0].disc, en[1].feeLocal, en[1].disc], [1.2, 5, null, null], '手数料・割引（正の数）。不正な値は null');
  assert.ok(AiPrompt.SHOTS_SCHEMA.properties.images.items.properties.entries.items.required.includes('discount'), 'API の出力形式にも割引');
  assert.ok(/割引・クーポン・ポイント利用の後の金額/.test(AiPrompt.shotRules({})));
  const b0 = SC.build([{ rcId: 'r', image: p.images[0] }], { txs: [] });
  const dd = b0.cands.find(c => c.payee === '滴滴出行');
  assert.deepStrictEqual([dd.amount, dd.fee, dd.disc], [45.6, 1.2, 5]);
  assert.ok(/割引 5 CNY/.test(SC.txOf(dd).memo) && /手数料 1.2 CNY を含む/.test(SC.txOf(dd).memo), '割引・手数料をメモに残す');
  assert.strictEqual(dd.key, 'r#0', '候補のキーは決済の記録（画像と行）から決まる');
  // 返金: 元の支出の候補・円の返金額（外貨は元の円を割合で按分。カードの確定請求額を優先）
  const tx = o => Object.assign({ kind: 'exp', date: '2026-11-03', cur: 'CNY', amount: 200, rate: 21, jpy: 4200, payee: '海底捞', payeeAlt: ['Haidilao'] }, o);
  const rc = { date: '2026-11-05', dateConfident: true, payee: 'Haidilao', alts: [], amount: 50, cur: 'CNY', refund: true };
  const txs = [tx({ id: 'o1', billed: 4300 }), tx({ id: 'o2', payee: 'KFC', payeeAlt: [] }), tx({ id: 'o3', date: '2026-11-07' }), tx({ id: 'o4', cur: 'JPY', amount: 50, jpy: 50 })];
  const rt = SC.refundTargets(rc, txs);
  assert.deepStrictEqual(rt.map(x => x.id), ['o1', 'o3'], '店名・通貨・日付（3日前まで）で候補');
  assert.strictEqual(SC.refundJpy(rc, txs[0]), 1075, '確定請求額 4300円 × 50/200');
  assert.strictEqual(SC.refundTargets(Object.assign({}, rc, { amount: 250 }), txs).length, 0, '支払額を超える返金は候補にしない');
  assert.strictEqual(SC.refundTargets(rc, [tx({ id: 'o5', billed: 4300, refundJpy: 4000 })]).length, 0, '返金済みの残りを超える返金は候補にしない');
  const br = SC.build([{ rcId: 'q', image: { docType: 'payment_history', entries: [Object.assign({ time: null, jpy: null, fee: null, card4: null, service: null, orderNo: null }, rc)] } }], { txs: [txs[0]] });
  const c = br.cands[0];
  assert.ok(c.refund && c.refundTo === 'o1' && c.conf === 'low' && !c.existing, '返金は新しい支出にせず、元の支出を候補にして要確認');
  assert.ok(c.reasons.includes('返金（元の支出に反映）'));
  // 読み取り結果の修正
  const res = { r: JSON.parse(JSON.stringify(p.images[0])) };
  const touched = SC.applyFix(res, ['r#0'], { date: '2026-11-06', payee: 'DiDi', amount: 46, cur: 'CNY' }, 'T1');
  const e0 = res.r.entries[0];
  assert.deepStrictEqual(touched, ['r']);
  assert.deepStrictEqual([e0.date, e0.payee, e0.amount, e0.dateConfident, e0.edited], ['2026-11-06', 'DiDi', 46, true, 'T1']);
  assert.deepStrictEqual([e0.orig.date, e0.orig.payee, e0.orig.amount], ['2026-11-05', '滴滴出行', 45.6], '元の読み取り結果を残す');
  SC.applyFix(res, ['r#0'], { amount: 47 }, 'T2');
  assert.strictEqual(e0.orig.amount, 45.6, '2回目の修正でも最初の値を残す');
  assert.ok(SC.build([{ rcId: 'r', image: res.r }], { txs: [] }).cands.find(x => x.payee === 'DiDi').edited);
});
t('まとめ取り込み（重点ケース）: 領収書・WeChat Pay・カード明細の同じ決済は1件・手数料は1回だけ・利用日と計上日の違い・返金（全額・一部・複数回）・受け取ったお金・判断できないものは要確認', () => {
  const SC = require('../js/shotcore.js');
  const E = (o) => Object.assign({ date: '2026-11-05', date_certain: true, time: null, payee: null, payee_alt: [], amount: null, currency: 'CNY', amount_jpy: null, fee_jpy: null, fee: null, discount: null, post_date: null, incoming: false, card_last4: null, payment_method: 'unknown', service: null, order_no: null, refund: false, category: null, description: null }, o);
  const P = AiPrompt.parseShots({ images: [
    { label: 'R1', doc_type: 'paper_receipt', entries: [E({ time: '18:00', payee: 'Haidilao Hot Pot', payee_alt: ['海底捞'], amount: 256.5 })] },
    { label: 'R2', doc_type: 'payment_history', service: 'wechat', entries: [E({ time: '18:02', payee: '海底捞火锅', amount: 256.5, service: 'wechat', payment_method: 'card', card_last4: '1234' }), E({ time: '20:00', payee: '张三', amount: 128, incoming: true, service: 'wechat' })] },
    { label: 'R3', doc_type: 'payment_history', service: 'alipay', entries: [E({ time: '12:00', payee: '星巴克', amount: 38, service: 'alipay' }), E({ date_certain: false, time: '13:00', payee: '奶茶', amount: 15, service: 'alipay' }), E({ time: '14:00', payee: '某店', amount: 9, currency: null })] },
    { label: 'R4', doc_type: 'card_statement', card_last4: '1234', entries: [E({ date: '2026-11-05', post_date: '2026-11-07', payee: 'WECHAT PAY*HAIDILAO', amount: 256.5, amount_jpy: 5480, fee_jpy: 82 })] },
  ] }, { labels: ['R1', 'R2', 'R3', 'R4'] });
  assert.ok(P.ok && P.images[1].entries[1].incoming && P.images[3].entries[0].postDate === '2026-11-07');
  assert.ok(AiPrompt.SHOTS_SCHEMA.properties.images.items.properties.entries.items.required.includes('incoming'));
  assert.ok(/海外事務手数料が別の列・別の行なら含めない/.test(AiPrompt.shotRules({})), '円の請求額に手数料を二重に入れない指示');
  const shots = P.images.map((im, i) => ({ rcId: 'i' + i, image: im }));
  const b = SC.build(shots, { txs: [], cardBy4: l => (l === '1234' ? { id: 'card1' } : null) });
  const hd = b.cands.filter(c => /海底捞|Haidilao/.test(c.payee + c.alts.join()));
  assert.strictEqual(hd.length, 1, '領収書と WeChat Pay の決済履歴は1件'); assert.deepStrictEqual(hd[0].rcIds.sort(), ['i0', 'i1']);
  assert.strictEqual(hd[0].cardId, 'card1');
  assert.strictEqual(b.incoming.length, 1, '受け取ったお金は経費の候補にしない'); assert.ok(!b.cands.some(c => c.payee === '张三'));
  const low = b.cands.filter(c => c.conf === 'low').map(c => c.payee).sort();
  assert.deepStrictEqual(low, ['奶茶', '某店'], '利用日が不確か・通貨が不明なものだけ要確認');
  // 支出として登録 → カード明細と照合（利用日 11/05・計上日 11/07、手数料の行は別）
  const tx = Object.assign(SC.txOf(hd[0], {}), { id: 'h1', rate: 21, jpy: Math.round(256.5 * 21) });
  const st = Fin.parseAiStatement({ card_last4: b.stmt.groups[0].card4, lines: b.stmt.groups[0].lines });
  assert.ok(st.ok); const L = st.lines[0];
  assert.deepStrictEqual([L.date, L.post, L.amount, L.fee, L.foreign, L.cur], ['2026-11-05', '2026-11-07', 5562, 82, 256.5, 'CNY']);
  const r = Fin.matchStatement([L], [tx], { cardOf: () => ({ id: 'card1', last4: '1234' }), card: { id: 'card1', last4: '1234' } }, {});
  assert.strictEqual(r[0].status, 'matched', JSON.stringify(r[0]));
  const ap = Fin.buildApply(r, new Map([[0, 'h1']]), id => (id === 'h1' ? tx : null), { at: 'now', impId: 'm1', newId: () => 'n' });
  const t2 = ap.updates[0].after;
  assert.deepStrictEqual([t2.billed, t2.fee, t2.amount, t2.cur, Calc.eff(t2)], [5562, 82, 256.5, 'CNY', 5562], '手数料込みの請求額を1回だけ（二重計上しない）、外貨の金額はそのまま');
  // 利用日を計上日として読んだ場合（3日ずれ）も照合できる
  const L2 = Object.assign({}, L, { date: '2026-11-08', post: undefined });
  assert.strictEqual(Fin.matchStatement([L2], [tx], {}, {})[0].status, 'matched', '利用日と計上日の違い（3日）');
  // 返金: 一部 → 一部（複数回）→ 残りを超える返金は候補にしない。全額の返金（円）
  const rf = (amt, d) => ({ date: d, dateConfident: true, payee: '海底捞', alts: [], amount: amt, cur: 'CNY', refund: true });
  let t3 = Object.assign({}, t2);
  const j1 = SC.refundJpy(rf(56.5, '2026-11-06'), t3); assert.strictEqual(j1, Math.round(5562 * 56.5 / 256.5));
  t3 = Object.assign({}, t3, { refunds: [{ jpy: j1 }], refundJpy: j1 });
  assert.strictEqual(SC.refundTargets(rf(100, '2026-11-08'), [t3])[0].id, 'h1', '2回目の一部返金');
  const j2 = SC.refundJpy(rf(100, '2026-11-08'), t3); t3 = Object.assign({}, t3, { refunds: [{ jpy: j1 }, { jpy: j2 }], refundJpy: j1 + j2 });
  assert.strictEqual(SC.refundTargets(rf(100, '2026-11-09'), [t3]).length, 1, '3回目（残り 100 CNY 分）');
  const j3 = SC.refundJpy(rf(100, '2026-11-09'), t3); t3 = Object.assign({}, t3, { refunds: [{ jpy: j1 }, { jpy: j2 }, { jpy: j3 }], refundJpy: j1 + j2 + j3 });
  assert.ok(Calc.eff(t3) <= 1, '全額を返金済み: ' + Calc.eff(t3));
  assert.strictEqual(SC.refundTargets(rf(10, '2026-11-10'), [t3]).length, 0, '返金済みの支出にさらに返金しない');
  const yen = { kind: 'exp', id: 'y1', date: '2026-11-05', cur: 'JPY', amount: 3000, jpy: 3000, rate: 1, payee: 'ユニクロ' };
  const full = { date: '2026-11-07', dateConfident: true, payee: 'ユニクロ', alts: [], amount: 3000, cur: 'JPY', refund: true };
  assert.deepStrictEqual([SC.refundTargets(full, [yen])[0].full, SC.refundJpy(full, yen)], [true, 3000], '全額の返金（円）');
});
t('まとめ取り込みの精度の採点（scripts/shots-accuracy.js、端末内のみ）: 種類・取りこぼし・余分・項目ごとの正解率', () => {
  const A = require('../scripts/shots-accuracy.js'), fs = require('fs'), path = require('path');
  const exp = A.parseCsv(fs.readFileSync(path.join(__dirname, '..', 'docs', 'accuracy', 'expected-template.csv'), 'utf8'));
  assert.strictEqual(exp.length, 6); assert.strictEqual(exp[1].payee, '星巴克|Starbucks');
  const E = o => Object.assign({ date: '2026-11-05', date_certain: true, time: null, payee: null, payee_alt: [], amount: null, currency: 'CNY', amount_jpy: null, fee_jpy: null, fee: null, discount: null, post_date: null, incoming: false, card_last4: null, payment_method: 'unknown', service: null, order_no: null, refund: false, category: null, description: null }, o);
  const ans = { batch: 'M261218-TEST', kind: 'shots', images: [
    { label: 'R1', doc_type: 'paper_receipt', entries: [E({ time: '12:31', payee: 'STARBUCKS COFFEE', amount: 38 })] },
    { label: 'R2', doc_type: 'payment_history', entries: [E({ time: '12:35', payee: '星巴克', amount: 38, card_last4: '1234' }), E({ time: '18:20', payee: '海底捞火锅', amount: 256.5 }), E({ time: '19:00', payee: '全家', amount: 12 })] },
    { label: 'R3', doc_type: 'payment_history', entries: [E({ date: '2026-11-09', time: '20:00', payee: '张三', amount: 128 })] },
    { label: 'R4', doc_type: 'e_receipt', card_last4: '1234', entries: [] },
    { label: 'R5', doc_type: 'other', entries: [] }] };
  const r = A.score('回答\n```json\n' + JSON.stringify(ans) + '\n```', exp);
  assert.ok(r.ok);
  assert.deepStrictEqual([r.docType.ok, r.docType.n], [4, 5], '種類の誤り（カード明細 → 電子領収書）');
  assert.deepStrictEqual([r.entries.expected, r.entries.found, r.entries.missed, r.entries.extra], [5, 4, 1, 1]);
  assert.deepStrictEqual([r.fields.time.ok, r.fields.time.n], [3, 4], '時刻の誤り');
  assert.deepStrictEqual([r.fields.payee.ok, r.fields.payee.n], [4, 4], '別名・部分一致の店名は正解');
  assert.deepStrictEqual([r.fields.incoming.ok, r.fields.incoming.n], [3, 4], '受け取ったお金の見落とし');
  assert.ok(/取りこぼし/.test(A.report(r)) && /余分/.test(A.report(r)));
  assert.ok(!A.score('', exp).ok);
});
t('予納金・遠征費の精算（2026-12-21、K-40）: 未払いの請求・支払済み・返金・二重計上の防止・経費計上日・旧データ', () => {
  const B = require('../js/billing.js');
  const trip = { id: 'tr1', _t: 'trip', name: 'テスト国際大会', start: '2026-11-10', end: '2026-11-18' };
  const f = { docType: 'invoice', stage: 'deposit', paid: 'unpaid', issueDate: '2026-10-01', dueDate: '2026-10-20', periodFrom: '2026-11-10', periodTo: '2026-11-18', event: 'テスト国際大会', eventNo: 'No.12',
    amounts: { deposit: 150000 }, breakdown: [{ item: '航空券', amount: 100000 }, { item: '宿泊費', amount: 50000 }] };
  // 読み取り結果 → bill。利用日は遠征期間の初日（発行日・支払期限は使わない）
  const bill = B.fromFields(f, 'rc1');
  assert.deepStrictEqual([bill.stage, bill.issue, bill.from, bill.to, bill.event, bill.rcIds[0], bill.breakdown.length], ['deposit', '2026-10-01', '2026-11-10', '2026-11-18', 'テスト国際大会', 'rc1', 2]);
  assert.strictEqual(B.defaultDate(f, null), '2026-11-10');
  assert.strictEqual(B.defaultDate({ issueDate: '2026-10-01' }, trip), '2026-11-10', '期間が無ければ遠征の初日');
  assert.strictEqual(B.defaultDate({ issueDate: '2026-10-01', dueDate: '2026-10-20' }, null), '', '発行日・支払期限を利用日にしない');
  assert.strictEqual(B.tripFor(f, [trip, { id: 'tr2', name: '別の大会', start: '2026-12-01', end: '2026-12-05' }]).id, 'tr1');
  assert.strictEqual(B.tripFor({ periodFrom: '2026-11-12' }, [trip]).id, 'tr1', '期間から');
  const base = { kind: 'exp', cur: 'JPY', rate: 1, payee: '公益社団法人テスト競技協会', tripId: 'tr1', burden: 'self', tax: 'review' };
  const dep = Object.assign({}, base, { id: 'd', date: '2026-11-10', amount: 150000, jpy: 150000, payStatus: 'unpaid', dueDate: '2026-10-20', bill });
  // 実際の支出の集計には未払いを含めない。遠征費の集計には含める
  const old = { id: 'o', kind: 'exp', date: '2026-11-11', amount: 3000, jpy: 3000, cur: 'JPY', burden: 'self', tripId: 'tr1' }; // 旧データ（payStatus なし＝支払済み）
  let s1 = Calc.summary([dep, old], new Map(), [], '2026-11');
  assert.deepStrictEqual([s1.paid, s1.unpaidExp, s1.nUnpaidExp], [3000, 150000, 1]);
  assert.strictEqual(Calc.monthly([dep, old], new Map(), 2026)[10].paid, 3000);
  const ts = Calc.tripSummary(trip, [dep, old]);
  assert.deepStrictEqual([ts.total, ts.unpaid, ts.nUnpaid], [153000, 150000, 1]);
  let st = B.tripStatus(trip, [dep, old]);
  assert.deepStrictEqual([st.total, st.paid, st.unpaid, st.deposit, st.nBills, st.due, st.hasFinal, st.ready], [153000, 3000, 150000, 150000, 1, '2026-10-20', false, false]);
  assert.strictEqual(Calc.outstanding([dep]).billUnpaid, 150000);
  const tc = Calc.todoCounts([dep, old], '2026-10-15', 2026);
  assert.deepStrictEqual([tc.billunpaid, tc.billunpaidAmt, tc.billDue, tc.billOverdue], [1, 150000, 1, 0]);
  assert.strictEqual(Calc.txFlag('billunpaid', dep), true); assert.strictEqual(Calc.txFlag('billunpaid', old), false);
  assert.strictEqual(B.dueSoon([dep], '2026-10-01', 7).length, 0); assert.strictEqual(B.dueSoon([dep], '2026-10-14', 7).length, 1);
  // 振込明細 → 未払いの請求を支払済みに（新しい支出は作らない）。金額が違えば候補にしない
  const pc = B.payCands({ amount: 150000, cur: 'JPY', payee: 'テスト競技協会', date: '2026-10-18' }, [dep, old]);
  assert.strictEqual(B.best(pc).id, 'd');
  assert.strictEqual(B.payCands({ amount: 150001.5, payee: 'テスト競技協会' }, [dep]).length, 0);
  assert.strictEqual(B.payCands({ amount: 150000, payee: 'まったく別の店' }, [dep]).length, 0, '支払先も遠征も違う');
  const paid = B.markPaid(dep, '2026-10-18', 'transfer', 'rc2');
  assert.deepStrictEqual([paid.payStatus, paid.paidDate, paid.paidVia, paid.amount, paid.receiptIds.join(), paid.bill.rcIds.join()], ['paid', '2026-10-18', 'transfer', 150000, 'rc2', 'rc1,rc2']);
  assert.strictEqual(B.payCands({ amount: 150000, payee: 'テスト競技協会' }, [paid]).length, 0, '支払済みは候補にしない');
  // 遠征後の請求書: 遠征費総額で登録しようとしたら止める（予納金をもう一度払わない）
  const ff = { docType: 'expense_report', stage: 'final', amounts: { total_cost: 313780, deposit: 150000, additional: 163780 } };
  assert.strictEqual(B.finalCheck(ff, 313780, [paid], 'tr1').fix, 163780);
  assert.strictEqual(B.finalCheck(ff, 163780, [paid], 'tr1'), null);
  assert.strictEqual(B.finalCheck({ amounts: { total_cost: 313780 } }, 313780, [paid], 'tr1').fix, 163780, '書類に予納金が無くても登録済みの予納金から');
  const fin = Object.assign({}, base, { id: 'f1', date: '2026-11-10', amount: 163780, jpy: 163780, payStatus: 'unpaid', dueDate: '2026-12-25', bill: B.fromFields(ff, 'rc3') });
  const fin2 = Object.assign({}, base, { id: 'f2', date: '2026-11-10', amount: 12000, jpy: 12000, payStatus: 'unpaid', bill: { stage: 'extra' } }); // 追加請求が複数回
  st = B.tripStatus(trip, [paid, fin, fin2]);
  assert.deepStrictEqual([st.total, st.paid, st.unpaid, st.deposit, st.additional, st.docTotal, st.docDiff, st.hasFinal, st.ready], [325780, 150000, 175780, 150000, 175780, 313780, 12000, true, false]);
  st = B.tripStatus(trip, [paid, B.markPaid(fin, '2026-12-20', 'card')]);
  assert.deepStrictEqual([st.total, st.unpaid, st.docDiff, st.ready], [313780, 0, 0, true], '予納金＋追加請求＝遠征費総額（二重計上なし）');
  // 予納金が余った: 精算書で返金予定 → 返金の書類で返金済み
  const fr = { docType: 'expense_report', stage: 'final', amounts: { total_cost: 130000, deposit: 150000, refund: 20000 } };
  assert.strictEqual(B.best(B.depositCands({ payee: 'テスト競技協会', tripId: 'tr1', amounts: fr.amounts }, [paid, old])).id, 'd');
  const due = B.addRefundDue(paid, fr, 'rc4');
  assert.deepStrictEqual([due.bill.refundDue, due.bill.final.amounts.total_cost, due.amount, B.refundPending(due)], [20000, 130000, 150000, 20000]);
  st = B.tripStatus(trip, [due]);
  assert.deepStrictEqual([st.total, st.refundDue, st.refunded, st.docDiff, st.ready], [150000, 20000, 0, 0, false]);
  assert.strictEqual(B.best(B.refundCands({ amount: 20000, payee: 'テスト競技協会', tripId: 'tr1' }, [due, old])).id, 'd', '返金予定と同じ額の支出');
  assert.strictEqual(B.refundCands({ amount: 999999, payee: 'テスト競技協会' }, [due]).length, 0, '支払額を超える返金');
  const rf = B.addRefund(due, 20000, '2026-12-28', 'rc5');
  assert.deepStrictEqual([Calc.eff(rf), rf.amount, B.refundPending(rf), rf.refunds[0].src], [130000, 150000, 0, 'doc']);
  st = B.tripStatus(trip, [rf]);
  assert.deepStrictEqual([st.total, st.refunded, st.refundDue, st.ready, st.docs.join()], [130000, 20000, 0, true, 'rc2,rc4,rc5,rc1']);
  // 内訳ごとに分ける（合計は変えない）。分けた請求はまとめて1回の支払いとして照合する
  const parts = B.split(dep, i => 'p' + i);
  assert.deepStrictEqual(parts.map(p => [p.id, p.amount, p.desc, p.bill.group]), [['d', 100000, '航空券', 'd'], ['p0', 50000, '宿泊費', 'd']]);
  assert.strictEqual(parts.reduce((n, p) => n + p.amount, 0), 150000);
  const gc = B.payCands({ amount: 150000, payee: 'テスト競技協会' }, parts);
  assert.deepStrictEqual([gc.length, gc[0].id, gc[0].ids.join()], [1, 'd', 'd,p0']);
  assert.strictEqual(B.groupOf(parts[1], parts).length, 2);
  assert.strictEqual(B.split(Object.assign({}, dep, { cur: 'USD' }), () => 'x'), null, '外貨は分けない');
  // 経費計上日: 確定申告の年は bookDate（無ければ利用日）。未払いは申告の画面で知らせる
  const tx1 = Object.assign({}, paid, { tax: 'target', bookDate: '2027-01-15' });
  assert.strictEqual(Calc.taxReport([tx1], new Map(), 2026).targets.length, 0);
  assert.strictEqual(Calc.taxReport([tx1], new Map(), 2027).targets.length, 1);
  assert.strictEqual(Calc.taxReport([Object.assign({}, dep, { tax: 'target' })], new Map(), 2026).unpaid.length, 1);
  // 旧データ（payStatus・bill なし）は今までどおり
  assert.strictEqual(B.isBill(old), false); assert.strictEqual(B.isUnpaid(old), false);
  st = B.tripStatus(trip, [old]); assert.deepStrictEqual([st.nBills, st.nUnpaid, st.total], [0, 0, 3000]);
  // カード明細で照合したら支払済み（照合を解除すると未払いに戻る）
  const line = { idx: 0, date: '2026-12-20', payee: 'テスト競技協会', amount: 163780, fp: 'fp1', row: 1 };
  const plan = Fin.buildApply([{ line, status: 'matched' }], new Map([[0, 'f1']]), id => (id === 'f1' ? fin : null), { at: '2026-12-21T00:00:00Z', impId: 'imp1', newId: i => 'n' + i });
  const after = plan.updates[0].after;
  assert.deepStrictEqual([after.payStatus, after.paidDate, after.paidVia], ['paid', '2026-12-20', 'card']);
  const back = Fin.revert(after, plan.updates[0].before);
  assert.deepStrictEqual([back.payStatus, back.paidDate], ['unpaid', undefined]);
});
t('予納金・遠征費の精算とカード明細（2026-12-21、K-40 追加）: 内訳ごとに分けた請求の合計で照合・支払いの時期で比べる・同じ請求の二重登録', () => {
  const B = require('../js/billing.js');
  const base = { kind: 'exp', cur: 'JPY', rate: 1, payee: 'テスト競技協会', tripId: 'tr1', burden: 'self', tax: 'review', date: '2026-11-10', payStatus: 'unpaid', dueDate: '2026-10-20' };
  const dep = Object.assign({}, base, { id: 'd', amount: 150000, jpy: 150000, bill: { stage: 'deposit', issue: '2026-10-01', breakdown: [{ item: '航空券', amount: 100000 }, { item: '宿泊費', amount: 50000 }] } });
  const parts = B.split(dep, i => 'p' + i);
  const line = (o) => Object.assign({ idx: 0, date: '2026-10-18', payee: 'テスト競技協会', amount: 150000, fp: 'f' + Math.random() }, o);
  // 内訳ごとに分けた請求: 合計（150,000）とカード明細を照合。店名が近く紛らわしい候補が無ければ確実な一致
  let r = Fin.matchStatement([line()], parts, {}, {})[0];
  assert.deepStrictEqual([r.status, r.pick], ['matched', 'multi:d,p0'], JSON.stringify(r.multi));
  assert.strictEqual(r.multi[0].by, 'group');
  // 反映: 各内訳に照合の印・支払済み。金額は変えない（合計を二重に計上しない）
  const plan = Fin.buildApply([r], new Map([[0, r.pick]]), id => parts.find(t => t.id === id), { at: 'x', impId: 'i', newId: i => 'n' + i });
  assert.strictEqual(plan.creates.length, 0);
  assert.deepStrictEqual(plan.updates.map(u => [u.id, u.after.amount, u.after.payStatus, u.after.paidDate, u.after.cardMatched.share]), [['d', 100000, 'paid', '2026-10-18', 100000], ['p0', 50000, 'paid', '2026-10-18', 50000]]);
  // 店名が違う（判断が難しい）: 候補には出すが確実にはしない
  r = Fin.matchStatement([line({ payee: 'ZZZ TRAVEL' })], parts, {}, {})[0];
  assert.ok(r.status !== 'matched' && (r.multi || []).some(m => m.by === 'group'), '店名が違っても候補には出す');
  // 金額が違えば候補にしない・支払期限から離れすぎた日付も候補にしない
  assert.ok(!(Fin.matchStatement([line({ amount: 149000 })], parts, {}, {})[0].multi || []).length);
  assert.ok(!(Fin.matchStatement([line({ date: '2027-03-01' })], parts, {}, {})[0].multi || []).length);
  // 分けていない請求（利用日＝遠征の初日）も、支払いの時期（発行日〜支払期限）の明細と照合する
  r = Fin.matchStatement([line()], [dep], {}, {})[0];
  assert.deepStrictEqual([r.status, r.pick], ['matched', 'd']);
  // 請求書を後から登録: カード明細から登録済みの同じ支払いに紐付ける（予納金を二重に計上しない）
  const cardTx = { id: 'c1', kind: 'exp', src: 'card-import', date: '2026-10-18', payee: 'テスト競技協会', amount: 150000, jpy: 150000, cur: 'JPY', receiptIds: [] };
  assert.strictEqual(Fin.findCardTwin(Object.assign({}, dep, { id: 'new', receiptIds: ['rc'] }), [cardTx]).id, 'c1');
  assert.strictEqual(Fin.findCardTwin(Object.assign({}, dep, { id: 'new', bill: undefined, payStatus: undefined }), [cardTx]), null, '請求書でない支出は今までどおり利用日で比べる');
  // 同じ請求書の二重登録（予納金・追加請求・最終精算書）
  assert.strictEqual(B.sameBill({ amount: 150000, stage: 'deposit', tripId: 'tr1' }, [dep]).id, 'd');
  assert.strictEqual(B.sameBill({ amount: 163780, stage: 'final', tripId: 'tr1' }, [dep]), null);
  assert.strictEqual(B.sameBill({ amount: 150000, stage: 'deposit', tripId: 'tr2', payee: '別の団体' }, [dep]), null);
});
/* ---- PRIVATE STUDIO 用の書き出し（js/studio.js、K-41）。データはすべて架空 ---- */
const Studio = require('../js/studio.js');
const SY = { type: 'year', y: 2026 };
/* 端末の代わり: 書き出すたびに控えを足し、取り込み先（ID で上書き・行が無ければそのまま・'#free' は結び付けなし・書き出し日時が前より古ければ上書きしない）も再現する */
function studioSim(trips, txs) {
  const S = { trips, txs, led: [], app: new Map(), events: new Map(), k: 0 };
  S.out = (period, mode, o) => {
    const at = '2026-12-22T00:00:' + String(S.k).padStart(2, '0') + '.000Z', b = 'x' + S.k++;
    const p = Studio.plan({ txs: S.txs, trips: S.trips, ledger: S.led, period: period || SY, mode: mode || 'trip', now: at });
    S.led.push(...Studio.ledgerDocs(p, b, i => b + '_' + i));
    if (!(o && o.notImported)) S.import(p.file);
    return p;
  };
  S.import = f => {
    f.events.forEach(e => { if (!S.events.has(e.id)) S.events.set(e.id, e); });
    f.costs.forEach(c => {
      assert.ok(c.event_id && !c.id.includes('#'), '費用の ID は取引の ID のまま'); assert.ok(Number.isInteger(c.amount_yen) && c.amount_yen >= 0);
      const o = S.app.get(c.id); if (o && f.exported_at < o.at) return;
      S.app.set(c.id, { ev: c.event_id === '#free' ? null : c.event_id, yen: c.amount_yen, at: f.exported_at });
    });
    assert.strictEqual(new Set(f.costs.map(c => c.id)).size, f.costs.length, '同じ ID が2行');
  };
  S.sum = ev => [...S.app.values()].filter(c => c.ev === ev).reduce((a, c) => a + c.yen, 0);
  S.ok = ev => assert.strictEqual(S.sum(ev), Math.round(Calc.tripSummary({ id: ev }, S.txs.filter(t => !t.del)).total), ev + ' の総費用が一致しない');
  return S;
}
const sTrip = (id, start, o) => Object.assign({ id, _t: 'trip', name: '大会' + id, kind: '大会', country: 'テスト国', city: 'テスト市', start, end: '' }, o || {});
const sExp = (id, tripId, date, jpy, o) => Object.assign({ id, kind: 'exp', tripId, date, cat: '航空券', cur: 'JPY', jpy, amount: jpy, payee: '秘密の支払先', desc: '秘密', memo: '秘密' }, o || {});

t('STUDIO 書き出し: 期間（暦年・8月始まりのシーズン・指定・全期間）', () => {
  assert.strictEqual(Studio.seasonOf('2026-07-31'), 2025); assert.strictEqual(Studio.seasonOf('2026-08-01'), 2026);
  assert.deepStrictEqual(Studio.range({ type: 'season', y: 2026 }), { from: '2026-08-01', to: '2027-07-31' });
  assert.deepStrictEqual(Studio.range(SY), { from: '2026-01-01', to: '2026-12-31' });
  const trips = [sTrip('a', '2026-07-31'), sTrip('b', '2026-08-01'), sTrip('c', '2027-07-31'), sTrip('d', '2027-08-01')], txs = trips.map(x => sExp('t' + x.id, x.id, x.start, 100));
  const ids = p => Studio.plan({ txs, trips, ledger: [], period: p, mode: 'trip' }).file.events.map(e => e.id).join('');
  assert.strictEqual(ids({ type: 'season', y: 2026 }), 'bc'); assert.strictEqual(ids(SY), 'ab'); assert.strictEqual(ids({ type: 'all' }), 'abcd');
  assert.strictEqual(ids({ type: 'custom', from: '2026-08-01', to: '2026-12-31' }), 'b');
});
t('STUDIO 書き出し: 項目の対応・総費用（会社負担・立替・未払いを含む）・書き出さない情報', () => {
  const S = studioSim([sTrip('a', '2026-11-10', { end: '2026-11-18' }), sTrip('b', '2026-05-01', { kind: '合宿', end: '2026-04-01' }), sTrip('e', '2026-06-01')], [
    sExp('t1', 'a', '2026-10-01', 100000, { burden: 'company' }), sExp('t2', 'a', '2026-11-10', 5000.4, { settle: { status: 'unsettled' } }),
    sExp('t3', 'a', '2026-11-11', 70000, { payStatus: 'unpaid', cat: '' }), sExp('t4', 'b', '2026-05-01', 3000), sExp('t5', '', '2026-05-02', 999), { id: 'i1', kind: 'inc', tripId: 'a', date: '2026-11-10', jpy: 50000 }]);
  const p = S.out();
  assert.deepStrictEqual(p.file.events[0], { id: 'a', kind: 'competition', title: '大会a', starts_on: '2026-11-10', ends_on: '2026-11-18', place: 'テスト市, テスト国', updated_at: p.file.events[0].updated_at });
  assert.strictEqual(p.file.events[1].kind, 'camp'); assert.ok(!('ends_on' in p.file.events[1])); assert.strictEqual(p.file.events.length, 2, '費用の無い遠征は出さない');
  assert.deepStrictEqual(p.file.costs.map(c => c.id), ['t1', 't2', 't3', 't4']); assert.strictEqual(p.file.costs[2].category, 'その他');
  assert.ok(!/秘密|burden|payee|settle/.test(JSON.stringify(p.file))); assert.ok(p.totals.every(x => x.ok)); S.ok('a');
  assert.deepStrictEqual(p.file.costs[0], { id: 't1', event_id: 'a', spent_on: '2026-10-01', category: '航空券', amount_yen: 100000, updated_at: p.file.costs[0].updated_at });
  const all = S.out(SY, 'all'); assert.deepStrictEqual(all.file.costs.find(c => c.id === 't5'), { id: 't5', event_id: '#free', spent_on: '2026-05-02', category: '航空券', amount_yen: 999, updated_at: '2026-12-22T00:00:01.000Z' });
});
t('STUDIO 書き出し: 複数回・金額修正・一部返金・全額返金（年またぎ）・前年の航空券', () => {
  const x = sExp('t1', 'a', '2025-12-20', 80000), S = studioSim([sTrip('a', '2026-01-10'), sTrip('o', '2025-06-01')], [x, sExp('t2', 'o', '2025-06-01', 40000)]);
  S.out(); assert.strictEqual(S.sum('a'), 80000, '前年に買った航空券も入る'); assert.strictEqual(S.sum('o'), 0);
  const again = S.out(); assert.strictEqual(again.delta.length, 0, '変わらなければ控えは増えない'); S.ok('a');
  x.jpy = 85000; S.out(); S.ok('a'); x.refundJpy = 30000; S.out(); assert.strictEqual(S.sum('a'), 55000);
  // 翌年の期間で書き出しても、前年の遠征の返金が反映される
  x.refundJpy = 85000; const p = S.out({ type: 'year', y: 2027 }); assert.strictEqual(S.sum('a'), 0); assert.strictEqual(p.file.costs.find(c => c.id === 't1').amount_yen, 0); assert.deepStrictEqual(p.notes.late.map(e => e.id), ['a']);
  assert.ok(!p.file.events.some(e => e.id === 'o'), '書き出したことのない期間外の遠征は含めない');
});
t('STUDIO 書き出し: 完全削除・ごみ箱・復元・紐付けの解除と変更・遠征の削除で古い金額が残らない', () => {
  const T = [sTrip('a', '2026-02-01'), sTrip('b', '2025-02-01'), sTrip('c', '2026-03-01')], X = ['1', '2', '3', '4', '5'].map((n, i) => sExp('t' + n, i === 4 ? 'c' : 'a', '2026-02-0' + (i + 1), 1000 * (i + 1)));
  const S = studioSim(T, X.slice()); S.out(); assert.strictEqual(S.sum('a'), 10000); assert.strictEqual(S.sum('c'), 5000);
  S.txs = S.txs.filter(t => t.id !== 't1'); X[1].del = '2026-12-01'; X[2].tripId = ''; X[3].tripId = 'b'; T[2].del = '2026-12-01';
  const p = S.out(); ['a', 'b', 'c'].forEach(e => assert.strictEqual(S.sum(e), { a: 0, b: 4000, c: 0 }[e], e));
  assert.strictEqual(p.notes.zero, 4); assert.ok(p.file.events.some(e => e.id === 'b'), '変更先の遠征は期間外でも含める');
  S.out(); assert.strictEqual(S.sum('a'), 0); // 0円の行は毎回入る（途中のファイルを取り込み忘れても直る）
  delete X[1].del; X[2].tripId = 'a'; delete T[2].del; S.out(); assert.strictEqual(S.sum('a'), 5000); assert.strictEqual(S.sum('c'), 5000); S.ok('a'); S.ok('b'); S.ok('c');
  // 「すべての支出」でも、外した費用は同じ ID のまま、結び付いていない費用（#free）に変わる
  X[2].tripId = ''; S.out(SY, 'all'); S.ok('a'); assert.strictEqual(S.sum('a'), 2000); assert.strictEqual(S.app.get('t3').ev, null); assert.strictEqual(S.app.get('t3').yen, 3000);
  // 期間外の遠征に結び付け直しても、費用が消えない
  X[2].tripId = 'b'; S.out(); assert.strictEqual(S.app.get('t3').ev, 'b'); assert.strictEqual(S.app.get('t3').yen, 3000); S.ok('b');
});
t('STUDIO 書き出し: 期間から外れただけの費用は 0円にしない・取り込み忘れたファイルがあっても次で揃う', () => {
  const x = sExp('t1', 'a', '2026-02-01', 1000), S = studioSim([sTrip('a', '2026-02-01'), sTrip('b', '2027-02-01')], [x, sExp('t2', 'b', '2027-02-01', 2000), sExp('t3', '', '2026-03-01', 300)]);
  S.out(SY, 'all'); const p = S.out({ type: 'year', y: 2027 });
  assert.deepStrictEqual(p.file.costs.map(c => c.id), ['t2']); assert.strictEqual(p.notes.zero, 0); S.ok('a'); assert.strictEqual(S.app.get('t3').yen, 300);
  x.jpy = 1500; S.out({ type: 'year', y: 2027 }, 'trip', { notImported: true }); assert.strictEqual(S.sum('a'), 1000);
  S.out({ type: 'year', y: 2027 }); S.ok('a');
});
t('STUDIO 書き出し（連携仕様 v3）: 返金・削除・解除・変更・復元のどれでも費用の ID は同じ', () => {
  const x = sExp('t1', 'a', '2026-02-01', 1000), S = studioSim([sTrip('a', '2026-02-01'), sTrip('b', '2026-05-01')], [x]);
  const go = (o, mode) => { Object.assign(x, o); const c = S.out(SY, mode).file.costs; assert.strictEqual(c.length, 1); assert.strictEqual(c[0].id, 't1'); return [c[0].event_id, c[0].amount_yen]; };
  assert.deepStrictEqual(go({}), ['a', 1000]);
  assert.deepStrictEqual(go({ refundJpy: 400 }), ['a', 600], '一部返金');
  assert.deepStrictEqual(go({ refundJpy: 1000 }), ['a', 0], '全額返金'); assert.deepStrictEqual(go({}), ['a', 0], '0円の行を出し続ける');
  assert.deepStrictEqual(go({ refundJpy: 0 }), ['a', 1000], '返金の取り消し');
  assert.deepStrictEqual(go({ tripId: 'b' }), ['b', 1000], '紐付けの変更');
  assert.deepStrictEqual(go({ tripId: '' }), ['b', 0], '紐付けの解除'); assert.deepStrictEqual(go({}), ['b', 0]);
  assert.deepStrictEqual(go({ tripId: 'b' }), ['b', 1000], '付け直し');
  assert.deepStrictEqual(go({ del: '2026-12-01' }), ['b', 0], 'ごみ箱'); assert.deepStrictEqual(go({ del: null }), ['b', 1000], '復元');
  S.txs = []; assert.deepStrictEqual(go({}), ['b', 0], '完全削除');
});
t('STUDIO 書き出し（連携仕様 v3）: #free ⇔ 大会の付け替えが同じ ID で出て、二重に数えない', () => {
  const x = sExp('t1', '', '2026-02-01', 1000), S = studioSim([sTrip('a', '2026-02-01'), sTrip('o', '2025-02-01')], [x]);
  const go = (o, mode, period) => { Object.assign(x, o); const c = S.out(period || SY, mode).file.costs; if (!c.length) return null; assert.strictEqual(c.length, 1); assert.strictEqual(c[0].id, 't1'); return [c[0].event_id, c[0].amount_yen]; };
  assert.strictEqual(go({}, 'trip'), null, '初期値では書き出さない'); assert.deepStrictEqual(go({}, 'all'), ['#free', 1000]);
  assert.deepStrictEqual(go({ tripId: 'a' }, 'all'), ['a', 1000]); assert.deepStrictEqual(go({ tripId: '' }, 'all'), ['#free', 1000]);
  assert.deepStrictEqual(go({ tripId: 'o' }, 'trip'), ['o', 1000], '期間外の大会に付けても漏れない'); assert.deepStrictEqual(go({ tripId: '' }, 'all'), ['#free', 1000]);
  // 結び付いていない費用として書き出した後は、「大会・遠征の費用だけ」や別の期間で書き出しても 0円に戻さない
  assert.deepStrictEqual(go({}, 'trip'), ['#free', 1000]); assert.deepStrictEqual(go({ jpy: 1200, amount: 1200 }, 'trip', { type: 'year', y: 2027 }), ['#free', 1200]);
  assert.deepStrictEqual(go({ refundJpy: 1200 }, 'trip'), ['#free', 0]); assert.deepStrictEqual(go({ refundJpy: 0 }, 'trip'), ['#free', 1200]);
  assert.deepStrictEqual(go({ del: '2026-12-01' }, 'trip'), ['#free', 0]); assert.deepStrictEqual(go({ del: null }, 'trip'), ['#free', 1200], '復元');
});
t('STUDIO 書き出し（連携仕様 v3）: 遠征から外した費用の円換算が未確定でも、前の遠征に金額を残さない', () => {
  const x = sExp('t1', 'a', '2026-02-01', 9000, { cur: 'EUR', amount: 50, rate: 180 }), S = studioSim([sTrip('a', '2026-02-01')], [x]);
  S.out(); Object.assign(x, { tripId: '', jpy: 0 }); const p = S.out(SY, 'all'); assert.strictEqual(S.sum('a'), 0); assert.strictEqual(p.notes.missing.length, 1);
  x.jpy = 9000; S.out(SY, 'all'); assert.deepStrictEqual([S.app.get('t1').ev, S.app.get('t1').yen], [null, 9000]);
  x.jpy = 0; assert.strictEqual(S.out(SY, 'all').file.costs.length, 0, '分からない金額を 0円にしない'); assert.strictEqual(S.app.get('t1').yen, 9000);
});
t('STUDIO 書き出し（連携仕様 v3）: exported_at はタイムゾーン付きで、書き出すたびに新しい。時計が大きくずれた端末があっても未来の日時を引き継がない', () => {
  const x = sExp('t1', 'a', '2026-02-01', 1000), T = [sTrip('a', '2026-02-01')], led = [];
  const go = (now, i) => { x.jpy = 1000 + i; const p = Studio.plan({ txs: [x], trips: T, ledger: led.slice().reverse(), period: SY, mode: 'trip', now }); led.push(...Studio.ledgerDocs(p, 'b' + i, k => 'b' + i + '_' + k));
    assert.strictEqual(Studio.readLedger(led).last.get('t1')[4], 1000 + i, '控えの最新が入れ替わった'); assert.ok(/Z$/.test(p.file.exported_at)); return [p.file.exported_at, p.notes.clock]; };
  assert.deepStrictEqual(go('2026-12-22T01:00:00.000Z', 0), ['2026-12-22T01:00:00.000Z', false]); assert.deepStrictEqual(go('2026-12-22T01:00:01.000Z', 1), ['2026-12-22T01:00:01.000Z', false]);
  assert.deepStrictEqual(go('2026-12-22T00:58:00.000Z', 2), ['2026-12-22T01:00:01.001Z', false], '小さなずれは前回の直後にする');
  assert.deepStrictEqual(go('2027-12-22T01:00:00.000Z', 3), ['2027-12-22T01:00:00.000Z', false]); // 時計が1年進んだ端末
  assert.deepStrictEqual(go('2026-12-22T03:00:00.000Z', 4), ['2026-12-22T03:00:00.000Z', true], '未来の日時を引き継がず、本人に知らせる');
  assert.deepStrictEqual(go('2026-12-22T04:00:00.000Z', 5), ['2026-12-22T04:00:00.000Z', true]);
});
t('STUDIO 書き出し（通し確認）: 遠征の名称・日付を後から直しても、遠征と費用の ID は変わらず行が増えない', () => {
  const T = [sTrip('a', '2026-02-01', { name: 'ワールドカップ パリ', end: '2026-02-03' })], S = studioSim(T, [sExp('t1', 'a', '2026-01-10', 1000), sExp('t2', 'a', '2026-02-01', 2000)]);
  const ids = p => [p.file.events.map(e => e.id), p.file.costs.map(c => c.id + '>' + c.event_id)], first = ids(S.out());
  for (const o of [{ name: 'World Cup Paris' }, { name: 'ワールドカップ（パリ）', start: '2026-02-05', end: '2026-02-08' }, { start: '2026-12-31', end: '2027-01-02' }]) {
    Object.assign(T[0], o); const p = S.out(); assert.deepStrictEqual(ids(p), first); assert.strictEqual(p.file.events[0].title, T[0].name); assert.strictEqual(p.file.events[0].starts_on, T[0].start);
    assert.strictEqual(S.events.size, 1); assert.strictEqual(S.app.size, 2); S.ok('a');
  }
  // 日付を選んだ期間の外へ直しても、0円にしたり別の行にしたりしない
  Object.assign(T[0], { start: '2027-03-01', end: '2027-03-02' }); assert.strictEqual(S.out().notes.zero, 0); S.ok('a');
  assert.deepStrictEqual(ids(S.out({ type: 'year', y: 2027 })), first); assert.strictEqual(S.app.size, 2); S.ok('a');
});
t('STUDIO 書き出し（通し確認）: 同じ名称で日付が違う遠征は別々の ID で出て、費用が混ざらない', () => {
  const T = [sTrip('a', '2026-02-01', { name: '全国大会' }), sTrip('b', '2026-09-01', { name: '全国大会' }), sTrip('c', '2026-09-20', { name: '全国大会' })];
  const S = studioSim(T, [sExp('t1', 'a', '2026-02-01', 1000), sExp('t2', 'b', '2026-09-01', 2000), sExp('t3', 'c', '2026-09-20', 4000)]), p = S.out();
  assert.deepStrictEqual(p.file.events.map(e => [e.id, e.title, e.starts_on]), T.map(t => [t.id, '全国大会', t.start]));
  assert.deepStrictEqual(['a', 'b', 'c'].map(S.sum), [1000, 2000, 4000]); ['a', 'b', 'c'].forEach(S.ok);
});
t('STUDIO 書き出し（通し確認）: 「すべての支出」では、どの支出も1回だけ出る。紐付かない費用は漏れずに #free、出せない費用は必ず知らせる', () => {
  const T = [sTrip('a', '2026-02-01'), sTrip('n', ''), sTrip('x', '2026-03-01', { del: '2026-04-01' })];
  const X = [sExp('t1', 'a', '2026-02-01', 1000), sExp('t2', '', '2025-01-01', 200), sExp('t3', undefined, '2026-05-01', 300), sExp('t4', null, '2027-01-01', 400),
    sExp('t5', 'x', '2026-03-01', 500), sExp('t6', '消えた遠征', '2026-03-01', 600), sExp('t7', '', '2026-03-02', 700, { payStatus: 'unpaid', burden: 'company' }), sExp('t8', '', '2026-03-03', 800, { refundJpy: 800 }),
    sExp('m1', '', '2026-03-04', 0, { cur: 'EUR', amount: 5, rate: 0 }), sExp('n1', 'n', '2026-03-05', 900), sExp('d1', '', '2026-03-06', 50, { del: '2026-04-01' })];
  const p = studioSim(T, X).out({ type: 'all' }, 'all'), c = p.file.costs;
  assert.deepStrictEqual(c.filter(r => r.event_id === '#free').map(r => [r.id, r.amount_yen]), [['t2', 200], ['t3', 300], ['t4', 400], ['t5', 500], ['t6', 600], ['t7', 700], ['t8', 0]]);
  assert.strictEqual(p.notes.free, 7); assert.deepStrictEqual(p.notes.missing.map(t => t.id), ['m1']); assert.deepStrictEqual(p.notes.noStart.map(t => t.id), ['n']);
  const listed = [...c.map(r => r.id), ...p.notes.missing.map(t => t.id), ...X.filter(t => p.notes.noStart.some(e => e.id === t.tripId)).map(t => t.id)].sort();
  assert.deepStrictEqual(listed, X.filter(t => !t.del).map(t => t.id).sort(), '黙って落ちた支出がある');
});
t('STUDIO 書き出し（通し確認）: 個人戦・団体戦がある遠征でも費用は1回だけ（分けて登録した請求も含む）', () => {
  const g = { stage: 'final', group: 'g1' };
  const S = studioSim([sTrip('a', '2026-02-01', { name: 'テスト大会（個人戦・団体戦）' })], [sExp('t1', 'a', '2026-01-10', 100000), sExp('t2', 'a', '2026-02-01', 30000, { payStatus: 'unpaid', bill: g }), sExp('t3', 'a', '2026-02-01', 20000, { payStatus: 'unpaid', bill: g })]);
  for (let i = 0; i < 3; i++) {
    const p = S.out(SY, i % 2 ? 'all' : 'trip'); assert.deepStrictEqual(p.file.events.map(e => e.id), ['a'], '大会は1行'); assert.ok(p.file.events.every(e => !('entry' in e)), '個人戦・団体戦を推測しない');
    assert.deepStrictEqual(p.file.costs.map(c => c.id + '>' + c.event_id), ['t1>a', 't2>a', 't3>a']); assert.strictEqual(p.file.costs.reduce((s, c) => s + c.amount_yen, 0), 150000); S.ok('a');
  }
});
t('STUDIO 書き出し: 予納金と最終請求書は二重に数えない・合わないときは知らせる', () => {
  const dep = sExp('d', 'a', '2026-10-01', 150000, { payStatus: 'paid', bill: { stage: 'deposit', amount: 150000 } }), add = sExp('f', 'a', '2026-11-10', 30000, { payStatus: 'unpaid', bill: { stage: 'final', amounts: { total_cost: 180000 } } });
  const S = studioSim([sTrip('a', '2026-11-10')], [dep, add]); let p = S.out(); assert.strictEqual(S.sum('a'), 180000); S.ok('a'); assert.strictEqual(p.notes.billDiff.length, 0);
  add.jpy = add.amount = 180000; p = S.out(); S.ok('a'); assert.strictEqual(p.notes.billDiff[0].diff, 150000);
});
t('PDF を開くときの設定: すべての getDocument に安全側の設定が付いている（SECURITY.md 3章）', () => {
  const fs = require('fs'), path = require('path'), dir = path.join(__dirname, '../js'); let n = 0;
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const line of src.split('\n')) if (/getDocument\(/.test(line)) { n++; assert.ok(/isEvalSupported: false/.test(line) || (/CMAP/.test(line) && /const CMAP = \{[^}]*isEvalSupported: false/.test(src)), f + ': ' + line.trim().slice(0, 120)); }
  }
  assert.ok(n >= 2);
});
t('STUDIO 書き出し: MY FENCING の大会に結び付けた遠征は、費用だけを大会の ID で出す・外すと元に戻る', () => {
  const S = studioSim([sTrip('a', '2026-02-01')], [sExp('t1', 'a', '2026-02-01', 1000)]); S.out(); assert.strictEqual(S.sum('a'), 1000);
  S.trips[0].fencingId = 'f1';
  assert.strictEqual(Studio.pending({ txs: S.txs, trips: S.trips, ledger: S.led }).length, 1, '結び付きの変更も書き出しの対象');
  const p = S.out({ type: 'year', y: 2030 }); assert.deepStrictEqual(p.file.events, []); assert.strictEqual(p.notes.linked, 1); assert.deepStrictEqual([S.sum('a'), S.sum('f1')], [0, 1000]); assert.strictEqual(S.out().delta.length, 0);
  S.txs[0].del = '2026-03-01'; const z = S.out(); assert.deepStrictEqual([z.file.costs[0].event_id, z.file.costs[0].amount_yen], ['f1', 0]); assert.strictEqual(S.sum('f1'), 0);
  delete S.txs[0].del; delete S.trips[0].fencingId; assert.strictEqual(S.out().file.events.length, 1); assert.deepStrictEqual([S.sum('a'), S.sum('f1')], [1000, 0]);
});
t('STUDIO 書き出し: 書き出し後に変わった費用の件数（未使用なら 0・昔の書き出していない遠征は数えない・未確定は数えない）', () => {
  const x = sExp('t1', 'a', '2026-02-01', 1000), S = studioSim([sTrip('a', '2026-02-01'), sTrip('o', '2024-02-01'), sTrip('n', '2027-02-01')], [x, sExp('t2', 'o', '2024-02-01', 500, { updated: '2024-02-01T00:00:00.000Z' })]);
  const n = () => Studio.pending({ txs: S.txs, trips: S.trips, ledger: S.led }).length;
  assert.strictEqual(n(), 0); S.out(); assert.strictEqual(n(), 0);
  x.jpy = 1200; assert.strictEqual(n(), 1); S.out(); assert.strictEqual(n(), 0);
  S.txs.push(sExp('t3', 'n', '2026-12-23', 700, { updated: '2026-12-23T00:00:00.000Z' }), sExp('t4', 'a', '2026-12-23', 70, { cur: 'EUR', jpy: 0, rate: 0, rateMissing: true }), sExp('t5', '', '2026-12-23', 9, { updated: '2026-12-23T00:00:00.000Z' }));
  assert.strictEqual(n(), 1); S.txs.shift(); assert.strictEqual(n(), 2, '削除も数える');
});

/* ---- MY FENCING の大会から遠征の候補を作る（js/fencing.js、K-44）。データはすべて架空 ---- */
const Fencing = require('../js/fencing.js');
const fEv = (id, title, s, e, o) => Object.assign({ id, kind: 'competition', title, starts_on: s, ends_on: e, place: 'テスト市, テスト国', scope: 'international' }, o || {});
const fFile = (events, o) => JSON.stringify(Object.assign({ format: 'private-studio-common/1', source: 'my_fencing', exported_at: '2026-12-22T09:00:00+09:00', events }, o || {}));
const fIds = () => { let i = 0; return () => 'pX' + i++; };
t('MY FENCING の取り込み: 個人戦・団体戦は1つにまとめる・不正な行は飛ばす・違うファイルは断る', () => {
  const r = Fencing.parse('\uFEFF' + fFile([fEv('b#team', '大会B', '2026-09-02', '2026-09-02', { place: '名古屋市', scope: 'domestic' }), fEv('a', '大会A', '2026-08-01', '2026-08-02'), fEv('a#team', '大会A', '2026-08-03'),
    fEv('', '大会', '2026-08-01'), fEv('x', '', '2026-08-01'), fEv('y', '大会', '2026-02-30'), fEv('#free', '大会', '2026-08-01'), null, fEv('c', '大会C', '2026-10-02', '2026-10-01', { place: '日本' })]));
  assert.deepStrictEqual(r.items, [{ id: 'a', name: '大会A', start: '2026-08-01', end: '2026-08-03', city: 'テスト市', country: 'テスト国' }, { id: 'b', name: '大会B', start: '2026-09-02', end: '2026-09-02', city: '名古屋市', country: '日本' }, { id: 'c', name: '大会C', start: '2026-10-02', end: '', city: '日本', country: '' }]);
  assert.strictEqual(r.bad, 5);
  assert.throws(() => Fencing.parse('x'), /読めませんでした/); assert.throws(() => Fencing.parse('null'), /ではありません/); assert.throws(() => Fencing.parse(fFile([], { source: 'my_finance' })), /MY FINANCE の費用/); assert.throws(() => Fencing.parse(fFile({})), /ではありません/);
});
t('MY FENCING の取り込み: 重なる遠征は本人が選ぶまで何もしない・結び付けても既存の内容は変えない', () => {
  const trips = [sTrip('t1', '2026-08-01', { name: '春の遠征', end: '2026-08-09', memo: 'メモ' }), sTrip('t2', '', { name: '大会Ｃ', country: '', city: '' }), sTrip('t3', '2026-12-10', { name: '大会D' })], before = JSON.stringify(trips);
  const { items } = Fencing.parse(fFile([fEv('a', '大会A', '2026-08-05', '2026-08-06'), fEv('c', '大会C', '2026-10-01', '2026-10-02'), fEv('d', '大会D', '2026-12-10', '2026-12-11'), fEv('n', '大会N', '2027-01-10'), fEv('o', '大会O', '2020-01-10')]));
  const rows = Fencing.review(items, trips, '2026-12-22'), by = Object.fromEntries(rows.map(r => [r.it.id, r]));
  assert.deepStrictEqual(['a', 'c', 'd', 'n', 'o'].map(i => [by[i].status, by[i].pick]), [['similar', ''], ['similar', ''], ['similar', 'link:t3'], ['new', 'new'], ['new', 'skip']]);
  by.c.pick = 'link:t2'; let r = Fencing.apply(rows, trips, fIds(), '2026-12-22T00:00:00.000Z');
  assert.deepStrictEqual(r.n, { made: 1, linked: 2, updated: 0, restored: 0, unpicked: 1, stale: 0 }); assert.strictEqual(JSON.stringify(trips), before);
  assert.deepStrictEqual(r.puts.map(p => [p.id, p.name, p.start, p.end, p.fencingId]), [['t2', '大会Ｃ', '2026-10-01', '2026-10-02', 'c'], ['t3', '大会D', '2026-12-10', '', 'd'], ['pf_n', '大会N', '2027-01-10', '', 'n']]);
  // もう一度読んでも、登録済みは何も変えない
  const after = trips.map(t => r.puts.find(p => p.id === t.id) || t).concat(r.puts.filter(p => p.id === 'pf_n'));
  assert.deepStrictEqual(Fencing.review(items, after, '2026-12-22').map(x => x.status), ['new', 'similar', 'linked', 'linked', 'linked']);
  // 画面を開いている間に、ほかの端末で登録された
  r = Fencing.apply(rows, after, fIds()); assert.strictEqual(r.puts.length, 0); assert.strictEqual(r.n.stale, 3);
});
t('MY FENCING の取り込み: 大会の変更は変わった項目だけ・本人が直した日程は残す・ごみ箱・ID の重なり', () => {
  const T = { id: 'pf_a', _t: 'trip', name: '大会A', start: '2027-01-08', end: '2027-01-12', city: 'テスト市', country: 'テスト国', fencingId: 'a', fencingSeen: { name: '大会A', start: '2027-01-10', end: '2027-01-11', city: 'テスト市', country: 'テスト国' } };
  const go = (ev, trips, pick) => { const rows = Fencing.review(Fencing.parse(fFile(ev)).items, trips, '2026-12-22'); if (pick) rows[0].pick = pick; return { row: rows[0], r: Fencing.apply(rows, trips, fIds(), 's') }; };
  assert.strictEqual(go([fEv('a', '大会A', '2027-01-10', '2027-01-11')], [T]).row.status, 'linked');
  const chg = [fEv('a', '大会A（改称）', '2027-01-10', '2027-01-11')];
  let x = go(chg, [T]); assert.deepStrictEqual([x.row.status, x.row.pick, x.row.diff], ['changed', 'keep', ['name']]); assert.strictEqual(x.r.puts[0].name, '大会A');
  assert.strictEqual(go(chg, [x.r.puts[0]]).row.status, 'linked', '「今のまま」を選んだ変更は、次から出さない');
  x = go(chg, [T], 'apply'); assert.deepStrictEqual([x.r.puts[0].name, x.r.puts[0].start], ['大会A（改称）', '2027-01-08']);
  const del = Object.assign({}, T, { del: '2026-12-01' });
  x = go(chg, [del]); assert.deepStrictEqual([x.row.status, x.r.puts.length], ['trashed', 0]);
  x = go(chg, [del], 'restore:pf_a'); assert.ok(!x.r.puts[0].del && x.r.n.restored === 1);
  // 結び付きを外した遠征の ID とは重ねない（上書きしない）。同期で使えない文字の ID も避ける
  const free = Object.assign({}, T); delete free.fencingId; x = go(chg, [free], 'new'); assert.strictEqual(x.r.puts[0].id, 'pX0');
  assert.strictEqual(go([fEv('大会 1', '大会', '2027-03-01')], []).r.puts[0].id, 'pX0');
});
t('STUDIO 書き出し: 円換算未確定は 0円にしない・開始日の無い遠征・上限・控えの分割', () => {
  const x = sExp('t1', 'a', '2026-02-01', 9000, { cur: 'EUR', amount: 50, rate: 180 }), S = studioSim([sTrip('a', '2026-02-01'), sTrip('n', '')], [x, sExp('t2', 'n', '2026-02-01', 500)]);
  let p = S.out(); assert.strictEqual(S.sum('a'), 9000); assert.deepStrictEqual(p.notes.noStart.map(e => e.id), ['n']);
  x.jpy = 0; p = S.out(); assert.strictEqual(p.notes.missing.length, 1); assert.strictEqual(p.file.costs.length, 0); assert.strictEqual(S.sum('a'), 9000);
  const many = Array.from({ length: 5000 }, (_, i) => sExp('m' + i, 'a', '2026-02-01', 1));
  p = Studio.plan({ txs: many, trips: S.trips, ledger: [], period: SY, mode: 'trip' }); assert.strictEqual(p.tooMany, true);
  const docs = Studio.ledgerDocs(p, 'b', i => 'b_' + i); assert.strictEqual(docs.length, 13); assert.strictEqual(Studio.readLedger(docs).last.size, 5000);
});

/* ---- PRIVATE STUDIO が直接読む写しの材料（js/studio.js copyOf、K-47）。データはすべて架空 ---- */
t('PRIVATE STUDIO の写し: 結び付いた費用だけ・全期間。金額を決められない費用は0円にせず、前に渡した内容を付けて知らせる', () => {
  const trips = [sTrip('a', '2020-01-10'), sTrip('b', '2027-01-10', { fencingId: 'f1' }), sTrip('n', ''), sTrip('d', '2026-05-01', { del: '2026-06-01' })], miss = { cur: 'EUR', jpy: 0, rate: 0, rateMissing: true };
  const txs = [sExp('t1', 'a', '2020-01-10', 100), sExp('t2', 'b', '2027-01-10', 200), sExp('t3', '', '2026-01-01', 300), sExp('t4', 'a', '2026-01-01', 400, miss), sExp('t5', 'n', '2026-01-01', 500), sExp('t6', 'a', '2026-01-01', 600, miss), sExp('t7', 'd', '2026-05-01', 700), sExp('t8', '', '2026-05-01', 800)];
  const ledger = [{ id: 'l', b: 'x', n: 1, at: '2026-12-01T00:00:00.000Z', rows: [['t4', 'a', '2026-01-01', '宿泊費', 390], ['t5', 'n', '2026-01-01', '宿泊費', 500], ['t7', 'd', '2026-05-01', '宿泊費', 700], ['gone', 'b', '2026-05-01', '宿泊費', 50], ['t8', '', '2026-05-01', '宿泊費', 800]] }];
  const c = Studio.copyOf({ txs, trips, ledger, now: '2026-12-24T00:00:00.000Z' }), amt = Object.fromEntries(c.costs.map(x => [x.id, x.event_id + ':' + x.amount_yen]));
  assert.deepStrictEqual(amt, { t1: 'a:100', t2: 'f1:200', t7: 'd:0', gone: 'b:0' });
  assert.deepStrictEqual(c.hold.map(h => [h.id, h.last ? h.last.amount_yen : null]).sort(), [['t4', 390], ['t5', 500], ['t6', null]]);
  assert.deepStrictEqual([c.events.map(e => e.id), c.live, c.merged, c.gone.sort()], [['a'], ['a', 'n'], [{ id: 'b', into: 'f1' }], ['b', 'd']]);
  assert.deepStrictEqual(c.skipped, { rate_missing: 2, bad_value: 0, trip_no_start: 1 }); assert.strictEqual(c.after, '2026-12-01T00:00:00.000Z');
  assert.ok(c.costs.every(x => Object.keys(x).sort().join() === 'amount_yen,category,event_id,id,spent_on,updated_at'));
});
t('STUDIO 書き出し: 行ごとの変更日時（最後に保存・削除・遠征から外した・遠征の削除・大会への結び付け）。写しとファイルで同じ', () => {
  const d = n => '2026-12-' + String(n).padStart(2, '0') + 'T00:00:00.000Z', up = (o, n) => Object.assign(o, { updated: d(n) });
  const trips = [up(sTrip('a', '2026-01-10'), 9), up(sTrip('b', '2026-02-10', { fencingId: 'f1', fencingAt: d(8) }), 12), up(sTrip('x', '2026-03-10', { del: d(11) }), 11)];
  const txs = [up(sExp('t1', 'a', '2026-01-10', 100), 3), up(sExp('t2', 'b', '2026-02-10', 200), 4), up(sExp('t3', 'x', '2026-03-10', 300), 5), up(sExp('t4', 'a', '2026-01-10', 400, { del: d(7) }), 7), up(sExp('t5', '', '2026-01-10', 500), 6)];
  delete txs[0].updated; txs[0].created = d(2); // 変更日時の無い古い記録は作成日時
  const rows = ['t3', 't4', 't5', 'gone'].map(id => [id, 'a', '2026-01-10', '宿泊費', 1]), src = { txs, trips, ledger: [{ id: 'l', b: 'x', n: 1, at: d(1), rows }], now: d(20) };
  const file = Studio.plan(Object.assign({ period: { type: 'all' }, mode: 'trip' }, src)).file, at = l => Object.fromEntries(l.map(x => [x.id, x.updated_at && +x.updated_at.slice(8, 10)]));
  assert.deepStrictEqual(at(file.costs), { t1: 2, t2: 8, t3: 11, t4: 7, t5: 6, gone: 20 }); assert.deepStrictEqual(at(file.events), { a: 9 });
  const c = Studio.copyOf(src); assert.deepStrictEqual(at(c.costs), { t1: 2, t2: 8, t3: 11, t4: 7, t5: 6, gone: '' });
  assert.deepStrictEqual(Object.entries(c.ended).map(([k, v]) => [k, +v.slice(8, 10)]).sort(), [['t3', 11], ['t4', 7], ['t5', 6]]);
});
t('MY FENCING の取り込み: 中止・削除の一覧は大会ごとにまとめ、個人戦か団体戦が残っていれば数えない', () => {
  assert.deepStrictEqual(Fencing.parse(fFile([fEv('a', '大会A', '2026-08-01')], { removed: [{ id: 'a#team', reason: 'deleted' }, { id: 'b' }, { id: 'b#team' }, null, {}] })).removed, ['b']);
  assert.deepStrictEqual(Fencing.parse(fFile([])).removed, []);
  // MY FENCING で日程などを確認中の大会（団体戦の行だけでも同じ大会）は、本人が選ばない限り作らない。確認中でなければ前と同じ
  const holds = Fencing.review(Fencing.parse(fFile([fEv('a', '大会A', '2026-08-01'), fEv('b', '大会B', '2026-09-01')], { on_hold: [{ kind: 'event', id: 'a#team' }, { kind: 'ranking', id: 'b' }, null] })).items, [], '2026-07-01');
  assert.deepStrictEqual(holds.map(r => [r.it.id, !!r.it.hold, r.pick]), [['a', true, 'skip'], ['b', false, 'new']]);
});

const Merge = require('../js/merge.js');
const mg = (kind, base, local, remote, newerLocal) => Merge.merge3({ kind, base, local, remote, newerLocal: newerLocal !== false, now: '2026-12-25T00:00:00.000Z' });
const TX0 = { id: 'x', kind: 'exp', date: '2026-11-20', payee: 'ホテル', amount: 100, cur: 'EUR', rate: 160, jpy: 16000, memo: '', cat: '宿泊費', receiptIds: [], created: 'a', updated: 'b' };
const W = (o, p) => Object.assign({}, o, p);
t('合わせ方：別々の項目の直しは、新しい・古いに関係なく両方残す（K-46）', () => {
  for (const newer of [true, false]) for (const swap of [false, true]) {
    const a = W(TX0, { amount: 300, rate: 161, jpy: 48300, billed: 48500, updated: 'c' }), b = W(TX0, { memo: 'メモ', cat: '食費', updated: 'd' });
    const m = swap ? mg('tx', TX0, a, b, newer) : mg('tx', TX0, b, a, newer);
    assert.deepStrictEqual([m.doc.amount, m.doc.rate, m.doc.jpy, m.doc.billed, m.doc.memo, m.doc.cat], [300, 161, 48300, 48500, 'メモ', '食費']);
    assert.deepStrictEqual([m.flagged, m.doc.conf], [[], undefined]); assert.deepStrictEqual(m.rows.map(r => r.g), ['money', 'cat', 'memo']);
  }
  assert.strictEqual(TX0.amount, 100, '元のデータを書き換えない');
});
t('合わせ方：同じ組の食い違いは両方の値を残して本人が選ぶ。金額とレートを混ぜない（K-46）', () => {
  const a = W(TX0, { amount: 300, jpy: 48000 }), b = W(TX0, { billed: 17000, memo: 'm' });
  const m = mg('tx', TX0, a, b, true); assert.deepStrictEqual(m.flagged, ['money']); assert.strictEqual(m.doc.memo, 'm');
  assert.deepStrictEqual([m.doc.amount, m.doc.jpy, m.doc.billed], [300, 48000, undefined], '別々の端末の金額と請求額を混ぜた');
  const it = Merge.open('tx', m.doc); assert.deepStrictEqual([it.length, it[0].id, it[0].alts.length, it[0].alts[0].v.billed, it[0].alts[0].v.amount], [1, 'money', 1, 17000, 100]);
  const o = Merge.choose('tx', m.doc, { money: 0 }); assert.deepStrictEqual([o.amount, o.billed, o.memo, o.conf], [100, 17000, 'm', undefined]);
  const c = Merge.choose('tx', m.doc, { money: 'cur' }); assert.deepStrictEqual([c.amount, 'billed' in c, c.conf], [300, false, undefined]);
  assert.deepStrictEqual(Merge.choose('tx', m.doc, {}).conf, m.doc.conf, '選んでいないのに消えた');
  assert.ok(Merge.held('tx', m.doc)); assert.ok(!Merge.held('tx', mg('tx', TX0, W(TX0, { memo: '1' }), W(TX0, { memo: '2' })).doc), 'メモの食い違いで費用を止めない');
});
t('合わせ方：直す前の内容が分からないときは、推測で合わせない（K-46）', () => {
  const m = mg('tx', null, W(TX0, { memo: 'm' }), W(TX0, { amount: 300 }));
  assert.deepStrictEqual(m.flagged.sort(), ['memo', 'money']); assert.strictEqual(Merge.open('tx', m.doc).length, 2);
});
t('合わせ方：3つ目の直しが来ても、残した値を失わない。選び終えた値は戻らない（K-46）', () => {
  const m1 = mg('tx', TX0, W(TX0, { amount: 300 }), W(TX0, { amount: 200 }), true).doc;            // 300（いま）と 200
  // もう一方の端末が、知らせを受け取った後に 400 に直した
  const m2 = mg('tx', m1, W(m1, { memo: 'x' }), W(m1, { amount: 400 }), true); assert.deepStrictEqual(m2.flagged, []); assert.strictEqual(m2.doc.amount, 400);
  assert.deepStrictEqual(Merge.open('tx', m2.doc)[0].alts.map(a => a.v.amount), [200], '残していた 200 が消えた');
  // 両方が違う値に直した → 3つとも選べる
  const m3 = mg('tx', m1, W(m1, { amount: 500 }), W(m1, { amount: 400 }), true).doc; assert.deepStrictEqual([m3.amount, Merge.open('tx', m3)[0].alts.map(a => a.v.amount).sort()], [500, [200, 400]]);
  // 片方で選び終えた・もう片方はメモだけ → 選んだ結果が残り、知らせは戻らない（どちらが新しくても）
  for (const n of [true, false]) { const p = mg('tx', m1, Merge.choose('tx', m1, { money: 0 }), W(m1, { memo: 'y' }), n).doc; assert.deepStrictEqual([p.amount, p.memo, p.conf], [200, 'y', undefined]); }
  // 両方の端末で違う方を選んだ → もう一度選ぶ
  const p2 = mg('tx', m1, Merge.choose('tx', m1, { money: 0 }), Merge.choose('tx', m1, { money: 'cur' }), true).doc;
  assert.strictEqual(p2.amount, 200); assert.strictEqual(Merge.open('tx', p2).length, 1, '違う方を選んだのに、黙って片方にした');
  // 手で同じ値に直したら、知らせない
  assert.deepStrictEqual(Merge.open('tx', W(m1, { amount: 200 })), []);
});
t('合わせ方：金額と精算・返金・請求を別々の端末で直したときは、自動で合わせない（K-46）', () => {
  const B = W(TX0, { burden: 'adv_company', settle: { status: 'unfiled' } });
  assert.deepStrictEqual(mg('tx', B, W(B, { amount: 300 }), W(B, { settle: { status: 'settled', amount: 16000 } })).flagged, ['money', 'burden']);
  assert.deepStrictEqual(mg('tx', B, W(B, { amount: 300 }), W(B, { burden: 'self', settle: null })).flagged, [], '精算前の負担の変更は、そのまま合わせられる');
  assert.deepStrictEqual(mg('tx', B, W(B, { amount: 300 }), W(B, { refunds: [{ jpy: 1 }], refundJpy: 1 })).flagged, ['money', 'refund']);
});
t('合わせ方：削除と編集は消さずに本人が選ぶ・両方削除はそのまま・削除だけなら削除（K-46）', () => {
  const D = W(TX0, { del: '2026-12-01' });
  for (const [l, r] of [[D, W(TX0, { memo: 'm' })], [W(TX0, { memo: 'm' }), D]]) for (const n of [true, false]) {
    const m = mg('tx', TX0, l, r, n); assert.ok(!m.doc.del); assert.strictEqual(m.doc.memo, 'm'); assert.deepStrictEqual(m.flagged, ['del']);
    assert.ok(Merge.choose('tx', m.doc, { del: 0 }).del); assert.ok(!('del' in Merge.choose('tx', m.doc, { del: 'cur' })));
  }
  assert.ok(mg('tx', TX0, D, W(TX0, { del: '2026-12-02' })).doc.del); assert.deepStrictEqual(mg('tx', TX0, D, W(TX0, { del: '2026-12-02' })).flagged, []);
  assert.ok(mg('tx', TX0, D, W(TX0, { updated: 'z', tax: 'review' })).doc.del, '中身を直していないのに、削除を取り消した');
});
t('合わせ方：領収書は付けた分を両方残し、外した分は外す。履歴も両方残す（K-46）', () => {
  const B = W(TX0, { receiptIds: ['r1', 'r2'], hist: [{ at: '1', c: {} }] });
  const m = mg('tx', B, W(B, { receiptIds: ['r1', 'r3'], hist: [{ at: '1', c: {} }, { at: '3', c: { a: 1 } }] }), W(B, { receiptIds: ['r1', 'r2', 'r4'], hist: [{ at: '1', c: {} }, { at: '2', c: { b: 1 } }] }));
  assert.deepStrictEqual(m.doc.receiptIds, ['r1', 'r3', 'r4']); assert.deepStrictEqual(m.flagged, []); assert.deepStrictEqual(m.doc.hist.map(h => h.at), ['1', '2', '3']);
  const rc = { id: 'r', txId: null, status: 'new' }, k = mg('rc', rc, W(rc, { txId: 'a', status: 'review' }), W(rc, { keep: '2026' })); assert.deepStrictEqual([k.doc.txId, k.doc.keep, k.doc.status, k.flagged], ['a', '2026', 'review', []]);
  assert.deepStrictEqual(mg('rc', rc, W(rc, { txId: 'a' }), W(rc, { txId: 'b' })).flagged, ['link']);
});
t('合わせ方：設定は項目・要素ごと。片方の分類の追加・削除・登録カードを失わない（K-46）', () => {
  const S = { id: 'settings', _t: 'settings', expCats: [{ name: '食費', sport: true }, { name: '不要', sport: false }], cards: [{ id: 'c1', name: 'A' }], payeeLearned: { x: 1 }, lastBackup: { at: '1' }, company: '' };
  const add = W(S, { expCats: [S.expCats[0], S.expCats[1], { name: '追加', sport: false }], cards: [{ id: 'c1', name: 'A' }, { id: 'c2', name: 'B' }] }), other = W(S, { expCats: [S.expCats[0]], payeeLearned: { x: 1, y: 2 }, lastBackup: { at: '2' }, lastSettleTpl: 't' });
  for (const n of [true, false]) { const m = mg('misc', S, add, other, n); assert.deepStrictEqual([m.doc.expCats.map(c => c.name), m.doc.cards.length, m.doc.payeeLearned, m.doc.lastBackup.at, m.doc.lastSettleTpl, m.flagged], [['食費', '追加'], 2, { x: 1, y: 2 }, '2', 't', []]); }
  const c = mg('misc', S, W(S, { cards: [{ id: 'c1', name: 'い' }], company: '甲' }), W(S, { cards: [{ id: 'c1', name: 'ろ' }, { id: 'c3', name: 'C' }], company: '乙' }), true);
  assert.deepStrictEqual(c.flagged.sort(), ['cards', 'company']); assert.deepStrictEqual(c.doc.cards.map(x => x.name), ['い', 'C']);
  assert.deepStrictEqual(Merge.choose('misc', c.doc, { cards: 0, company: 'cur' }).cards.map(x => x.name).sort(), ['C', 'ろ']);
  assert.deepStrictEqual(mg('misc', S, W(S, { payeeLearned: { x: 5 }, rates: { EUR: 1 } }), W(S, { payeeLearned: { x: 6 }, rates: { EUR: 2 } })).flagged, [], '入力の補助の食い違いは聞かない');
  // 一度も分類を直していない（保存されていない）設定に、両方で追加した
  const E = { id: 'settings', _t: 'settings' }, D = core.DEFAULT_SETTINGS.expCats, z = mg('misc', E, W(E, { expCats: D.concat({ name: '甲', sport: false }) }), W(E, { expCats: D.slice(1).concat({ name: '乙', sport: false }) }));
  assert.deepStrictEqual([z.flagged, z.doc.expCats.length, z.doc.expCats.some(c => c.name === D[0].name)], [[], D.length + 1, false]);
});
t('合わせ方：画面で開いて保存しただけの既定値は、直しと数えない。知らない項目は黙って消さず記録に残す（K-46）', () => {
  const o = W(TX0, { tax: 'review', taxRatio: 100, burden: 'self', settle: null, tripId: null, billed: null, selfJpy: null });
  assert.deepStrictEqual(mg('tx', TX0, o, W(TX0, { tax: 'target', burden: 'company', billed: 5 })).flagged, []);
  const u = mg('tx', TX0, W(TX0, { newField: 1 }), W(TX0, { newField: 2 }), false); assert.deepStrictEqual([u.doc.newField, u.flagged, u.rows.map(r => [r.g, r.local.newField, r.remote.newField])], [2, [], [['k:newField', 1, 2]]]);
  assert.strictEqual(mg('misc', { id: 't', _t: 'trip', name: 'A' }, { id: 't', _t: 'trip', name: 'A', fencingId: 'f' }, { id: 't', _t: 'trip', name: 'B' }).doc.fencingId, 'f');
});
t('合わせ方：どの順番・どちらの端末で合わせても、直しを1つも黙って捨てない（総当たり）（K-46）', () => {
  const edits = [{}, { amount: 300, jpy: 48000 }, { amount: 200, jpy: 32000 }, { memo: 'm1' }, { memo: 'm2' }, { cat: '食費' }, { date: '2026-11-21' }, { del: 'd' }, { tripId: 'p1' }, { billed: 9 }, { receiptIds: ['r9'] }];
  let n = 0;
  for (const e1 of edits) for (const e2 of edits) for (const e3 of edits) for (const nl of [true, false]) {
    const l = W(W(TX0, e1), e3), r = W(TX0, e2), m = mg('tx', TX0, l, r, nl), le = Object.assign({}, e1, e3);
    const has = (k, v) => JSON.stringify(m.doc[k]) === JSON.stringify(v) || JSON.stringify(m.doc.conf || {}).includes(JSON.stringify(k) + ':' + JSON.stringify(v));
    const onlyDel = Object.keys(le).length === 0 || Object.keys(e2).length === 0;
    for (const [k, v] of [...Object.entries(le), ...Object.entries(e2)]) { if (k === 'del' && onlyDel) { assert.ok(m.doc.del); continue; } assert.ok(k === 'del' ? m.doc.del || (m.doc.conf && m.doc.conf.g.del) : has(k, v), JSON.stringify([e1, e3, e2, nl, k, m.doc])); }
    n++;
  }
  assert.ok(n > 2000);
});
t('PRIVATE STUDIO：選択を待っている費用・遠征は書き出さない。前に渡した値を 0円にもしない（K-46）', () => {
  const S = require('../js/studio.js'), trip = { id: 'p1', _t: 'trip', name: '架空杯', kind: '大会', start: '2026-11-01' };
  const e = (id, o) => Object.assign({ id, kind: 'exp', date: '2026-11-02', cat: '食費', amount: 100, jpy: 100, cur: 'JPY', tripId: 'p1' }, o);
  const led = [{ id: 'l', n: 1, b: 'b', at: '2026-11-10T00:00:00Z', rows: [['a', 'p1', '2026-11-02', '食費', 50], ['b', 'p1', '2026-11-02', '食費', 100], ['c', 'p1', '2026-11-02', '食費', 70], ['z', 'p1', '2026-11-02', '食費', 9]] }];
  const run = held => S.plan({ txs: [e('a'), e('b'), e('c', { tripId: null })], trips: [trip], ledger: led, period: { type: 'all' }, mode: 'trip', now: '2026-12-01T00:00:00Z', held });
  let p = run({ tx: ['a', 'c'], trip: [] }); assert.deepStrictEqual(p.file.costs.map(c => [c.id, c.amount_yen]), [['b', 100], ['z', 0]]); assert.strictEqual(p.notes.conflict.length, 1);
  p = run({ tx: [], trip: ['p1'] }); assert.deepStrictEqual(p.file.costs.filter(c => c.amount_yen > 0), []); assert.ok(!p.file.costs.some(c => ['a', 'b', 'z'].includes(c.id)));
  assert.deepStrictEqual(run().file.costs.length, 4);
});
t('PRIVATE STUDIO の写し: 選択を待っている費用は on_hold に入れ、0円にも新しい値にもしない。遠征を待っている間はその費用も止める（K-46）', () => {
  const trips = [sTrip('a', '2026-01-10'), sTrip('b', '2026-02-10', { fencingId: 'f1' }), sTrip('c', '2026-03-10')], txs = [sExp('t1', 'a', '2026-01-10', 100), sExp('t2', '', '2026-01-10', 200), sExp('t3', 'b', '2026-02-10', 300), sExp('t4', 'c', '2026-03-10', 400), sExp('t5', 'b', '2026-02-10', 500, { del: '2026-12-01' })];
  const ledger = [{ id: 'l', b: 'x', n: 1, at: '2026-12-01T00:00:00.000Z', rows: [['t2', 'a', '2026-01-10', '宿泊費', 190], ['t5', 'b', '2026-02-10', '宿泊費', 500]] }];
  const c = Studio.copyOf({ txs, trips, ledger, now: '2026-12-24T00:00:00.000Z', held: { tx: ['t1', 't2'], trip: ['b'], at: { t1: 'T1', t2: 'T2', b: 'TB' } } });
  assert.deepStrictEqual(c.costs.map(x => [x.id, x.amount_yen]), [['t4', 400]]); assert.deepStrictEqual(c.hold.map(h => [h.id, h.last ? h.last.amount_yen : null]).sort(), [['t1', null], ['t2', 190], ['t3', null]]);
  assert.deepStrictEqual(c.on_hold.map(x => [x.kind, x.id, x.since]).sort(), [['cost', 't1', 'T1'], ['cost', 't2', 'T2'], ['cost', 't3', 'TB'], ['event', 'b', 'TB']]);
  assert.deepStrictEqual([c.live, c.merged], [['a', 'b', 'c'], []]);
});
t('会社への立替に自己負担額を入れ、その分を除いた額で精算されたとき、会社負担から自己負担を二重に引かない（CHANGELOG 100）', () => {
  const T = (x, b) => Object.assign({ kind: 'exp', cur: 'JPY', jpy: 10000, burden: b || 'adv_company', selfJpy: 3000 }, x), v = t => [Calc.selfOf(t), Calc.companyOf(t)];
  for (const settle of [undefined, { status: 'filed' }, { status: 'settled' }, { status: 'settled', amount: 7000 }, { status: 'settled', amount: 10000 }]) assert.deepStrictEqual(v(T({ settle })), [3000, 7000], JSON.stringify(settle));
  assert.deepStrictEqual(v(T({ settle: { status: 'settled', amount: 6000 } })), [3000, 6000]);
  assert.deepStrictEqual(v(T({}, 'company')), [3000, 7000]); assert.deepStrictEqual(v(T({ selfJpy: null, settle: { status: 'settled', amount: 8000 } })), [2000, 8000]);
  assert.deepStrictEqual(v(T({ selfJpy: 20000 })), [20000, 0]);
});
t('返金で支払額が自己負担額より少なくなったら、自己負担・申告の経費は支払額まで。修正履歴に返金と経費計上日も残る（CHANGELOG 101・102）', () => {
  for (const [burden, w] of [['self', 0], ['company', 0], ['adv_company', 0]]) for (const [r, s] of [[0, 3000], [5000, 3000], [8000, 2000], [10000, w]]) {
    const x = { id: 'r', kind: 'exp', date: '2027-01-02', cur: 'JPY', jpy: 10000, burden, selfJpy: 3000, refundJpy: r, tax: 'target', cat: 'x' };
    assert.deepStrictEqual([Calc.selfOf(x), Calc.taxAmt(x), Calc.taxReport([x], {}, 2027).miscExpense], [s, s, s], burden + r); assert.ok(Calc.selfOf(x) + Calc.companyOf(x) <= Calc.eff(x));
  }
  assert.strictEqual(Calc.selfOf({ kind: 'exp', cur: 'EUR', jpy: 0, selfJpy: 3000 }), 3000, '円換算が未確定でも、入力した自己負担額は使う');
  assert.deepStrictEqual(Fin.histDiff({ date: '2026-12-30', jpy: 100 }, { date: '2026-12-30', jpy: 100, bookDate: '2027-01-05', refundJpy: 40 }), { refundJpy: [null, 40], bookDate: [null, '2027-01-05'] });
});
t('請求を内訳ごとに分けても、自己負担額・精算額・カード請求額・手数料・返金予定額が内訳の数だけ重複しない（CHANGELOG 95）', () => {
  const B = require('../js/billing.js');
  const base = { id: 'd', kind: 'exp', cur: 'JPY', rate: 1, date: '2026-10-01', payee: 'テスト協会', amount: 100001, jpy: 100001, burden: 'self', tax: 'review', bill: { stage: 'deposit', refundDue: 5000, breakdown: [{ item: 'A', amount: 60000 }, { item: 'B', amount: 30000 }, { item: 'C', amount: 10000 }] } };
  const add = (l, f) => l.reduce((n, x) => n + f(x), 0);
  for (const x of [{}, { selfJpy: 33333 }, { selfJpy: 0, burden: 'adv_company' }, { burden: 'adv_company', settle: { status: 'settled', amount: 77777 } }, { billed: 99999, fee: 101 }]) {
    const t1 = Object.assign({}, base, x, { conf: { at: 'x', g: { memo: [{ v: { memo: 'z' } }] } } }), l = B.split(t1, i => 'p' + i), why = JSON.stringify(x);
    for (const f of [Calc.eff, Calc.selfOf, Calc.settledAmt, Calc.unsettledOf, Calc.companyOf, B.refundPending, o => o.fee || 0]) assert.strictEqual(add(l, f), f(t1), why + ' ' + f);
    assert.deepStrictEqual(l.map(o => !!o.conf), [true, false, false], '選択待ちの印は元の支出だけ');
  }
});
t('カード明細：反映の途中でアプリが終わり、取り込み済みの行の記録だけが残らなかったときも、同じ行を二重に登録しない（CHANGELOG 96）', () => {
  const line = { idx: 0, row: 1, date: '2026-12-01', payee: 'テスト商店', amount: 1200, foreign: 0, cur: '', fp: 'fpX' };
  const plan = Fin.buildApply([{ line, status: 'none' }], new Map([[0, 'new']]), () => null, { at: 'x', impId: 'imp', newId: i => 'n' + i });
  assert.strictEqual(Fin.matchStatement([line], plan.creates, {}, {})[0].status, 'done');
  assert.notStrictEqual(Fin.matchStatement([line], [Object.assign({}, plan.creates[0], { del: 'x' })], {}, {})[0].status, 'done', '削除した支出の行は、もう一度選べる');
});
t('合わせ方：遠征の MY FENCING の大会への結び付けが食い違ったら、本人が選ぶ。選ぶと費用の行の日時も進む（K-46）', () => {
  const T = { id: 'p', _t: 'trip', name: 'A', start: '2026-01-01' }, a = W(T, { fencingId: 'f1', fencingAt: '2026-12-01T00:00:00.000Z' }), b = W(T, { fencingId: 'f2', fencingAt: '2026-12-02T00:00:00.000Z' });
  const m = mg('misc', T, a, b, true); assert.deepStrictEqual(m.flagged, ['fencing']); assert.ok(Merge.held('misc', m.doc));
  const o = Merge.choose('misc', m.doc, { fencing: 0 }); assert.strictEqual(o.fencingId, 'f2'); assert.ok(o.fencingAt > b.fencingAt);
  assert.deepStrictEqual(mg('misc', T, a, W(a, { fencingAt: '2026-12-05T00:00:00.000Z' })).flagged, [], '同じ大会に結び付けただけで、選ばせた');
});
console.log('\n' + n + ' unit tests passed');
