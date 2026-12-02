/* 単体テスト: 集計ロジックとOCRテキスト解析。 node test/unit.js */
const assert = require('assert');
const core = require('../js/core.js');
Object.assign(global, core, { pad2: n => String(n).padStart(2, '0') });
const Calc = require('../js/calc.js');
const Ocr = require('../js/ocr.js');
let n = 0; const t = (name, f) => { f(); n++; console.log('ok  ' + name); };

t('num / normDate', () => {
  assert.strictEqual(core.num('¥1,234'), 1234); assert.strictEqual(core.num('１２３'), 123); assert.strictEqual(core.num('(500)'), -500);
  assert.strictEqual(core.normDate('2026/3/5'), '2026-03-05'); assert.strictEqual(core.normDate('2026年11月30日'), '2026-11-30');
  assert.strictEqual(core.normDate('令和8年1月2日'), '2026-01-02'); assert.strictEqual(core.normDate(46000), '2025-12-09');
  assert.strictEqual(core.normDate('15/03/2026'), '2026-03-15'); assert.strictEqual(core.normDate('Mar 5, 2026'), '2026-03-05'); assert.strictEqual(core.normDate('abc'), '');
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
  assert.strictEqual(r.date, '2026-10-07', 'ガタつきのある年表記でも月日と時刻の組み合わせで低信頼度の日付を推定できること');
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
t('未精算・未入金', () => { const o = Calc.outstanding(txs); assert.deepStrictEqual(o, { unsettled: 20000, unsettledN: 1, unpaid: 50000, unpaidN: 1 }); });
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
  const files = [...fs.readdirSync(path.join(root, 'js')).map(f => 'js/' + f), ...fs.readdirSync(path.join(root, 'vendor')).map(f => 'vendor/' + f), ...fs.readdirSync(path.join(root, 'icons')).map(f => 'icons/' + f)];
  const missing = files.filter(f => !listed.has(f));
  assert.deepStrictEqual(missing, [], 'Service Worker のキャッシュ一覧に無いファイルがある（オフラインで読めなくなる）');
});
t('マニフェスト: ホーム画面のアプリを継続利用できる（start_url/scope 不変・id なし）、アイコンが公開・キャッシュされる', () => {
  const fs = require('fs'), path = require('path'), root = path.join(__dirname, '..');
  const m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.strictEqual(m.start_url, './'); assert.strictEqual(m.scope, './');
  assert.ok(!('id' in m), 'manifest に id を追加すると既存のホーム画面アプリと別物扱いになりうる');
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
console.log('\n' + n + ' unit tests passed');
