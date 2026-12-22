/* ai-prompt.js — AI領収書読み取りの共通部品（アプリと API 中継サーバー worker/ の両方で使う）
   - 読み取り結果の形式（JSON Schema）
   - 指示文（ChatGPT 半自動 / API 自動で共通の読み取りルール）
   - AI の回答の検証・正規化（既存の OCR 結果 rc.ocr.fields と同じ形に変換する）
   - 費用の目安
   特定のAIサービスに依存しない。別の画像認識AIに切り替えても、この形式で結果を返せばアプリ側はそのまま使える。 */
'use strict';
const AiPrompt = (() => {
  const FORMAT_VERSION = 1;
  const nullable = t => ({ anyOf: [{ type: t }, { type: 'null' }] });
  /* 書類の種類（2026-12-21〜）。receipt＝領収書・レシート、e_receipt＝電子領収書、invoice＝請求書（予納金の請求・遠征後の請求を含む）、
     expense_report＝遠征費精算書、payment_statement＝支払明細書・支払証明書、bank_transfer＝銀行振込の明細・控え、refund＝返金の書類、other＝経費と関係ない画像 */
  const DOC_TYPES = ['receipt', 'e_receipt', 'invoice', 'expense_report', 'payment_statement', 'bank_transfer', 'refund', 'other'];
  const BILL_DOCS = ['invoice', 'expense_report']; // 読み取っただけでは支払済みと判断しない書類
  /* 書類に書かれた金額の種類: deposit＝予納金額、total_cost＝遠征費総額、additional＝追加請求額（予納金差引後の請求額）、refund＝返金額、paid＝支払済み額、billed＝今回の請求額 */
  const AMOUNT_KINDS = ['deposit', 'total_cost', 'additional', 'refund', 'paid', 'billed'];
  const RECEIPT_ITEM_SCHEMA = {
    type: 'object',
    properties: {
      label: { type: 'string', description: '画像に書かれた番号（例: R1）' },
      is_receipt: { type: 'boolean' },
      date: nullable('string'),
      date_certain: { type: 'boolean' },
      time: nullable('string'),
      total: nullable('number'),
      currency: nullable('string'),
      tax: nullable('number'),
      tax_rate: nullable('number'),
      payee: nullable('string'),
      payment_method: { type: 'string', enum: ['cash', 'card', 'emoney', 'unknown'] },
      category: nullable('string'),
      description: nullable('string'),
      receipt_number: nullable('string'),
      invoice_reg_no: nullable('string'),
      notes: nullable('string'),
      // 2026-12-21〜 請求書・遠征費精算書・予納金・振込明細・返金の書類（K-39）。構造化出力の union 型を増やさないよう、
      // 文字列は空文字・配列は空で「記載なし」を表す（null を使わない）
      doc_type: { type: 'string', enum: DOC_TYPES },
      billing_stage: { type: 'string', enum: ['deposit', 'final', 'none'] },
      payment_status: { type: 'string', enum: ['paid', 'unpaid', 'unknown'] },
      issue_date: { type: 'string' },
      due_date: { type: 'string' },
      period_start: { type: 'string' },
      period_end: { type: 'string' },
      event_name: { type: 'string' },
      event_no: { type: 'string' },
      amounts: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: AMOUNT_KINDS }, amount: { type: 'number' } }, required: ['kind', 'amount'], additionalProperties: false } },
      breakdown: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, amount: { type: 'number' } }, required: ['item', 'amount'], additionalProperties: false } },
    },
    required: ['label', 'is_receipt', 'date', 'date_certain', 'time', 'total', 'currency', 'tax', 'tax_rate', 'payee', 'payment_method', 'category', 'description', 'receipt_number', 'invoice_reg_no', 'notes', 'doc_type', 'billing_stage', 'payment_status', 'issue_date', 'due_date', 'period_start', 'period_end', 'event_name', 'event_no', 'amounts', 'breakdown'],
    additionalProperties: false,
  };
  const RESULT_SCHEMA = {
    type: 'object',
    properties: { batch: nullable('string'), receipts: { type: 'array', items: RECEIPT_ITEM_SCHEMA } },
    required: ['batch', 'receipts'],
    additionalProperties: false,
  };

  /* カード利用明細（Claude API で読むとき。ChatGPT の回答と同じ形 → Fin.parseAiStatement でそのまま取り込める） */
  const STATEMENT_LINE_SCHEMA = {
    type: 'object',
    properties: {
      date: nullable('string'), post_date: nullable('string'), payee: { type: 'string' }, amount_jpy: nullable('number'), fee_jpy: nullable('number'),
      foreign_amount: nullable('number'), currency: nullable('string'), refund: { type: 'boolean' }, card_last4: nullable('string'),
    },
    required: ['date', 'post_date', 'payee', 'amount_jpy', 'fee_jpy', 'foreign_amount', 'currency', 'refund', 'card_last4'],
    additionalProperties: false,
  };
  const STATEMENT_SCHEMA = {
    type: 'object',
    properties: { card_last4: nullable('string'), lines: { type: 'array', items: STATEMENT_LINE_SCHEMA } },
    required: ['card_last4', 'lines'],
    additionalProperties: false,
  };

  /* スクリーンショット・領収書の混在の一括取り込み（2026-12-17〜）。1枚の画像から複数の決済を取り出す。
     doc_type: paper_receipt（紙の領収書）/ e_receipt（電子領収書・注文確認）/ payment_history（Alipay・WeChat Pay などの決済履歴）/ card_statement（カード利用明細）/ other */
  const SHOT_DOC_TYPES = ['paper_receipt', 'e_receipt', 'payment_history', 'card_statement', 'other'];
  const SHOT_ENTRY_SCHEMA = {
    type: 'object',
    properties: {
      date: nullable('string'), date_certain: { type: 'boolean' }, time: nullable('string'),
      payee: nullable('string'), payee_alt: { type: 'array', items: { type: 'string' } },
      amount: nullable('number'), currency: nullable('string'), amount_jpy: nullable('number'), fee_jpy: nullable('number'),
      fee: nullable('number'), discount: nullable('number'), post_date: nullable('string'), incoming: { type: 'boolean' },
      card_last4: nullable('string'), payment_method: { type: 'string', enum: ['cash', 'card', 'emoney', 'unknown'] }, service: nullable('string'),
      order_no: nullable('string'), refund: { type: 'boolean' }, category: nullable('string'), description: nullable('string'),
    },
    required: ['date', 'date_certain', 'time', 'payee', 'payee_alt', 'amount', 'currency', 'amount_jpy', 'fee_jpy', 'fee', 'discount', 'post_date', 'incoming', 'card_last4', 'payment_method', 'service', 'order_no', 'refund', 'category', 'description'],
    additionalProperties: false,
  };
  const SHOT_IMAGE_SCHEMA = {
    type: 'object',
    properties: { label: { type: 'string' }, doc_type: { type: 'string', enum: SHOT_DOC_TYPES }, service: nullable('string'), card_last4: nullable('string'), entries: { type: 'array', items: SHOT_ENTRY_SCHEMA } },
    required: ['label', 'doc_type', 'service', 'card_last4', 'entries'],
    additionalProperties: false,
  };
  const SHOTS_SCHEMA = {
    type: 'object',
    properties: { batch: nullable('string'), images: { type: 'array', items: SHOT_IMAGE_SCHEMA } },
    required: ['batch', 'images'],
    additionalProperties: false,
  };

  const clean = (a, n, len) => (Array.isArray(a) ? a : []).map(x => String(x == null ? '' : x).replace(/[\r\n"`]/g, ' ').trim().slice(0, len || 40)).filter(Boolean).slice(0, n || 60);

  /* 読み取りルール（API・ChatGPT 共通）。安全ルール（撮影日を利用日にしない／支払い方法を推測しない等）をAIにも課す */
  function rules(ctx) {
    const cats = clean(ctx.categories), methods = clean(ctx.methods), curs = clean(ctx.currencies, 40, 3);
    return [
      '領収書・レシートのほか、請求書・遠征費精算書・支払明細書・支払証明書・電子領収書・銀行振込の明細・返金の書類の画像を読み取り、経費登録用のデータにしてください。日本語・英語・中国語（簡体字・繁体字）などがあります。',
      '各画像の左上に番号（R1, R2 …）が書かれています。label にはその番号を入れ、画像1枚につき1件を返してください（1枚に複数の領収書が写っている場合も、主なもの1件）。',
      '',
      '書類の種類（doc_type）:',
      '- receipt＝領収書・レシート、e_receipt＝電子領収書・注文確認・メールの領収書、invoice＝請求書（予納金の請求書・遠征終了後の請求書を含む）、expense_report＝遠征費精算書・精算明細、payment_statement＝支払明細書・支払証明書、bank_transfer＝銀行振込の明細・振込の控え・振込完了の画面、refund＝返金の通知・返金明細、other＝経費と関係ない画像。',
      '- 請求書・精算書・振込明細・返金の書類も経費の書類です。is_receipt は true にしてください（false は経費と関係ない画像だけ）。',
      '- billing_stage: 予納金（前払い金・預り金・デポジット）の請求なら deposit、遠征・大会の終了後の最終的な請求・精算なら final、どちらでもなければ none。',
      '- payment_status: 書類に「領収済」「支払済」「入金を確認」「振込完了」などの記載があるか、領収書・振込明細・支払証明なら paid。請求書・精算書で支払済みの記載が無ければ unpaid（請求書を読み取っただけで支払済みと判断しない）。判断できなければ unknown。',
      '',
      '読み取りルール:',
      '- total: 実際に支払った最終的な合計金額（税込・サービス料込・チップ込）。請求書・精算書では「今回お支払いいただく金額」（請求金額。予納金を差し引いた後の追加請求額が書かれていればその額で、予納金をもう一度差し引かない）。返金の書類では返金額、振込明細では振込金額（振込手数料は含めない）。小計・税抜額・お預り・お釣り・ポイント・割引前の金額は使わない。合計の候補が複数ある場合は「合計 / 総計 / 合計金額 / 價稅合計 / 价税合计 / 實收 / 应收 / 總額 / TOTAL / Total TTC / Gesamt / Summe / Totale / À payer / Amount Due」などの最終的な支払額を選ぶ。数値のみ（桁区切りなし、小数点はピリオド）。',
      '- 欧州などの「28,50」「1.234,56」は小数点がカンマ（28.50、1234.56）。日本・中国・台湾・香港の「1,234」は桁区切り。',
      '- currency: ISO 4217 の3文字コード（JPY, USD, EUR, GBP, CHF, CNY, TWD, HKD, MOP, KRW, SGD など）。記号の読み方: 「¥」「円」は日本なら JPY、中国本土なら CNY（「元」「人民币」「RMB」）。「HK$」「港幣」「港元」→ HKD。「NT$」「新台幣」「元」（台湾）→ TWD。「MOP」「澳門元」→ MOP。「€」→ EUR、「£」→ GBP、「CHF」「Fr.」→ CHF。「$」だけの場合は店舗所在地（住所・電話番号の国番号・言語・税の種類）から判断する。判断できなければ null。',
      '- 店舗所在地の手がかり: 日本（消費税・T+13桁の登録番号・〒）、中国本土（发票・增值税・简体字・+86）、香港（繁体字＋英語・+852・九龍/香港島）、台湾（統一發票・統一編號・繁体字・+886）、欧州（VAT/TVA/MwSt/IVA・+33/+49/+39 など）。',
      '- date: 利用日を YYYY-MM-DD（西暦）で。和暦（令和7年＝2025年）・民國紀年（民國115年／115年＝2026年。民國年＋1911）は西暦に変換。香港・欧州・英国の「03/12/2026」は日/月/年、米国は月/日/年。日と月の順番が判断できない場合は date_certain を false。日付が印字されていなければ null。年が印字されておらず推定した場合は date_certain を false。読めない・自信がない場合も date_certain を false。',
      '- 請求書・精算書の date は、利用日（宿泊・移動・大会の日。遠征費は遠征期間の初日）が書かれている場合だけ。発行日・請求日・支払期限を date に入れない。振込明細・支払証明書の date は振込日・支払日。',
      '- issue_date: 書類の発行日・請求日（YYYY-MM-DD）。due_date: 支払期限・振込期限（YYYY-MM-DD）。書かれていなければ空文字 ""。',
      '- period_start / period_end: 遠征・大会・宿泊の期間（YYYY-MM-DD）。書かれていなければ空文字 ""。',
      '- event_name: 大会名・遠征名（書かれている表記のまま）。event_no: 大会番号（書かれていれば）。書かれていなければ空文字 ""。',
      '- amounts: 書類に書かれている金額を種類ごとに（total と同じ通貨の数値）。deposit＝予納金額（支払済みの予納金・差し引かれた予納金）、total_cost＝遠征費の総額、additional＝追加請求額（予納金を差し引いた後の請求額）、refund＝返金額、paid＝支払済み額・入金済み額、billed＝今回の請求額。書かれている金額だけを入れ、計算して埋めない。無ければ空の配列 []。',
      '- breakdown: 費用の内訳（航空券・宿泊費・参加費・交通費など）。item は書類の表記のまま、amount は数値。無ければ空の配列 []。',
      '- 撮影日や今日の日付で補完しないこと。',
      '- time: 利用時刻（24時間表記 HH:MM）。印字されていなければ null。',
      '- payee: 店名・会社名（請求書・精算書は発行元・請求元の団体名。振込明細は振込先。支店名は短く含めてよい）。領収書に印字されている表記のまま（翻訳しない）。中国語・英語の両方がある場合は短く分かりやすい方。住所・電話番号・「領収書」「發票」「Receipt」「Tax Invoice」などの見出しは含めない。',
      '- payment_method: 書類に支払い方法が印字されている場合のみ（請求書の「お振込先」の口座は支払い方法ではない。振込明細は unknown）。現金/CASH/お預り→cash、クレジット/VISA/Master/JCB/AMEX/カード→card、電子マネー/交通系IC/QR決済（PayPay, Alipay, WeChat Pay など）→emoney。書かれていなければ unknown（推測しない）。',
      '- tax: 消費税・VAT・GST などの税額（分かる場合のみ、total と同じ通貨の数値）。',
      '- tax_rate: 主な税率（%の数値。例: 10, 8, 20）。複数ある場合は金額の大きい方。分からなければ null。',
      '- category: 次の一覧から最も適切なものを1つ（一覧にない場合や判断できない場合は null）: ' + (cats.length ? cats.join(' / ') : '（一覧なし: null）'),
      '- description: 品目の要約（例: 「昼食」「タクシー」「ホテル2泊」）。20文字以内。',
      '- receipt_number: 領収書番号・レシート番号（あれば）。invoice_reg_no: 日本の適格請求書発行事業者登録番号（T+13桁、あれば）。',
      '- notes: 判読が難しかった点・不確かな点を短く（なければ null）。',
      '- 経費と関係ない画像は is_receipt を false、doc_type を other にし、他の項目は null / unknown / 空文字 / 空の配列。',
      '- 読めない項目は null にする。推測で埋めないこと。',
      methods.length ? '（参考: 利用者が使う支払い方法 ' + methods.join(' / ') + '）' : '',
      curs.length ? '（参考: よく使う通貨 ' + curs.join(' / ') + '）' : '',
    ].filter(x => x !== '').join('\n');
  }

  /* ChatGPT（半自動）用の指示文。回答をそのままアプリに貼り付けられるよう、JSONだけを出力させる */
  function chatgptPrompt(ctx) {
    const labels = clean(ctx.labels, 50, 8);
    return [
      '【経費アプリ用・領収書・請求書の読み取り】バッチID: ' + ctx.batchId + '（画像 ' + labels.length + ' 枚: ' + labels.join(', ') + '）',
      '',
      rules(ctx),
      '',
      '出力形式: 説明文は書かず、次の形の JSON を1つだけ、```json のコードブロックで出力してください。',
      '{"batch":"' + ctx.batchId + '","receipts":[{"label":"R1","image_batch":"' + ctx.batchId + '","is_receipt":true,"date":"2026-01-31","date_certain":true,"time":"12:35","total":1234,"currency":"JPY","tax":112,"tax_rate":10,"payee":"店名","payment_method":"cash","category":"食費","description":"昼食","receipt_number":null,"invoice_reg_no":null,"notes":null,"doc_type":"receipt","billing_stage":"none","payment_status":"paid","issue_date":"","due_date":"","period_start":"","period_end":"","event_name":"","event_no":"","amounts":[],"breakdown":[]}]}',
      '各画像の上部の白い帯に、番号（R1 など）とバッチID が印字されています。label には帯の番号を、image_batch には帯に印字されたバッチIDをそのまま入れてください（読めなければ null）。',
      '帯のバッチIDが ' + ctx.batchId + ' ではない画像は、読み取らずに結果から除いてください。',
      '画像の枚数分（' + labels.length + ' 件）を必ず返してください。',
    ].join('\n');
  }

  /* カード利用明細（PDF・スクリーンショット）の読み取り用の指示文（ChatGPT に画像と一緒に貼り付ける） */
  function statementPrompt(ctx) {
    const id = String(ctx.batchId || ''), card = String(ctx.card || '').slice(0, 40), text = String(ctx.text || '').trim();
    const nImg = ctx.text != null || ctx.pdf ? (ctx.pages || 0) : (ctx.pages || 1);
    const srcs = [nImg ? '画像 ' + nImg + ' 枚' : '', ctx.pdf ? 'PDF ' + ctx.pdf + ' 件' : '', text ? '明細のテキスト' : ''].filter(Boolean).join('・');
    const what = [nImg ? '添付したカード利用明細の画像' : '', ctx.pdf ? '添付したカード利用明細のPDF' : '', text ? '下の「明細のテキスト」' : ''].filter(Boolean).join('と');
    return [
      '【経費アプリ用・クレジットカード利用明細の読み取り】依頼ID: ' + id + (card ? '（カード: ' + card + '）' : '') + '（' + srcs + '）',
      '',
      what + 'から、利用1件ごとに次の項目を読み取ってください。',
    ].concat(STATEMENT_RULES, [
      '',
      '出力形式: 説明文は書かず、次の形の JSON を1つだけ、```json のコードブロックで出力してください。',
      '{"batch":"' + id + '","kind":"card_statement","card_last4":null,"lines":[{"date":"2026-11-05","post_date":null,"payee":"HOTEL PARIS OPERA","amount_jpy":24512,"fee_jpy":null,"foreign_amount":150.00,"currency":"EUR","refund":false,"card_last4":null}]}',
    ]).concat(text ? ['', '明細のテキスト（コピーした明細・PDF の文字。列は空白で区切られています）:', '```', text, '```'] : []).join('\n');
  }
  /* 明細の項目のルール（ChatGPT・API 共通） */
  const STATEMENT_RULES = [
      '- date: 利用日（YYYY-MM-DD）。年が書かれていない場合は明細の請求年月から判断する。判断できなければ null',
      '- post_date: 明細記載日・計上日・処理日が利用日と別に書かれていれば（YYYY-MM-DD）、なければ null',
      '- payee: 利用店名（明細の表記のまま。翻訳・言い換えをしない）',
      '- amount_jpy: 日本円での請求額（数値。カンマや円記号を付けない）。海外事務手数料が別の列なら含めない',
      '- fee_jpy: 海外事務手数料が別に書かれていればその円の金額、なければ null',
      '- foreign_amount と currency: 現地通貨の利用額と通貨コード（USD, EUR など）。外貨でなければ null',
      '- refund: 返品・取消・返金・マイナスの金額なら true（amount_jpy は正の数で書く）',
      '- card_last4: カード番号の下4桁が書かれていれば4桁の数字、なければ null（カード番号全体は書かない）',
      '合計・前回請求額・お支払い金額の合計・年会費の案内など、利用ではない行は含めないでください。読めない項目は推測せず null にしてください。',
  ];
  /* API（自動）用のカード利用明細の指示文。出力形式は JSON Schema で強制する。1回に送るのは明細の1ページ分か、明細のテキスト */
  function statementApiPrompt(ctx) {
    ctx = ctx || {};
    const card = String(ctx.card || '').replace(/[\r\n"`]/g, ' ').slice(0, 40), text = String(ctx.text || '').trim();
    const what = text ? '下の「明細のテキスト」' : '添付したクレジットカード利用明細の画像（明細の一部のページ・スクリーンショットのことがあります）';
    return ['経費アプリ用に、クレジットカード利用明細を読み取ってください。' + (card ? '（カード: ' + card + '）' : ''), '', what + 'から、利用1件ごとに次の項目を読み取ってください。']
      .concat(STATEMENT_RULES, ['画像の上端・下端で途中まで切れている行は、日付と金額の両方が読める場合だけ含めてください。card_last4（全体）は明細のどこかに下4桁があれば4桁の数字、なければ null。'])
      .concat(text ? ['', '明細のテキスト（コピーした明細・PDF の文字。列は空白で区切られています）:', '```', text, '```'] : []).join('\n');
  }

  /* 混在の一括取り込みの読み取りルール（API・ChatGPT 共通）。安全ルール（撮影日で補わない・支払い方法を推測しない・読めない値は null）は領収書と同じ */
  function shotRules(ctx) {
    ctx = ctx || {};
    const cats = clean(ctx.categories);
    return [
      '経費登録のために、領収書・決済履歴・カード利用明細の画像を読み取ってください。日本語・英語・中国語（簡体字・繁体字）が混ざっています。',
      '各画像の種類（doc_type）を判別してください: paper_receipt＝紙の領収書・レシートの写真、e_receipt＝電子領収書・注文確認・メールの領収書の画面、payment_history＝Alipay（支付宝）・WeChat Pay（微信支付）・PayPay などの決済サービスの支払い履歴・支払い完了の画面、card_statement＝クレジットカードの利用明細（カード会社のアプリ・サイト・PDF）、other＝それ以外（経費と関係ない画像）。',
      'service: 決済サービスの名前（alipay / wechat / paypay / unionpay / applepay など小文字の英字）。分からなければ null。card_last4: 画像に書かれたカード番号の下4桁（「****1234」「尾号1234」「末尾1234」など）。なければ null。カード番号全体は書かない。',
      '',
      'entries: 画像に写っている決済・利用を1件ずつすべて入れてください。1枚の画面に複数の決済（履歴の一覧・明細の複数行）があれば、すべて別々の entry にします。紙の領収書は通常1件。other の画像は entries を空にします。',
      '- date: 利用日（YYYY-MM-DD・西暦）。「今天」「昨天」「今日」などの相対表記や、年の無い日付で年を推定した場合は date_certain を false。撮影日や今日の日付で補わない。読めなければ null。',
      '- time: 利用時刻（24時間表記 HH:MM）。決済履歴の時刻は必ず入れる。なければ null。',
      '- payee: 店名・加盟店名を画像の表記のまま（翻訳しない）。決済履歴の「支付宝-」「财付通-」「ALIPAY*」などの決済サービスの接頭辞は除く。',
      '- payee_alt: 同じ店の別の言語・表記（中国語・英語・日本語・ローマ字・チェーンの正式名）。画像に書かれている別表記と、よく知られた別名（例: 星巴克 → Starbucks、麦当劳 → McDonald\'s、全家 → FamilyMart）を最大4つ。分からなければ空の配列。',
      '- amount: 実際に支払った金額（現地通貨、正の数、桁区切りなし・小数点はピリオド）。割引・クーポン・ポイント利用の後の金額で、手数料・サービス料を含む。currency: ISO 4217 の3文字（CNY, HKD, TWD, USD, EUR, JPY など）。「¥」「元」は中国の決済履歴・中国の店なら CNY。判断できなければ null。',
      '- amount_jpy: カード利用明細で日本円の請求額が書かれていればその数値（外貨の利用でも円の請求額）。海外事務手数料が別の列・別の行なら含めない（二重に数えないため）。それ以外は null。fee_jpy: 海外事務手数料が別に書かれていれば円の金額、なければ null。手数料だけの行は entries に入れず、元の利用の fee_jpy にする。',
      '- fee: amount に含まれる手数料・サービス料（服务费・手续费・Service charge など。amount と同じ通貨）。書かれていなければ null。discount: 割引・クーポン・ポイントで差し引かれた額（优惠・折扣・立减・红包・Discount など。amount と同じ通貨・正の数）。書かれていなければ null。',
      '- payment_method: 画像に書かれている場合のみ。現金→cash、クレジットカード（VISA・Master・JCB・AMEX・信用卡）→card、決済サービス・電子マネー→emoney。カード利用明細の行は card。書かれていなければ unknown（推測しない）。',
      '- order_no: 注文番号・取引番号・交易单号・商户单号・領収書番号（あれば。同じ決済が別の画像にも写っているかの判定に使う）。',
      '- refund: 返金・取消・退款・マイナスの金額なら true（amount は正の数で書く）。',
      '- incoming: 支払いではなく、お金を受け取った記録（送金の受け取り・收款・转账收入・红包の受け取り・立替の精算金の入金など。返金は refund）なら true、それ以外は false。',
      '- post_date: カード利用明細で利用日とは別に計上日（売上日・処理日・入帳日）が書かれていればその日付（YYYY-MM-DD）。なければ null。date は必ず利用日（交易日）にする。',
      '- category: 次の一覧から最も適切なものを1つ（判断できなければ null）: ' + (cats.length ? cats.join(' / ') : '（一覧なし: null）'),
      '- description: 品目の要約（20文字以内、なければ null）。',
      '合計・残高・ポイント・前回請求額・広告・「余额」などの利用ではない行は入れない。画面の上端・下端で切れている行は、日付（または時刻）と金額の両方が読める場合だけ入れる。読めない項目は null にし、推測で埋めないこと。',
    ].join('\n');
  }
  /* ChatGPT（半自動）用。バッチ番号は M で始まる（K＝領収書・S＝カード明細と区別して取り込み先を決める） */
  function shotsPrompt(ctx) {
    const labels = clean(ctx.labels, 50, 8);
    return [
      '【経費アプリ用・スクリーンショットと領収書のまとめ読み取り】バッチID: ' + ctx.batchId + '（画像 ' + labels.length + ' 枚: ' + labels.join(', ') + '）',
      '',
      shotRules(ctx),
      '',
      '各画像の上部の白い帯に、番号（R1 など）とバッチID が印字されています。label には帯の番号を、image_batch には帯に印字されたバッチIDをそのまま入れてください。帯のバッチIDが ' + ctx.batchId + ' ではない画像は結果から除いてください。',
      '出力形式: 説明文は書かず、次の形の JSON を1つだけ、```json のコードブロックで出力してください。画像の枚数分（' + labels.length + ' 件）の images を必ず返してください。',
      '{"batch":"' + ctx.batchId + '","kind":"shots","images":[{"label":"R1","image_batch":"' + ctx.batchId + '","doc_type":"payment_history","service":"alipay","card_last4":null,"entries":[{"date":"2026-11-05","date_certain":true,"time":"12:35","payee":"星巴克","payee_alt":["Starbucks"],"amount":38.00,"currency":"CNY","amount_jpy":null,"fee_jpy":null,"fee":null,"discount":null,"post_date":null,"incoming":false,"card_last4":null,"payment_method":"emoney","service":"alipay","order_no":null,"refund":false,"category":null,"description":"コーヒー"}]}]}',
    ].join('\n');
  }
  function shotsApiPrompt(ctx) {
    return shotRules(ctx) + '\n\n画像は ' + ((ctx && ctx.count) || 1) + ' 枚です。各画像の直前のテキストがその画像の番号（label）です。batch には null を入れてください。';
  }
  const isShotsObj = v => !!v && typeof v === 'object' && !Array.isArray(v) && (/^shots?$/i.test(String(v.kind || '')) || (!v.kind && /^M\d{6}-/i.test(String(v.batch || ''))) || (!v.kind && Array.isArray(v.images) && !Array.isArray(v.receipts) && !Array.isArray(v.lines)));
  /* 回答の1画像分を正規化する。不正な値は捨てる（金額・日付が読めない決済は除外して数を返す） */
  function normalizeShotImage(raw, ctx) {
    ctx = ctx || {};
    const r = raw && typeof raw === 'object' ? raw : {};
    const docType = SHOT_DOC_TYPES.includes(r.doc_type) ? r.doc_type : 'other';
    const l4 = v => { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : null; };
    const svc = v => { const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z]/g, ''); return !s ? null : /alipay|zhifubao/.test(s) ? 'alipay' : /wechat|weixin|tenpay|wxpay/.test(s) ? 'wechat' : s.slice(0, 20); };
    const imgSvc = svc(r.service), imgCard = l4(r.card_last4);
    const cats = Array.isArray(ctx.categories) ? ctx.categories : null;
    const entries = [], bad = [];
    const rawN = Array.isArray(r.entries) ? r.entries.length : 0;
    // 画像全体のカード番号は、カード明細と1件だけの画面にだけ当てはめる（決済履歴の一覧では一部の決済のカードのことがある）
    const imgCardFor = docType === 'card_statement' || rawN === 1 ? imgCard : null;
    (Array.isArray(r.entries) ? r.entries : []).forEach((e, i) => {
      if (!e || typeof e !== 'object') return;
      const amount = numOrNull(e.amount), jpy = numOrNull(e.amount_jpy), date = validDate(e.date, ctx.today);
      const amt = amount != null && Math.abs(amount) > 0 && Math.abs(amount) < 1e9 ? Math.round(Math.abs(amount) * 100) / 100 : null;
      const yen = jpy != null && Math.abs(jpy) > 0 && Math.abs(jpy) < 1e9 ? Math.round(Math.abs(jpy)) : null;
      if (!date || (amt == null && yen == null)) { bad.push(i); return; }
      let cur = typeof e.currency === 'string' && /^[A-Za-z]{3}$/.test(e.currency.trim()) ? e.currency.trim().toUpperCase() : null;
      const payee = str(e.payee, 60);
      const alts = (Array.isArray(e.payee_alt) ? e.payee_alt : []).map(x => str(x, 60)).filter(x => x && x !== payee).filter((x, j, a) => a.indexOf(x) === j).slice(0, 4);
      const time = typeof e.time === 'string' && /^([01]?\d|2[0-3]):[0-5]\d/.test(e.time.trim()) ? e.time.trim().slice(0, 5).padStart(5, '0') : null;
      const o = { date, dateConfident: e.date_certain === true, time, payee, alts, amount: amt != null ? amt : yen, cur: amt != null ? cur : 'JPY',
        jpy: docType === 'card_statement' ? (yen != null ? yen : (cur === 'JPY' && amt != null ? Math.round(amt) : null)) : null,
        fee: numOrNull(e.fee_jpy) > 0 ? Math.round(numOrNull(e.fee_jpy)) : null,
        feeLocal: numOrNull(e.fee) > 0 && numOrNull(e.fee) < 1e9 ? Math.round(numOrNull(e.fee) * 100) / 100 : null,
        disc: numOrNull(e.discount) != null && Math.abs(numOrNull(e.discount)) > 0 && Math.abs(numOrNull(e.discount)) < 1e9 ? Math.round(Math.abs(numOrNull(e.discount)) * 100) / 100 : null,
        card4: l4(e.card_last4) || imgCardFor, method: ['cash', 'card', 'emoney'].includes(e.payment_method) ? e.payment_method : null,
        postDate: validDate(e.post_date, ctx.today) || null, incoming: e.incoming === true && e.refund !== true,
        service: svc(e.service) || imgSvc, orderNo: str(e.order_no, 40), refund: e.refund === true,
        cat: e.category && (!cats || cats.includes(e.category)) ? String(e.category) : null, desc: str(e.description, 30) };
      if (docType === 'card_statement' && o.jpy == null && o.cur && o.cur !== 'JPY') { /* 円の請求額が無い外貨の行（未確定の利用など）: 外貨のまま */ }
      entries.push(o);
    });
    return { label: normLabel(r.label), docType, service: imgSvc, card4: imgCard, entries, bad: bad.length };
  }
  /* 回答全体を検証。labels（このバッチの番号）に無い番号・重複は無視する */
  function parseShots(textOrObj, ctx) {
    ctx = ctx || {};
    const obj = typeof textOrObj === 'string' ? extractAny(textOrObj) : textOrObj;
    const list = obj && (Array.isArray(obj.images) ? obj.images : Array.isArray(obj) ? obj : null);
    if (!list) return { ok: false, error: '読み取り結果（JSON の images）が見つかりませんでした。ChatGPT の回答全体をコピーしたか確認してください。' };
    const allowed = ctx.labels ? new Set(ctx.labels.map(normLabel)) : null, seen = new Set(), images = [];
    list.forEach((raw, i) => {
      const im = normalizeShotImage(raw, ctx);
      if (!im.label && ctx.labels && list.length === ctx.labels.length) im.label = normLabel(ctx.labels[i]);
      if (!im.label || seen.has(im.label) || (allowed && !allowed.has(im.label))) return;
      im.imageBatch = raw && typeof raw.image_batch === 'string' ? raw.image_batch.trim().toUpperCase() : null;
      seen.add(im.label); images.push(im);
    });
    const missing = ctx.labels ? ctx.labels.map(normLabel).filter(l => !seen.has(l)) : [];
    return { ok: images.length > 0, batch: obj && typeof obj.batch === 'string' ? obj.batch : null, images, missing, error: images.length ? null : '読み取り結果に、このバッチの画像の番号が含まれていませんでした。' };
  }

  /* 明細のテキストを API の1回分（3万文字まで）ずつ、行の区切りで分ける */
  const STMT_TEXT_CHUNK = 30000;
  function splitStatementText(text) {
    const out = []; let cur = '';
    for (const line of String(text || '').split('\n')) {
      if (cur && cur.length + line.length + 1 > STMT_TEXT_CHUNK) { out.push(cur); cur = ''; }
      cur += (cur ? '\n' : '') + line.slice(0, STMT_TEXT_CHUNK);
    }
    if (cur.trim()) out.push(cur);
    return out;
  }
  /* スクロールして撮ったスクリーンショットでは、前のページの最後と次のページの最初に同じ行が写る。その重なりだけを除く */
  const stmtKey = l => [l.date || '', Math.round(Math.abs(Number(l.amount_jpy) || 0)), String(l.payee || '').replace(/\s+/g, '').toUpperCase(), l.refund ? 'R' : ''].join('|');
  function mergeStatementPages(pages) {
    const lines = []; let overlap = 0;
    pages.forEach((pg, i) => {
      let k = 0;
      if (i > 0 && pages[i - 1].length) {
        const prev = pages[i - 1].map(stmtKey), cur = pg.map(stmtKey);
        for (let n = Math.min(prev.length, cur.length); n > 0; n--) if (prev.slice(prev.length - n).join('\n') === cur.slice(0, n).join('\n')) { k = n; break; }
      }
      overlap += k; lines.push(...pg.slice(k));
    });
    return { lines, overlap };
  }
  /* API（自動）用の指示文。出力形式は JSON Schema（構造化出力）で強制するので、ここではルールのみ */
  function apiPrompt(ctx) {
    return rules(ctx) + '\n\n画像は ' + (ctx.count || 0) + ' 枚です。各画像の直前のテキストがその画像の番号（label）です。batch には null を入れてください。';
  }

  /* 回答の種類を判定する。kind（receipts / card_statement）→ batch の接頭辞（K＝領収書・S＝カード利用明細）→ 中身の形（receipts / lines）の順。
     どちらの取り込み画面に貼り付けても、正しい処理へ回すために使う */
  const isStatementObj = v => !!v && typeof v === 'object' && !Array.isArray(v) && (/^card[_ ]?statement$/i.test(String(v.kind || '')) || (!v.kind && /^S\d{6}-/i.test(String(v.batch || ''))) || (!v.kind && !v.batch && Array.isArray(v.lines) && !Array.isArray(v.receipts)));
  function classifyAnswer(text) {
    const v = extractAny(text);
    if (!v) return { type: 'unknown', obj: null, batch: null };
    if (isShotsObj(v)) return { type: 'shots', obj: v, batch: v.batch || null };
    if (isStatementObj(v)) return { type: 'statement', obj: v, batch: v.batch || null };
    if (Array.isArray(v) || Array.isArray(v.receipts) || Array.isArray(v.items) || /^receipts?$/i.test(String(v.kind || '')) || /^K\d{6}-/i.test(String(v.batch || '')) || v.label || v.total != null) return { type: 'receipt', obj: v, batch: (!Array.isArray(v) && v.batch) || null };
    return { type: 'unknown', obj: v, batch: v.batch || null };
  }

  /* AIの回答テキストから JSON を取り出す（コードブロック・前後の説明文・配列だけの回答にも対応） */
  function extractJson(text) {
    const s = String(text || '').trim();
    const tries = [];
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) tries.push(fence[1]);
    tries.push(s);
    const o1 = s.indexOf('{'), o2 = s.lastIndexOf('}');
    if (o1 >= 0 && o2 > o1) tries.push(s.slice(o1, o2 + 1));
    const a1 = s.indexOf('['), a2 = s.lastIndexOf(']');
    if (a1 >= 0 && a2 > a1) tries.push(s.slice(a1, a2 + 1));
    for (const t of tries) {
      try {
        const v = JSON.parse(t.replace(/[“”]/g, '"').replace(/,\s*([}\]])/g, '$1'));
        if (Array.isArray(v)) return { batch: null, receipts: v };
        if (v && typeof v === 'object') {
          // カード利用明細の回答は領収書として読まない（中の lines の配列を領収書と誤認して、バッチ番号が無いと判定していた）
          if (isStatementObj(v) || isShotsObj(v)) return null;
          if (Array.isArray(v.receipts)) return v;
          if (Array.isArray(v.items)) return { batch: v.batch || null, receipts: v.items };
          if (v.label || v.total != null) return { batch: v.batch || null, receipts: [v] };
        }
      } catch (e) { /* 次の候補を試す */ }
    }
    return null;
  }

  /* カード明細の回答用: 説明文やコードブロックに囲まれていても、最初に読める JSON（オブジェクトか配列）をそのまま返す */
  function extractAny(text) {
    const s = String(text || '').trim(), tries = [];
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i); if (fence) tries.push(fence[1]);
    tries.push(s);
    const o1 = s.indexOf('{'), o2 = s.lastIndexOf('}'); if (o1 >= 0 && o2 > o1) tries.push(s.slice(o1, o2 + 1));
    const a1 = s.indexOf('['), a2 = s.lastIndexOf(']'); if (a1 >= 0 && a2 > a1) tries.push(s.slice(a1, a2 + 1));
    for (const t of tries) { try { const v = JSON.parse(t.replace(/[“”]/g, '"').replace(/,\s*([}\]])/g, '$1')); if (v && typeof v === 'object') return v; } catch (e) { /* 次の候補 */ } }
    return null;
  }

  const normLabel = l => { const m = String(l == null ? '' : l).toUpperCase().match(/R?\s*#?\s*(\d{1,3})/); return m ? 'R' + Number(m[1]) : null; };
  function validDate(s, todayStr) {
    if (typeof s !== 'string') return null;
    const m = s.trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    const iso = y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    if (y < 2000) return null;
    if (todayStr && iso > addDays(todayStr, 2)) return null; // 未来日はあり得ない（時差を考慮して2日まで許容）
    return iso;
  }
  function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  /* 数値に変換。文字列の「28,50」「1.234,56」は小数点がカンマ（欧州式）として読む。「1,234」は桁区切り */
  const numOrNull = v => {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let t = String(v).replace(/[^\d.,\-]/g, '');
    if (/^-?\d{1,3}(\.\d{3})+,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
    else t = t.replace(/,/g, '');
    const n = Number(t); return t !== '' && isFinite(n) ? n : null;
  };
  const str = (v, n) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim().slice(0, n || 60) || null);

  /* AIの1件分 → アプリの読み取り結果（rc.ocr.fields と同じ形）。不正・不確かな値は捨てて「要確認」にする */
  function normalizeItem(raw, ctx) {
    ctx = ctx || {};
    const r = raw && typeof raw === 'object' ? raw : {};
    const f = {};
    const issues = [];
    const total = numOrNull(r.total);
    if (total != null && total > 0 && total < 1e9) f.amount = Math.round(total * 100) / 100; else if (r.total != null) issues.push('金額');
    const cur = typeof r.currency === 'string' && /^[A-Za-z]{3}$/.test(r.currency.trim()) ? r.currency.trim().toUpperCase() : null;
    if (cur) f.cur = cur;
    const date = validDate(r.date, ctx.today);
    if (date) { f.date = date; f.dateConfident = r.date_certain === true; } else if (r.date) issues.push('日付');
    if (typeof r.time === 'string' && /^([01]?\d|2[0-3]):[0-5]\d/.test(r.time.trim())) f.time = r.time.trim().slice(0, 5).padStart(5, '0');
    const rate = numOrNull(r.tax_rate);
    if (rate != null && rate >= 0 && rate <= 30) f.taxRate = rate;
    const tax = numOrNull(r.tax);
    if (tax != null && tax >= 0 && (f.amount == null || tax < f.amount)) f.tax = tax;
    const payee = str(r.payee, 40);
    if (payee) f.payee = payee;
    if (['cash', 'card', 'emoney'].includes(r.payment_method)) f.method = r.payment_method;
    const cats = Array.isArray(ctx.categories) ? ctx.categories : null;
    if (r.category && (!cats || cats.includes(r.category))) f.cat = String(r.category);
    const desc = str(r.description, 30);
    if (desc) f.desc = desc;
    const no = str(r.receipt_number, 20);
    if (no) f.number = no;
    const reg = typeof r.invoice_reg_no === 'string' ? r.invoice_reg_no.replace(/\s/g, '').toUpperCase() : '';
    if (/^T\d{13}$/.test(reg)) f.regNo = reg;
    // 請求書・精算書・振込明細・返金の書類（2026-12-21〜）。書かれていない項目は入れない（推測で埋めない）
    if (DOC_TYPES.includes(r.doc_type) && r.doc_type !== 'receipt') f.docType = r.doc_type;
    if (r.billing_stage === 'deposit' || r.billing_stage === 'final') f.stage = r.billing_stage;
    // 請求書・精算書は、支払済みの記載が無い限り「未払い」として扱う（読み取っただけで支払済みにしない）
    const pay = ['paid', 'unpaid', 'unknown'].includes(r.payment_status) ? r.payment_status : null;
    if (BILL_DOCS.includes(f.docType)) f.paid = pay === 'paid' ? 'paid' : pay === 'unknown' ? 'unknown' : 'unpaid';
    else if (pay && f.docType) f.paid = pay;
    const d2 = (v, future) => validDate(v, future ? null : ctx.today);
    const iss = d2(r.issue_date), due = d2(r.due_date, true), ps = d2(r.period_start, true), pe = d2(r.period_end, true);
    if (iss) f.issueDate = iss;
    if (due) f.dueDate = due;
    if (ps) f.periodFrom = ps;
    if (pe && (!ps || pe >= ps)) f.periodTo = pe;
    const ev = str(r.event_name, 60), evNo = str(r.event_no, 30);
    if (ev) f.event = ev;
    if (evNo) f.eventNo = evNo;
    const amounts = {};
    for (const a of Array.isArray(r.amounts) ? r.amounts : []) {
      const v = a && numOrNull(a.amount);
      if (a && AMOUNT_KINDS.includes(a.kind) && v != null && v > 0 && v < 1e9 && amounts[a.kind] == null) amounts[a.kind] = Math.round(v * 100) / 100;
    }
    if (Object.keys(amounts).length) f.amounts = amounts;
    const bd = (Array.isArray(r.breakdown) ? r.breakdown : []).map(x => ({ item: str(x && x.item, 40), amount: numOrNull(x && x.amount) }))
      .filter(x => x.item && x.amount != null && Math.abs(x.amount) < 1e9).slice(0, 30).map(x => ({ item: x.item, amount: Math.round(x.amount * 100) / 100 }));
    if (bd.length) f.breakdown = bd;
    // 請求書を読み取っただけで支払い方法を決めない（支払済みの記載がある場合だけ、本文の支払い方法を使う）
    if (BILL_DOCS.includes(f.docType) && f.paid !== 'paid') delete f.method;
    const notes = str(r.notes, 120);
    return { label: normLabel(r.label), isReceipt: r.is_receipt !== false && r.doc_type !== 'other', fields: f, notes, issues };
  }
  /* 読み取りに失敗した結果か（経費の書類と判定されなかった、または金額・利用日・支払先・発行日がどれも読めなかった）。
     失敗した結果は「取り込み済み」に数えず、修正された回答の取り込みや再読み取りを受け付ける */
  function isFailed(isReceipt, f) {
    f = f || {};
    return isReceipt === false || (f.amount == null && !f.payee && !f.date && !f.issueDate);
  }

  /* 回答全体を検証。labels（このバッチの番号一覧）に無い番号・重複は無視する */
  function parseResult(textOrObj, ctx) {
    ctx = ctx || {};
    const obj = typeof textOrObj === 'string' ? extractJson(textOrObj) : textOrObj;
    if (!obj || !Array.isArray(obj.receipts)) return { ok: false, error: '読み取り結果（JSON）が見つかりませんでした。ChatGPT の回答全体をコピーしたか確認してください。' };
    const allowed = ctx.labels ? new Set(ctx.labels.map(normLabel)) : null;
    const seen = new Set(), items = [];
    obj.receipts.forEach((raw, i) => {
      const it = normalizeItem(raw, ctx);
      if (!it.label && ctx.labels && obj.receipts.length === ctx.labels.length) it.label = normLabel(ctx.labels[i]); // 番号が無い場合は順番で対応づける
      if (!it.label || seen.has(it.label) || (allowed && !allowed.has(it.label))) return;
      seen.add(it.label); items.push(it);
    });
    const missing = ctx.labels ? ctx.labels.map(normLabel).filter(l => !seen.has(l)) : [];
    return { ok: items.length > 0, batch: typeof obj.batch === 'string' ? obj.batch : null, items, missing, error: items.length ? null : '読み取り結果に、このバッチの領収書番号が含まれていませんでした。' };
  }

  /* ---- 費用の目安（API） ----
     2026-12 時点の Claude API 料金（100万トークンあたりUSD）。料金改定時はここと worker の料金計算（同じ表を使用）を確認する。
     1枚あたりのトークン数（2026-12-02 実測ベースの見積もり）:
       画像: 長辺1600pxに縮小。⌈幅/28⌉×⌈高さ/28⌉ → 一般的なレシート 1200×1600 ＝ 2,494、最大（正方形1600）＝ 3,364
       指示文 約1,650（2026-12-03 に香港・中国・台湾・欧州の通貨・日付の規則を追加）、出力形式（JSON Schema）と構造化出力の付帯分 約750
       2026-12-21: 請求書・精算書・予納金・振込明細・返金の書類の規則と項目を追加（指示文 約+1,300・出力形式 約+300・出力 約+100）
       出力: 読み取り結果のJSON 約250 ＋ 思考（effort: low）0〜1,000程度
     → 標準: 入力 約6,500・出力 約600 ／ 多めの見積もり: 入力 約7,400・出力 約1,300 */
  const PRICES = {
    'claude-haiku-5-5': { name: 'Claude Haiku 5.5', in: 0.10, out: 0.50 },
    'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', in: 2.00, out: 10.00 },
    'claude-opus-5-5': { name: 'Claude Opus 5.5', in: 4.00, out: 20.00 },
  };
  const PER_RECEIPT_TOKENS = { in: 6500, out: 600 };
  const PER_RECEIPT_TOKENS_HIGH = { in: 7400, out: 1300 };
  const USD_JPY = 150; // 円換算の前提（目安）
  function estimate(model) {
    const p = PRICES[model];
    if (!p) return null;
    const cost = t => (t.in * p.in + t.out * p.out) / 1e6;
    const usd = cost(PER_RECEIPT_TOKENS), high = cost(PER_RECEIPT_TOKENS_HIGH);
    const row = n => ({ count: n, usd: usd * n, jpy: Math.round(usd * n * USD_JPY), usdHigh: high * n, jpyHigh: Math.round(high * n * USD_JPY) });
    return { model, name: p.name, perReceiptUsd: usd, perReceiptJpy: usd * USD_JPY, perReceiptUsdHigh: high, perReceiptJpyHigh: high * USD_JPY, monthly: [100, 300, 500].map(row), usdJpy: USD_JPY, receiptsPerDollar: Math.floor(1 / high) };
  }

  return { FORMAT_VERSION, DOC_TYPES, BILL_DOCS, AMOUNT_KINDS, isFailed, RESULT_SCHEMA, RECEIPT_ITEM_SCHEMA, STATEMENT_SCHEMA, SHOTS_SCHEMA, SHOT_DOC_TYPES, shotRules, shotsPrompt, shotsApiPrompt, parseShots, normalizeShotImage, rules, chatgptPrompt, statementPrompt, statementApiPrompt, splitStatementText, mergeStatementPages, apiPrompt, extractJson, extractAny, classifyAnswer, parseResult, normalizeItem, normLabel, validDate, estimate, PRICES, PER_RECEIPT_TOKENS, PER_RECEIPT_TOKENS_HIGH, USD_JPY };
})();
if (typeof module !== 'undefined') module.exports = AiPrompt;
