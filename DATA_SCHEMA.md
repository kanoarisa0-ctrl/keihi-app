# データ構造（DATA_SCHEMA）— MY FINANCE

**対象**: v2.4.0（`js/core.js` APP_VERSION）／IndexedDB `keihi-app` version 3／設定 `schema` 1
**作成日**: 2026年12月2日（コードを読んで作成。実データは見ていない）
**目的**: 過去の会話や利用者の実データを見られない開発者が、**利用者の既存データを壊さず・失わずに** コードを変更できるようにする。

> 記載した項目はすべてコード上で確認したもの。コードから推測しただけのものには **（推定）** と付けた。
> 該当コードの場所は `ファイル名:関数名` で示す。コードと食い違ったら **コードが正**。この資料を直すこと。

---

## 1. 保存場所の全体像

### 1-1. コードと実データの分離（最重要）

| | 置き場所 | 中身 |
|---|---|---|
| **コード** | GitHub（公開リポジトリ）→ GitHub Pages `https://kanoarisa0-ctrl.github.io/keihi-app/` | HTML/CSS/JS・同梱ライブラリ。利用者のデータは一切含まない |
| **実データ** | **利用者の端末のブラウザ内だけ**（iPhone Safari／Mac。オリジン `https://kanoarisa0-ctrl.github.io`） | 取引・領収書の画像・設定など |

- 実データは GitHub にも、この開発環境にも **存在しない**。開発者は実データを見たり直したりできない。だからこそ「どんな古い形のデータが来ても読める」コードにする必要がある。
- オリジン＋パスが変わると別の保存場所になり、既存データが見えなくなる（CLAUDE.md「データを失わないための絶対ルール」1）。
- プレビュー版（本番ホスト・localhost 以外で開いた場合。`js/core.js` `IS_PREVIEW`）は本番とオリジンが違うので保存場所も別。IndexedDB が開けない環境ではメモリ上に保存（`js/db.js` `useMemory`）、localStorage が使えなければメモリ代替（`js/core.js` 冒頭）。本番データには触れない。

### 1-2. 保存先の一覧

| 保存先 | 何を保存 | 消えるとどうなるか | 担当コード |
|---|---|---|---|
| **IndexedDB `keihi-app`（version 3）** | 取引・領収書・画像・遠征等・設定・スナップショット・同期の送信待ち | **データ消失**（正本） | `js/db.js`, `js/store.js` |
| **localStorage**（`kh_*`） | 端末ごとの設定・下書き・キャッシュ・同期/AIのログイン情報 | 一部設定・ログイン状態が戻る。取引データは無事 | 各モジュール（§7） |
| **Cache Storage**（`keihi-app-*` / `keihi-vendor-v1` / `keihi-dynamic-v1`、旧 `v*:static|dynamic`） | アプリのファイル・OCR言語データ | 次回オンライン時に取り直すだけ（データは無事） | `service-worker.js` |
| **Supabase（任意）** | 同期用の写し（`records` テーブル、Storage バケット `receipts`） | 端末側が正本なので端末データは無事 | `js/cloud.js`, `docs/supabase/schema.sql` |
| **AI中継サーバー（任意、Cloudflare Workers）** | 認証情報（パスキー公開鍵）・セッション・利用額の記録（Durable Object の `state` 1件）。**領収書画像・取引は保存しない**（その場でAIに渡して結果を返すだけ） | 再ログインが必要になるだけ | `worker/src/guard.js`, `worker/src/index.js` |

- IndexedDB が常に正本。同期・AI・通信が無くても端末内だけで全機能が動く（`js/store.js` `init` は通信を待たない）。
- 起動時に `navigator.storage.persist()` を要求（ブラウザの自動削除対策。`js/store.js` `requestPersistence`）。
- Service Worker が消してよいのは Cache Storage の **このアプリのキャッシュだけ**。IndexedDB・localStorage には触れない。

---

## 2. IndexedDB のストア

定義は `js/db.js` の `STORES`。起動時に `tx`・`rc`・`misc` は **全件をメモリ（`Store.st.tx/rc/misc` の Map）に読み込む**。`images`・`snaps`・`syncQueue` は必要時に直接読む。

| ストア | キー | 中身 | 件数の目安 |
|---|---|---|---|
| `misc` | `keyPath: 'id'` | 設定（`id:'settings'`）・遠征・プロジェクト・支援者・チケット使用・精算申請・取り込み記録・同期の競合コピー等。`_t` で種類を判別（§5） | 数十〜数百（推定） |
| `tx` | `keyPath: 'id'` | 取引（支出・収入）（§3） | 年に数百〜数千（推定）。性能テストは5,000件で確認（`test/perf-e2e`） |
| `rc` | `keyPath: 'id'` | 領収書のメタデータ（§4） | 数百〜2,000件（性能テストは2,000件） |
| `images` | `keyPath: 'id'` | 領収書の画像/PDF本体（Blob）と一覧用の縮小画像（§4-2） | rc とほぼ同数＋縮小画像 |
| `snaps` | `keyPath: 'id'` | 日次スナップショット。`id = <kh_user_id>:<YYYY-MM-DD>`、`data` = `Store.exportAll()` の JSON 文字列（**画像は含まない**）。同じ利用者IDで新しい14件を残し古いものを削除（`js/store.js` `dailySnapshot`） | 最大14件／利用者ID |
| `syncQueue` | `keyPath: 'id', autoIncrement: true`（実際は文字列キーを明示して保存） | 同期の送信待ち。`{id:'種類:ID', kind, rid, seq, purge}`（§9）。取引などの本体と1つの処理で保存する（`DB.putAll`、2026-12-30）。同期の設定を消した後も、一度同期したデータの変更は記録する（2026-12-22）。同期未設定なら空 | 未送信の件数分 |

---

## 3. 取引（`tx`）

### 3-1. 作成・保存の流れ
- 入力フォーム: `js/forms.js` `openTxForm` → `save()`。初期値は `txDefaults(kind)`。
- 保存は必ず `Store.put('tx', o)`（`js/store.js`）。ここで `created`（無ければ今）と `updated`（常に今）を付け、既存の取引なら `Fin.withHist` で `hist` を追記する。
- 他の作成経路: AI一括登録（`js/ai.js` 一括登録）、Excel/CSV取り込み（`js/io.js` `buildRows`/`commitImport`）、カード明細から新規登録（`js/finance.js` `buildApply`）、支援者と連動する収入（`js/views2.js` `syncSupportIncome`）、プレビューのサンプル（`js/preview.js`）。
- **経路によって付く項目が違う**。どの項目も「無いことがある」前提で読むこと（例: 古いデータには `src` が無い）。

### 3-2. 共通項目（支出・収入）

| 項目 | 型 | 意味 | 取りうる値・備考 | 必須 |
|---|---|---|---|---|
| `id` | string | 一意ID | `uid('t')` = `t` + 西暦下2桁 + `_` + 時刻36進 + 乱数。取り込み等では末尾に連番・`c<n>` が付く | ✅ |
| `kind` | string | 種別 | `'exp'`（支出）/ `'inc'`（収入） | ✅ |
| `date` | string | 利用日・発生日 | `YYYY-MM-DD`。フォームでは空だと保存不可。領収書起点の新規では自動で埋めない（撮影日を利用日にしない） | ✅（フォーム） |
| `amount` | number | 金額（取引通貨） | > 0（フォーム検証） | ✅ |
| `cur` | string | 通貨 | `'JPY'` / 3文字の通貨コード | ✅ |
| `rate` | number | 1通貨あたりの円レート | JPY は 1。外貨でレート不明なら 0 | ✅ |
| `jpy` | number | 円換算額（整数） | JPY は amount。レート不明なら 0 | ✅ |
| `rateMissing` | true / 無し | 為替レート未確定 | `true` のときだけ存在（`undefined` で保存＝項目なし） | 任意 |
| `fxSource` | object / 無し | レートの取得元 | 下表参照。JPY では削除される | 任意 |
| `payee` | string | 支払先（支出）／支払元（収入） | 自由文字列。**個人名が入りうる** | 任意 |
| `desc` | string | 内容 | | 任意 |
| `cat` | string | カテゴリー名 | 設定 `expCats`/`incCats` の `name`。名前変更時は該当取引の `cat` も書き換える（`js/views2.js` `renameCats`）。空文字＝未分類 | 任意 |
| `tripId` | string / null | 遠征・大会（misc `_t:'trip'`）のID | | 任意 |
| `projId` | string / null | プロジェクト（misc `_t:'proj'`）のID | | 任意 |
| `scope` | string / 無し | 管理区分（取引ごとの上書き） | 設定 `scopes` の値。無ければプロジェクトの `scope` に従う。`'個人'` 以外は個人収支から除外（`Calc.isPersonal`） | 任意 |
| `tax` | string | 確定申告上の扱い | `'review'`（要確認・既定）/ `'target'`（申告対象）/ `'exclude'`（対象外）。`TAX`（core.js） | 実質必須（無ければ review 扱い） |
| `memo` | string | メモ | | 任意 |
| `receiptIds` | string[] | 紐付く領収書（rc）のID | 空配列可 | 実質必須（無ければ空扱い） |
| `src` | string / 無し | 登録元 | `'manual'` / `'receipt'`（フォーム・領収書あり）/ `'receipt-ai'`（AI一括登録）/ `'import'`（Excel/CSV）/ `'card-import'`（カード明細から新規）/ `'supporter'`（支援者連動の収入）/ `'sample'`（プレビュー）。編集時は既存値を保持。古いデータには無い | 任意 |
| `srcRef` | string / null | 登録元の補足 | AI一括登録で `rc.ai.via`（`'claude'`/`'chatgpt'` 等） | 任意 |
| `importId` | string | 取り込みの単位 | misc `_t:'imp'` または `_t:'cardimp'` のID（取り消し用） | 任意 |
| `time` | string | 時刻 `HH:MM` | 領収書の読み取り結果から（新規時のみ） | 任意 |
| `taxRate` | number | 消費税率（%） | 読み取り結果から | 任意 |
| `taxAmt` | number | 領収書記載の税額 | AI一括登録のみ設定。※`Calc.taxAmt()`（経費算入額の計算関数）とは **別物** | 任意 |
| `hist` | array | 確定申告に関わる項目の修正履歴 | §3-5 | 任意 |
| `created` / `updated` | string | 作成・更新日時（ISO 8601, UTC） | `Store.put` が付与。同期・復元で「新しい方」の判定に使う | ✅（自動） |
| `del` | string / 無し | 論理削除日時 | あればごみ箱。復元で項目ごと削除（`Store.restore`） | 任意 |
| `_sync` | object | 同期の管理情報 | §9 | 任意（同期利用時のみ） |

**`fxSource` の形（確認できたもの）**

| 経路 | 形 |
|---|---|
| フォームで自動取得 | `{ rate, src:'frankfurter.app (ECB)', asOf, provisional, at }`（`js/forms.js` `lastFx`） |
| フォームで手入力・請求額から計算 | `{ src:'手入力・カード請求額', at }` |
| AI一括登録 | `{ src:'frankfurter.app (ECB)', asOf, provisional, at }` または `{ src:'前回の入力値', provisional:true, at }` |
| 一覧の一括操作で取得（v2.9.0） | `{ src:'frankfurter.app (ECB)', asOf, at }` または、取得できないときの `{ src:'端末の直近のレート', asOf, provisional:true, at }`（レート未確定のものだけ。`BulkOps.withRate`） |
| 確定請求額の反映 | `{ src:'カード確定請求額', at, prev?:{ rate, jpy, src } }`（`Fin.withBilled`。暫定値を `prev` に残す） |

### 3-3. 支出（`kind:'exp'`）だけの項目

| 項目 | 型 | 意味 | 取りうる値 |
|---|---|---|---|
| `method` | string | 支払方法 | 設定 `methods` の値。空文字可（推測で入れない）。カード判定は `/カード|クレジット/` または `card` があること（v2.8.0） |
| `card` | string / 無し | 利用したカード（v2.8.0） | `settings.cards[].id`。カード番号は持たない |
| `fee` | number / 無し | 海外事務手数料（円、v2.8.0） | カード明細に別の列で書かれていた分。`billed` はこれを含む |
| `refunds` / `refundJpy` | array / number（無し可） | 返金・取消（v2.8.0） | `refunds:[{date, jpy, at, imp, line}]`（2026-12-17〜 まとめ取り込みの返金も同じ形。`imp` はまとめ取り込みの ID `M…`）、`refundJpy` はその合計。`Calc.eff` から差し引く（元の `amount`・`billed` は変えない） |
| `payStatus` | string / 無し | 支払状況（2026-12-21、K-40） | `'unpaid'`（未払いの請求）/ `'paid'`。**無ければ支払済み**（既存の支出は書き換えない）。請求書・精算書を読み取って登録した支出は `'unpaid'`（読み取りだけでは支払済みにしない）。振込明細・支払証明・カード明細の照合・手動で `'paid'`。`Calc.isUnpaidExp`。実際の支出の集計（`Calc.summary`・`monthly`・`byCategory`）には含めず、遠征の集計（`tripSummary`）には含める |
| `dueDate` / `paidDate` / `paidVia` | string / 無し | 支払期限・実際の支払日・支払った方法の記録（2026-12-21、K-40） | 収入の入金予定日・入金日と同じ項目名。`paidVia`: `'transfer'`（振込明細）/ `'card'`（カード明細の照合）/ `'manual'`。カード明細の照合を解除すると元に戻る（`Fin.revert` の対象キーに追加） |
| `bookDate` | string / 無し | 経費計上日（2026-12-21、K-40） | 確定申告の年・仕訳の日付に使う（`Calc.bookDateOf`＝`bookDate` が無ければ利用日）。支払年に固定しない（税理士と相談して取引ごとに変える）。収入にも付けられる |
| `bill` | object / 無し | 請求書の情報（2026-12-21、K-40。`js/billing.js`） | `{ doc, stage, issue?, event?, eventNo?, from?, to?, amounts?, breakdown?, rcIds?, refundDue?, final?, group?, part?, groupTotal? }`。`stage`: `'deposit'`（予納金）/ `'final'`（最終精算＝予納金を差し引いた追加請求）/ `'extra'`（追加請求）/ `'other'`。`issue`＝発行日、`from`/`to`＝遠征期間、`amounts`＝書類の金額の種類（`{deposit,total_cost,additional,refund,paid,billed}`。参考の記録で、集計には使わない）、`breakdown`＝内訳 `[{item, amount}]`、`rcIds`＝関連書類（請求書・精算書・振込明細）、`refundDue`＝返金予定額（予納金が余った精算書から）、`final`＝予納金の支出に記録した遠征後の精算書 `{issue, amounts, breakdown, rcId}`、`group`/`part`/`groupTotal`＝内訳ごとに分けた請求（同じ `group` は1回の支払いとしてまとめて支払済みにする）。読み取った値をそのまま入れ、推測で埋めない。返金の書類の返金は既存の `refunds` に `src:'doc', rcId` で記録 |
| `cardRefundPending` | object / 無し | 申請済みの支出への返金（未反映、v2.8.0） | 返金と同じ形。本人が「返金を反映」で `refunds` へ移す |
| `payeeAlt` | string[] / 無し | 店名の別の言語・表記（2026-12-17、まとめ取り込み） | AI が読み取った別名（例: 星巴克 → Starbucks）。最大6件。カード明細の照合で店名と同じく比べる（`Fin.payeeSimT`）。旧版は無視する |
| `src` の `'shots'` | — | まとめ取り込みで登録した支出（2026-12-17） | `importId` はまとめ取り込みの ID（`M…`）。`time` に決済の時刻 |
| `twinOf` | object / 無し | 領収書をカード明細の支出へ紐付けた記録（v2.8.0） | `{at, src}` |
| `burden` | string | 負担区分 | `'self'`（自己負担・既定）/ `'company'`（会社負担）/ `'adv_company'`（会社への立替）/ `'adv_other'`（その他団体への立替）/ `'other'`。`BURDENS` |
| `billed` | number / null | カードの確定請求額（円、手数料込み） | 入力されると円換算の正として優先（`Calc.eff` = `max(0, (billed > 0 ? billed : jpy) − refundJpy)`）。円換算の状態は `Fin.jpyStatus`（jpy / confirmed＝カード請求額で確定 / rate＝利用日のレートで確定（v2.10.0〜。現金など） / provisional＝暫定 / missing＝円換算未確定）。**missing（`Calc.isMissing`: 外貨で `billed` も `jpy` も無い）は 0円として集計しない**（v2.10.0） |
| `selfJpy` | number / null | 自己負担額の手入力 | null なら自動計算（`Calc.selfOf`） |
| `taxRatio` | number | 経費算入割合（%） | 0〜100、既定 100 |
| `settle` | object / null | 精算状況（立替 `adv_*` のときだけ） | `{ status, batchId?, date?, amount? }`。`status`: `'unfiled'`/`'filed'`/`'checking'`/`'settled'`（`SETTLE`）。`date`・`amount` は settled 時（amount null＝支払額と同額）。`batchId` は misc `_t:'batch'` のID。立替でなければ null |
| `cardMatched` | object | カード明細との照合記録 | `{ at, imp, line:{date,payee,amount,foreign?,cur?,row}, diff, fp?, before?, pendingBilled?, diffOk? }`（`imp` = cardimp のID。v2.8.0〜 `fp` 明細行の指紋・`before` 照合前の値（照合の解除用）・`pendingBilled` 申請済みのため未反映の確定額・`diffOk` 円の差額を確認済み。v2.13.0〜 1件の決済に複数の支出をまとめたとき `group`（同じ明細の行に紐付けた支出IDの配列）・`share`（この支出に割り当てた円の請求額）） |

### 3-4. 収入（`kind:'inc'`）だけの項目

| 項目 | 型 | 意味 | 取りうる値 |
|---|---|---|---|
| `payStatus` | string | 入金状況 | `'unpaid'`（既定）/ `'paid'` |
| `paidDate` | string / null | 入金日 | paid で空なら今日 |
| `dueDate` | string / null | 入金予定日 | |
| `incType` | string | 収入の種類 | `'cash'`（現金・振込・既定）/ `'inkind'`（現物支援。収支集計の収入には含めない） |
| `incCls` | string | 所得の区分 | `'misc'`（副業・雑所得）/ `'salary'`（給与）/ `'other'`。`INC_CLS` |
| `supId` | string | 連動する支援者（misc `_t:'sup'`）のID | 支援者1件につき収入1件 |

### 3-5. 修正履歴 `hist`（`js/finance.js` `withHist`）
- `Store.put('tx')` で既存取引を更新するとき、次の項目の変更を `{ at, c: { 項目: [前, 後] } }` として追記。**最新20件だけ残す**。
- 対象: `date, amount, cur, jpy, billed, payee, cat, tax, taxRatio, burden, selfJpy, incCls, incType, del`（`del` は `[0|1, 0|1]`）。空同士は変更なしとみなす。
- 同期・バックアップにそのまま含まれる。`Store.putRaw`（復元）と `Store.applyRemote`（同期受信）は hist を付けない。

### 3-6. 削除
- `Store.trash` → `del` に日時（論理削除。ごみ箱から復元可）。集計は `Store.txs()`（`del` 無しのみ）を使う。
- ごみ箱の「完全に削除」だけが `Store.hardDelete` で IndexedDB から消す。

---

## 4. 領収書（`rc`）と画像（`images`）

### 4-1. `rc` の項目

作成は `js/forms.js` `Receipts.addFiles`。**画像の保存（`Store.saveImage`）が先、rc の記録が後**（画像を失わないため）。

| 項目 | 型 | 意味 | 取りうる値・備考 |
|---|---|---|---|
| `id` | string | 一意ID | `uid('r')`。`images` のキーと同じ |
| `status` | string | 保存されている状態 | `'new'`（未処理）/ `'review'`（読み取り済み・確認待ち／取引に紐付け済み）。画面の表示状態（未処理・確認待ち・登録済み・精算待ち・精算済み）は `Receipts.status(rc)` が `txId` と取引から計算する（`RC_STATUS`） |
| `hash` | string / null | 重複検出用 | 画像の SHA-256 先頭12バイト（16進24文字）。失敗時 `サイズ_名前` 形式または null |
| `name` | string | 元のファイル名 | 無ければ `photo.jpg` / `receipt.pdf` |
| `size` | number | 保存した Blob のバイト数 | |
| `mime` | string | 元ファイルの MIME | 圧縮後の実体は JPEG のことがある（実体は images の `blob.type` が正） |
| `txId` | string / null | 紐付く取引ID | 取引保存時に設定、外すと null |
| `ocr` | object | 読み取り結果 | `{ text（最大3000字）, fields, via, at }`。`via`: `'tesseract'`/`'pdf-text'`/`'ocrspace'`/AIの `via`。AIの結果もここに同じ形で写す |
| `ocrErr` | string / null | 端末内OCRの失敗理由（最大200字） | |
| `ai` | object | AI読み取り結果 | `{ via, model, at, fields, notes, issues[], isReceipt, forFill?, filled?, check? }`（`js/ai.js` `applyItem`）。`ai.at` があれば再送しない。v2.5.0〜: `forFill`＝登録済みの取引に付いた状態で読み取った（空欄の補完が目的）、`filled`＝補完を確認した日時、`check`＝本人の確認後の値との一致 `{amount,date,payee,cur: true/false（比べられない項目は無し）, txCur, at}`（読み取り精度の表示用）。項目の追加のみで、旧版はこれらを無視する 2026-12-21〜（K-39）: `batch`・`label`（ChatGPT の回答を取り込んだバッチと番号）、`prev`（修正された回答で置き換えた前の結果 `{at, via, fields, notes, isReceipt}`、1つ前だけ）。`fields` に請求書などの項目（任意）：`docType`（e_receipt/invoice/expense_report/payment_statement/bank_transfer/refund。領収書は無し）・`stage`（deposit/final）・`paid`（paid/unpaid/unknown）・`issueDate`・`dueDate`・`periodFrom`・`periodTo`・`event`・`eventNo`・`amounts`（`{deposit,total_cost,additional,refund,paid,billed}` の一部）・`breakdown`（`[{item, amount}]`）。**読み取り失敗**＝`isReceipt:false` または金額・利用日・支払先・発行日がどれも無い（`AiPrompt.isFailed`）。旧版はこれらを無視する |
| `aiPrev` | object / 無し | 再読み取りに回した前の AI 結果（2026-12-21〜） | 読み取りに失敗した結果を「未処理」に戻すときに `ai` から移す（`AI.requeue`）。画像・取引は変えない | 任意 |
| `aiErr` | string / null | AI読み取りの失敗理由（最大200字） | |
| `keep` | string（日時）/ 無し | 「保管のみ」にした日時（v2.10.0〜）| 経費にしない画像。取引が無いときだけ有効で、表示状態は `'keep'`（保管のみ）。未処理の件数・AI読み取りの対象から外す。外すと項目ごと消える。旧版は無視する（未処理として表示されるだけ） |
| `shot` | object / 無し | まとめ取り込みで保存した画像（2026-12-17） | `{sess:'M…', at}`。取り込み中は未処理の件数・領収書の AI 読み取りの対象から外す。「終える」で未登録の画像からは消える（通常の未処理に戻る） |
| `txIds` | string[] / 無し | 1枚の画像に写った複数の決済の支出（2026-12-17） | `txId` は最初の支出。各支出の `receiptIds` にこの画像が入る。旧版は `txId` だけを使う。返金を記録した元の支出も入る |
| `shotRes` | object / 無し | まとめ取り込みの読み取り結果（2026-12-17） | `{at, via:'claude'|'chatgpt', docType, service, card4, entries:[AiPrompt.parseShots の決済（date, time, payee, alts, amount, cur, jpy, fee, feeLocal, disc, card4, method, service, orderNo, refund, incoming（受け取ったお金）, postDate（カードの計上日）, cat, desc）＋確認画面で直した場合 edited（日時）・orig（直す前の date, time, payee, amount, cur, refund, dateConfident）]}`。「終える」後も残る（画像の表示で確認）。無ければ表示しないだけで、旧版のデータに影響しない |
| `cloud` | object | 同期先の画像の場所 | `{ path:'<SupabaseユーザーID>/<encodeURIComponent(rcId)>', size, at }`。大きすぎて送れない場合 `{ path:null, skipped:'too_large', size, at }`（§9） |
| `created` / `updated` / `del` / `_sync` | | 取引と同じ | |

**`fields`（`ocr.fields` / `ai.fields` 共通の形）**: `date, dateConfident, payee, amount, cur, tax, taxRate, time, number（領収書番号）, desc, regNo（T+13桁）, method（'cash'/'card'/'emoney'）, cat, lowQuality`。端末内OCR（`js/ocr.js` `parse`）と AI（`js/ai-prompt.js` `normalizeItem`）で含まれる項目が少し違う（AI は `lowQuality` なし・不確かな値は入れない、OCR は `taxRate`/`time`/`cat` なし）。**読み取れなかった項目は入れない／空にする**（推測で埋めない）。

### 4-2. `images` ストア

| レコード | キー | 中身 |
|---|---|---|
| 本体 | `<rcId>` | `{ id, blob, mime, size }`。画像は取り込み時に長辺1800px・JPEG品質0.82に圧縮（失敗したら原本）。6MB超はさらに圧縮。PDF はそのまま |
| 縮小画像 | `thumb:<rcId>` | `{ id, blob, mime:'image/jpeg', size, thumb:true }`。一覧表示用（長辺320px）。無ければ表示時に作る。**同期・バックアップ対象外**（作り直せるため） |

- 本体は `rc` を「完全に削除」したときだけ消える（`Store.deleteImage`、縮小画像も一緒に）。ごみ箱移動では消えない。
- 他の端末で撮った画像は、表示時に `rc.cloud.path` から取得して保存する（`CloudSync.fetchImage`）。端末の画像は上書きしない。

---

## 5. `misc` の種類（`_t` ごと）

| `_t` | 何 | ID | 主な項目（確認済み） | 作成場所 |
|---|---|---|---|---|
| `settings` | 設定（1件だけ） | 固定 `'settings'` | §6 | `Store.saveSettings` |
| `trip` | 遠征・大会 | `uid('p')`（取り込み時は末尾に連番） | `name, kind('大会'/'合宿'/'その他'), country, city, cur（任意）, start, end, memo, importId?, billDone?`（2026-12-21〜 最終精算を完了にした日。本人が遠征の画面で付け外しする）, `fencingAt?`（K-47。大会と結び付けた・外した日時。費用の行の変更日時に使う）, `fencingId?`（2026-12-24〜 K-44。MY FENCING の大会 ID。`#team` は付けない）, `fencingSeen?`（最後に確認した MY FENCING 側の `{name,start,end,city,country}`。次に読んだとき、変わった項目だけを見せるため）。MY FENCING から作った遠征の ID は `pf_<大会ID>`（2台で別々に取り込んでも1件になる） | `js/views1.js` `openTripForm`、`js/io.js`、`js/fencing.js` |
| `proj` | プロジェクト | `uid('p')`（取り込み時は `j<n>` 付き） | `name, type（設定 projTypes）, scope（設定 scopes、既定 '個人'）, memo, importId?` | `js/views1.js` `openProjForm`、`js/io.js` |
| `sup` | 応援チケットの支援者 | `uid('s')` | `name, contact（連絡先・個人情報）, date（申込日）, amount, tickets（発行枚数）, expiry, payStatus, paidDate, memo` | `js/views2.js` `openSupForm`、CSV取り込み |
| `use` | チケット使用 | `uid('u')` | `supId, date, count, memo` | `js/views2.js` `openSupDetail` |
| `batch` | 精算申請のまとまり | `uid('b')` | `title, target（'adv_company'/'adv_other'）, txIds[], filedDate, status（'filed'/'settled'）, settledDate?, amount?（精算額、null＝申請額どおり）` | `js/views1.js` `applyBatch`、`js/views3.js`（精算書作成時） |
| `imp` | Excel/CSV 取り込みの記録 | `uid('m')` | `file, count, at, undone?` | `js/io.js` `commitImport`/`undoImport` |
| `cardimp` | カード明細取り込みの記録 | `uid('m')` | `file, method, at, matched, created（**新規登録した件数＝数値**。§12 の注意参照）, changes:[{id, before}], fps[], undone?`（v2.8.0〜 `src`（file/chatgpt）・`card`・`lines:[{date,payee,amount,foreign,card4}]`（別形式の同じ明細の重複防止用）。新規件数は `nNew`。v2.10.0〜 `nSkip`＝「対象外（個人の利用など）」にした行の件数。v2.12.0〜 `lines[]` に `fp`（行の指紋）・`cur`・`skip: true`（対象外にした行）・`unskip`（「対象外」から戻した日時。戻した行は重複防止の照合に使わない）。対象外の行は `fps` に入れ、`settings.cardFps` にも記録して次の取り込みで出さない。取り込みの取り消しで戻る） | `js/views3.js` `applyImport` |
| `stexp` | PRIVATE STUDIO へ書き出した費用の控え（2026-12-22〜、K-41） | `x…_<番号>` | `b`（1回の書き出しの ID）, `at`（書き出し日時）, `n`（書き出しの順番。1から）, `rows:[[費用のID, 遠征のID, 利用日, カテゴリー, 金額, 1?]]`（最後の `1` は対象から外れて 0円で出した行。1件400行まで。2026-12-24〜 MY FENCING の大会に結び付いた遠征の行は7番目に大会 ID が入り、6番目は `0` か `1`）。**追記だけ**（書き換えない）。前回から変わった行だけを足し、費用の ID ごとに `n`（同じなら `at`）が新しい行が有効。費用の ID は常に取引の ID。遠征のIDが空の行は、大会・遠征に結び付いていない費用（ファイルでは `event_id:'#free'`）。`at` は前の控えより後（端末の日時が5分を超えて遅れているときは追いかけず、今の日時のまま）。同期・暗号化バックアップの対象。消すと、以後に削除した費用を 0円で書き出せなくなる | `js/studio.js` `StudioExport.run` |
| `conflict` | 同期の競合コピー（**この端末だけ**） | `syncconflict_<kind>_<id>_<乱数>` | `kind, rid, kept('local'/'remote'), local, remote, at` | `js/cloud.js` `saveConflict` |

- すべて `created`/`updated`/`del`/`_sync`（conflict を除く）を持ちうる。プレビューのサンプルには `sample:true`。
- 読み出しは `Store.all(type)`（`del` 無しのみ）。
- **遠征・プロジェクトを削除しても取引の `tripId`/`projId` は書き換えない**（参照先が無い状態で残る。復元すれば元通り）。支援者を削除すると連動する収入もごみ箱へ移る。

---

## 6. 設定（`misc` の `id:'settings'`）

保存は `Store.saveSettings(patch)`：既存の設定に patch を重ね、`id:'settings', _t:'settings', schema: SCHEMA_VERSION` を付けて `Store.put`。読み込み時は `DEFAULT_SETTINGS` に保存値を重ねる（`applySettings`。`ticket` だけは中身も既定値と合成）。**保存されていない項目は既定値になる**ので、新しい設定項目は既定値を `DEFAULT_SETTINGS` に足せば旧データでも動く。

| 項目 | 型 | 既定値・意味 |
|---|---|---|
| `schema` | number | 1（`SCHEMA_VERSION`） |
| `expCats` | `{name, sport:boolean}[]` | 支出カテゴリー17種。`sport` は競技活動費として集計 |
| `incCats` | `{name, cls}[]` | 収入カテゴリー9種。`cls` は `incCls` の既定 |
| `currencies` | string[] | `['JPY','USD','EUR','HKD','CNY','TWD','SGD']`（JPY は必ず含める） |
| `rates` | `{通貨: レート}` | 通貨ごとの直近入力レート（入力補助のみ） |
| `methods` | string[] | `['クレジットカード','現金','電子決済','銀行振込','その他']` |
| `projTypes` | string[] | プロジェクトの種類 |
| `scopes` | string[] | 管理区分 `['個人','TEAM TOHOKU PROJECT','MFJ']`（`'個人'` は必ず含める） |
| `ticket` | object | `{ unitPrice:10000, perUnit:1, bonusEvery:0, bonusTickets:0, expiryMonths:0 }` |
| `company` | string | 所属企業名（精算メール文面用） |
| `payeeLearned` | `{正規化した読み取り名: 本人が直した支払先}` | 支払先の学習（最大500件。既定には無い） |
| `cardFps` | `{明細行の指紋: cardimpのID}` | カード明細の二重取り込み防止（既定には無い） |
| `cards` | `[{id, name, last4, at, del?}]` | 登録カード（v2.8.0）。**下4桁だけ**（カード番号全体・セキュリティコードは保存しない）。削除は `del` |
| `shotPrivate` | `{日付|通貨|金額|店名(正規化): 日付}` | まとめ取り込みで私的利用にした決済の印（2026-12-17、最大500件）。次回の取り込みで同じ決済を私的利用として表示 |
| `cardAlias` | `{明細の店名(正規化): 取引の支払先(正規化)}` | 本人が確定した店名の表記ゆれ（v2.8.0、最大500件） |
| `settleTemplates` | object[] | 精算書テンプレート `{id,name,recipient,columns:[{key,label}],groupBy,dateFormat,includeForeign,sheetName,notes}`。無ければ組み込み（`Fin` `BUILTIN_TEMPLATES`） |
| `lastSettleTpl` | string | 最後に使ったテンプレートID |
| `accountMap` | object | 勘定科目の対応 `{exp:{カテゴリー:科目}, inc:{…}, expDefault, incDefault, expCredit, incDebit, taxClass}` |
| `lastBackup` | object | 最後のバックアップ記録 `{at, backupId, parts, counts, files, unknownTypes}`（端末間で共有するため設定にも保存） |

- **合わせ方（2026-12-22）**：同期の食い違い・復元では、設定を1件まるごと置き換えず項目ごとに合わせる（`SyncLogic.mergeSettings`・`Backup.planRecords`）。形式の変更は無い
- 設定も misc の1件として **同期・バックアップの対象**（`payeeLearned`・`rates` 等も含む）。

---

## 7. localStorage のキー

| キー | 中身 | 担当 | バックアップに含む |
|---|---|---|---|
| `kh_user_id` | 端末内の利用者ID（`local_<時刻>_<乱数>`）。スナップショットのキーに使用 | store.js | ✕ |
| `kh_last` | 前回の入力値 `{method, cur, curAt}`（外貨は24時間だけ既定値に） | forms.js `Prefs` | ✅ |
| `kh_draft_tx` | 取引入力の下書き `{kind, id, isNew, rcIds, values, at}`（7日で無効） | forms.js | ✕ |
| `kh_upd_stuck` | 公開中の新しい版を準備できない状態の記録 `{build, version, n, first, last, err}`（v2.14.1。準備できたら消える。設定画面に表示するだけ） | updater.js | ✕ |
| `kh_fx_cache_v1` | 為替キャッシュ `{通貨: {rate, date, fetchedAt}}` | fx.js | ✕ |
| `kh_ai_cfg` | AI読み取り設定 `{mode('device'/'chatgpt'/'api'), proxyUrl, session:{token,expires}, consentApi, consentChatgpt, autoOnCapture, deviceOcr, lastModel}`。`deviceOcr`（v2.5.0〜、既定 false）＝撮影後に端末内OCRを自動実行するか。`gptChunk`（v2.6.0〜、1〜10、既定3。v2.6.1 で4・6〜9も可）＝ChatGPT に1回に送る枚数、`gptSize`（'std' 長辺1600px・1枚約380KB超なら画質0.75 / 'small' 長辺1280px・約240KB超なら画質0.7）、`gptShareText`（false なら画像だけ共有）、`gptVia`（v2.7.0〜、'share' 共有で送る（既定）/ 'photos' 写真に保存して添付）、`gptChunkPhotos`（写真方式の1回の枚数、既定10）。v2.7.0 で標準の画像は画質0.85固定（自動の画質下げは『小さめ』のみ）。**v2.14.2〜**：`gptViaV`（2＝「共有で送る」を基本にする一度だけの移行が済んだ印。写真の方式だった端末を共有に戻す）、1回の枚数は送り方に関係なく `gptChunk` の1つの値（`gptChunkPhotos` は読み込み時の移行にだけ使う） | ai.js | ✅（**`session` 等の秘密情報は除去**: `/token|secret|password|passwd|apikey|api_key|session|credential/i` に合うキーを削除） |
| `kh_ai_batches` | ChatGPT半自動のバッチ `[{id, created, items:[{label, rcId}], imported, discarded?, run?, sent?}]`。`run`＝一括読み取りのID（v2.6.0〜）、`sent`＝共有・保存した日時、`via`（v2.7.0〜）＝'share'/'photos'/'files'、`discarded`＝分け直し・破棄した日時。v2.11.0〜 `fill`（登録済みの取引の領収書＝空欄の補完の対象の rcId）、`doneLabels`・`partial`（一部だけ取り込んだバッチの取り込み済みの番号と日時。未処理分だけ回答待ちに残る）、`resolved: true`（回答待ちの領収書が無くなり自動で片付けた）、`by: 'user'`（一覧から破棄）。回答待ちかどうかは元の領収書の実データ（`rc.ai.at`・`txId`・`del`・`keep`）から毎回判定する（`AI.waitingBatches`）。**取り込み前のバッチは件数に関係なく保持**、取り込み済みは直近50件（v2.6.0〜。以前は全体で最新10件） | ai.js | ✅ 2026-12-21〜: `imported` はもう取り込みを拒否する印ではない（画像ごとに、保存済み＝拒否・読み取り失敗＝取り込み直し・取り込み済み未保存＝確認して置き換え）。自動で片付けたバッチ（`discarded`＋`resolved`）も保存前の修正なら取り込める。データの形は変えていない |
| `kh_ai_gpt_run` | 進行中の ChatGPT 一括読み取り（v2.6.0〜）`{id:'run_…', created, rcIds:[選んだ領収書のID（送る順）], fill:[開始時に取引登録済みだった領収書のID（空欄の補完が目的）]}`。各領収書の状態（送信待ち・回答待ち・読み取り完了・登録済み）は保存せず、毎回 領収書の `ai`・`txId` とバッチから数える。終了・完了で削除 | ai.js | ✕ |
| `kh_ai_gpt_return` | ChatGPT 一括読み取りで送った直後の印（v2.14.2〜）`{batch:'K…', at:ミリ秒}`。アプリに戻ったとき・起動し直したときに一括読み取りの画面を自動で開くためだけに使う。開いたら・その回を取り込んだら・終了したら・6時間たったら削除。領収書・取引のデータには影響しない | ai.js | ✕ |
| `kh_ai_share_log` | 共有の記録（v2.6.0〜、最新30件）`[{at, n（枚数）, bytes, size('std'/'small'), text（指示文も共有したか）, batch, result('ok'/'cancel'/'error'), reason?('not-listed'＝ChatGPTが共有先に出なかった/'user-cancel'), msg?}]`。画像そのものは含まない | ai.js | ✕ |
| `kh_shots` | まとめ取り込みの途中経過（2026-12-17）`{id:'M…', created, rcIds, res:{rcId: 読み取り結果（AiPrompt.parseShots の1画像）}, batches:[{id, rcIds, labels, created, imported?}], done:[登録・私的利用にした決済 'rcId#番号'], stmtDone}`。「終える」で削除。画像・取引は消さない | shots.js | ✕ |
| `kh_ocr_online` | OCR.space の ON/OFF（`'1'`/`'0'`） | ocr.js | ✕ |
| `kh_ocrspace_key` | OCR.space の APIキー | ocr.js | ✕ |
| `kh_links`・`kh_fencing_list` | ほかのアプリとのつながり（K-47、未公開）：`{studio, fencing, readAt, seen}`（つながっているかの目印と、見た大会）・最後に読んだ大会の一覧。消えても読み直せる。鍵は入れない | links.js | ✕ |
| `kh_cloud_cfg` | 同期先 `{url, anonKey}`（Supabase）または `{type:'cf', url}`（Cloudflare、2026-12-14。本人確認は `kh_ai_cfg.session` を共用） | cloud.js | ✕ |
| `kh_cloud_session` | 同期のログイン情報 `{access_token, refresh_token, expires_at, user:{id,email}, expired?}` | cloud.js | ✕ |
| `kh_cloud_state` | 同期状態 `{cursor（受信済みrev）, uid, email, pendingEmail, lastSyncAt, lastError, lastErrorCode, lastErrorAt, purgedBase:{種類:ID → rev}, imgRetry（容量の上限で送れなかった画像を次の同期で送り直す印、2026-12-10）, cfUidOk（Cloudflare で利用者IDを確認済み）, usage（Cloudflare の使用量 `{rcount,rbytes,fcount,fbytes,limit}`）}` | cloud.js | ✕ |
| `kh_device_id` | 端末ID `d_<時刻>_<乱数>` | cloud.js | ✕ |
| `kh_cloud_purged` | 完全削除した `種類:ID` の一覧（最大3000件。同期で戻ってこないように） | cloud.js | ✕ |
| `kh_backup_status` | 最後のバックアップ記録（設定の `lastBackup` と同じ形） | backup.js | ✕ |
| `kh_backup_remind` | 最後にバックアップを促した日時 | backup.js | ✕ |
| `kh_last_backup` | 旧方式の最終バックアップ日時。**読むだけ**（`js/todo.js` の予備判定。現在書き込む箇所は無い） | todo.js | ✕ |
| `kh_an_axis` | 分析画面の表示軸 | views2.js | ✕ |

- バックアップに含める localStorage は `js/backup.js` `LOCAL_KEYS = ['kh_ai_cfg','kh_ai_batches','kh_last']` だけ。復元時は **この端末にまだ無いキーだけ** 書き戻す。
- `README.md`/`CLAUDE.md` にある旧キー `sb_url`/`sb_key` は現行コードでは使われない。

---

## 8. データ間の関係

```mermaid
erDiagram
  tx }o--o{ rc : "tx.receiptIds[] / rc.txId"
  rc ||--|| images : "images.id = rc.id（本体）"
  rc ||--o| images : "thumb:<rcId>（縮小画像）"
  tx }o--o| trip : "tx.tripId"
  tx }o--o| proj : "tx.projId"
  tx |o--o| sup : "tx.supId（支援者1件に収入1件）"
  sup ||--o{ use : "use.supId"
  batch ||--o{ tx : "batch.txIds[] / tx.settle.batchId"
  imp ||--o{ tx : "tx.importId（Excel/CSV）"
  imp ||--o{ trip : "trip.importId"
  imp ||--o{ proj : "proj.importId"
  cardimp ||--o{ tx : "tx.importId（新規）/ tx.cardMatched.imp（照合）"
  conflict }o--|| tx : "conflict.rid（kind で種類）"
```

- **tx ↔ rc**: 双方向。取引保存時に `receiptIds` の各 rc に `txId` を付け、外した rc は `txId:null`（`js/forms.js` `save`）。1取引に複数の領収書可。rc をごみ箱に移しても取引の `receiptIds` からは外れない（推定：参照が残る）。
- **プロジェクト → 管理区分**: `tx.scope` が無ければ `proj.scope` を使う。
- **精算**: 立替（`burden` が `adv_company`/`adv_other`）の支出だけが精算対象。`batch` で申請・精算済みにすると、各取引の `settle` が `{status, batchId, date, amount（按分）}` に上書きされる（`applyBatch`）。
- **カード**: `billed` 入力で `jpy`・`rate` を確定値に置き換え、`fxSource.prev` に暫定値を残す。明細照合の取り消しは `cardimp.changes[].before` で元の値に戻す（`Fin.revert`、対象キー: `billed, rate, jpy, rateMissing, fxSource, cardMatched, fee, card, refunds, refundJpy`、2026-12-21〜 `payStatus, paidDate, paidVia`）。v2.8.0〜 照合済み1件ごとの解除は `cardMatched.before` で戻し、その行の指紋を `cardFps` から外す。localStorage `kh_card_session`（取り込み途中の明細行と選択。反映・やめるで消える。v2.12.0〜 `hold`（保留にした行番号の配列）・`saved`（最後に保存した日時）。以前の保存には無く、無ければ空として読む）、`kh_card_ai_req`（ChatGPT への明細読み取り依頼の記録。`js/gptq.js` が管理。v2.11.0〜 `src`（image/text/pdf）・`text`（テキストで依頼）・`discarded`（一覧から破棄）。v2.10.1 以前の依頼は、取り込みの記録（cardimp の file に依頼ID）があれば取り込み済みとみなす。v2.10.2〜 取り込んだ依頼に `imported`（日時）を付け、回答待ちは件数に関係なく残し、取り込み済みだけ直近20件に整理。以前は全体で直近10件）。どちらも消えても取引データには影響しない。v2.13.0〜 `kh_card_session` の選択の値に `multi:支出ID,支出ID`（1件の決済に複数の支出）、明細の行に `edited`（反映前に修正した日時。`fp` は変えない）。取り込みの記録（misc `_t:'cardimp'`）の行に `released`（照合を解除した日時。再取り込みで重複とみなさない）。いずれも旧版の保存データはそのまま読める（無ければ従来どおり）。v2.14.0〜 選択の値に空文字（＝選択解除。自動の候補も出さない）。候補の「弱い候補」「カード以外の支払い」の印はその場で計算し、保存しない。v2.8.1 の為替レートによる照合は保存データの形を変えない（参考レートはその場で計算。`kh_fx_cache_v1`・`settings.rates` を読むだけ）。v2.9.0 の一覧の一括操作（`js/bulk.js`）も既存の項目（`cat`・`burden`・`settle`・`method`・`card`・`tripId`・`projId`・`rate`・`jpy`・`rateMissing`・`fxSource`）を書き換えるだけで、新しい保存項目は無い（「元に戻す」の記録は画面を開いている間のメモリだけ。変更は各取引の `hist` に残る）。
- **conflict**: 同期で採用されなかった側の内容を丸ごと保存。設定画面で採用（`adoptConflict`）か破棄（`discardConflict` = 完全削除）。

---

## 9. 同期用の項目とサーバー側（任意機能）

### 9-1. 端末側
| 項目 | 場所 | 意味 |
|---|---|---|
| `_sync` | tx / rc / misc の各レコード | `{ r: 最後に受け取ったサーバーの rev, u: SupabaseユーザーID, f?: 送信時の基準rev }`。`u` が今のユーザーと違えば無効扱い。**送信時は取り除く**（`SyncLogic.strip`） |
| `cloud` | rc | 画像の保管場所（§4-1）。内容の比較（競合判定）には含めない。どちらかが持っていれば引き継ぐ |
| `syncQueue` | IndexedDB | `{id:'種類:ID', kind, rid, seq, purge}`。`purge:true` は「完全に削除」の通知。旧形式の行は使わない（消しもしない） |

- 端末の保存（`Store.put`/`putRaw`/`hardDelete`）→ `Store.onWrite` → 送信待ち。受信は `Store.applyRemote`（`updated` を変えない・送信待ちに入れない）。
- 送らないもの: ID が `syncconflict_` で始まるもの、`_t:'conflict'`、縮小画像。
- **合わせ方（v2.18.0〜、K-46。`js/merge.js`）**：送信待ち `syncQueue` の行に、直す前の同期済みの内容 `base:{r: rev, d: 内容}` を持ち、base・この端末・サーバーの3つを項目の組ごとに比べる。片方だけが直した組は両方残す。同じ組の食い違いは、新しい方（削除と編集なら編集した方）を仮に使い、もう一方の値をデータの `conf` に付けて送る。金額と返金、金額と精算の状況、金額と請求の情報を別々の端末で直したときも食い違いとして扱う。base が無い・rev が合わないときは推測せず、違う組をすべて食い違いにする。領収書のID・設定の一覧は要素ごとに合わせる
- `conf`（tx / rc / misc の任意の項目）：`{ at: 最初に気づいた日時, g: { 組のid: [{ v: {項目: 値}, at }] } }`。同期・バックアップの対象。本人が選ぶと組ごと消え、`updated` は選んだ日時になる。v2.17.0 までの版は使わないが、保存しても消さない
- `synclog`（misc、ID は `syncconflict_log_…`、この端末だけ・新しい1000件）：`{ kind, rid, how:'auto'|'ask'|'pick'|'back', title, rows:[{ g, label, base?, local?, remote?, before?, alts?, result }], at }`。合わせた前後・選んだ前後・戻した前後の内容
- 旧 `conflict`（v2.17.0 までの版がこの端末だけに残した控え）は、いまの内容と違う項目を同じ画面で選べる。新しくは作らない
- 「完全に削除」はサーバー側の行を消さず、`{del, purged}` を重ねる（`merge:true`）。

### 9-2. サーバー（`docs/supabase/schema.sql`）
- テーブル `public.records`（主キー `user_id, kind, id`）: `kind`（`'tx'`/`'rc'`/`'misc'`）, `data jsonb`（レコード本体から `_sync` を除いたもの）, `deleted`, `device_id`, `client_updated`, `rev`（書き込みごとにシーケンスで採番）, `server_updated`。
- RLS で本人の行だけ読み書き可。**delete ポリシーは作らない**（行は消えない）。
- RPC `sync_push(p_items)`: 1回最大200件。`base_rev` がサーバーの `rev` と一致したときだけ書き込み、違えば `conflict` と現在の行を返す。
- Storage: 非公開バケット `receipts`、パス `<ユーザーID>/<rcId>`、1ファイル最大50MB、本人のフォルダだけアクセス可、delete ポリシーなし。

---

## 10. バックアップファイル形式（概要）

担当 `js/backup.js`（現行）と `js/store.js`（旧形式の互換）。

- **暗号**: 先頭4バイト `KHB1` ＋ salt 16バイト ＋ IV 12バイト ＋ AES-GCM 暗号文。鍵は PBKDF2（SHA-256、100,000回）。`KHB1` が無い最古の形式も復号できる。中身は ZIP。
- **現行（分割形式 `format:'mf-split-1'`）**: ファイル名 `MYFINANCE_backup_YYYYMMDD_HHMM_partNN-of-NN.keihibackup`。1ファイル当たり画像の合計30MB・80枚まで。
  - 1ファイル目: `data.json`（`Store.exportAll()` ＋ `local`）、`manifest.json`（`backupId, created, version, schema, total, counts, ids, parts[].images[]`）、`part.json`、画像の一部
  - 2ファイル目以降: `part.json`（`backupId, index, total, images[{id, path, mime, size, sha256}]`）と画像 `images/<id>.<拡張子>`
- **旧形式（1ファイル）**: `data.json` ＋ `images/<rcId>.jpg|.pdf`（PDF以外はすべて `.jpg` 名。中身から形式を判定して復元）。引き続き復元できる。
- **`data.json`**: `{ app:'keihi', version, schema, exported, tx[], rc[], misc[], settings, local? }`。**ごみ箱のデータ・`_sync`・`cloud`・`hist`・conflict も含む**（全レコードそのまま）。`settings` は表示用の写しで、復元には misc の `settings` レコードを使う。
- **含まないもの**: 縮小画像、`snaps`、`syncQueue`、`LOCAL_KEYS` 以外の localStorage（同期・OCR.space の認証情報やキーなど）、AIのセッション。
- **復元の規則**: 追加・上書きのみで **既存データは消さない**。端末に無い→追加、バックアップの `updated` が新しい→更新（`Store.putRaw` で日時を保ったまま保存）、それ以外→そのまま。画像は無いものを追加、サイズが同じならハッシュで確認。

---

## 11. スキーマ変更のルール

### 11-1. 守ること
1. **DB名 `keihi-app` を変えない。version を下げない。既存ストアを削除しない。**
2. ストアの追加・キーの変更が必要なときだけ `DB_VERSION` を上げ、`onupgradeneeded` に `if (from < 新版) { … }` の形で **既存データを残す移行** を追記する（`js/db.js` のコメント参照）。
3. レコードの形を変えるなら、**旧形式を読む処理と、旧形式データを使ったテスト** を必ず追加する。
4. **新しい項目は「無くても動く任意項目」として追加する**（例: `src`, `hist`, `fxSource`, `scope` はすべて無くても動く）。読む側は `t.x || 既定値`／`t.x != null` で書く。既存の値の意味・単位・型を変えない（新しい意味なら新しい項目名にする）。
5. 設定の新項目は `DEFAULT_SETTINGS` に既定値を足す（読み込み時に合成される）。
6. 既存項目の名前を変えない。旧データ・バックアップ・同期先（他の端末の旧版アプリ）に旧名のデータが残るため。
7. 同期は「レコード丸ごと」で行うため、**新しい版のアプリが付けた項目を旧版のアプリが消さない** ように、保存は常に `Object.assign({}, 既存, 変更)` の形で行う（現行コードはこの形）。
8. 大きな変更のリリース前に、利用者へ暗号化バックアップの作成を依頼する。
9. 設定の `schema`（`SCHEMA_VERSION`）は現在 1。レコード形式の互換性を壊す変更をする場合の目印として上げる（現在これを見て移行する処理は無い）。

### 11-2. 過去の移行（`js/db.js` `onupgradeneeded`）
| 版 | 処理 |
|---|---|
| 新規作成 / 全版 | `STORES` のうち無いストアを作る（既存ストアはそのまま） |
| `from < 3` | v1/v2 の一時的なストア `im`, `blobs`, `settings` を削除（v3 で現行ストアに統合済み、とコメントにある） |

- git 履歴の最初のコミット（`2d03a31`, DB version 2）では `misc` が keyPath なし、`images` が keyPath `'assetId'`、`im`・`settings`（keyPath `'key'`）がありました。v3 の移行は **既存の `misc`/`images` のキー設定を作り直さない** ため、もしその版を使った端末があれば v3 のコード（`id` をキーとして `put`）と合わない可能性があります（推定。実機に v2 のデータがあったかは不明）。
- レコード内の形式についての移行処理（旧項目の変換など）は、現在コードに存在しない。旧形式への対応は読み込み側の「無ければ既定値」で行っている。

---

## 12. 将来の外部連携（総合ダッシュボード等）で出してよい情報

`docs/INTEGRATION_SPEC.md` の原則：**アプリ → 外部（個人HP等）へは何も公開しない**。連携は「外部 → アプリへ必要な項目だけ送り、本人が確認して取り込む」方向のみ。現在、アプリから外部へ集計値を自動送信する機能は **無い**。

将来ダッシュボード等へ出す場合の区分（方針案。実装前にユーザーの承認が必要＝CLAUDE.md「外部への個人情報送信」に当たるため）:

| 区分 | 例 | 扱い |
|---|---|---|
| 出してよい可能性がある（本人の承認後） | 期間別の件数・金額の合計（収入・支出・自己負担・会社負担・未精算・未入金）、カテゴリー別合計、遠征・プロジェクト別の合計（名称を伏せるか本人が選んだもの）、チケット発行・使用枚数の合計、未処理領収書の件数 | 集計値のみ。個々の取引を特定できない粒度にする |
| 出してはいけない | 領収書の画像・PDF・読み取った全文（`rc.ocr.text`）、支払先・支払元（`payee`）、支援者の氏名・連絡先（`sup.name`/`contact`）、メモ・内容、個々の取引の明細、カードの明細（`cardMatched.line`）、勘定科目の個別データ、会社名（`settings.company`）、同期・AI・OCR.space の認証情報やキー、端末ID・利用者ID | 外部へ送らない。リポジトリにも入れない |

- 受け入れ側（外部 → アプリ）の共通項目は `INTEGRATION_SPEC.md` §3: `src`, `srcRef`, `importId`, `externalId`（**予約・未実装**。現行コードでは使われていない）。新しい `src` 値（`'web'` 等）を足すときは §3-2 の一覧も更新すること。

---

## 付録: 実装上の注意点（気づいた点。修正はしていない）
- `cardimp` レコードの `created` は「新規登録した件数（数値）」で、他のレコードの `created`（作成日時の文字列）と名前が衝突している。0件のときは `Store.put` が日時で上書きする。`created` を日時として扱う処理を書くときは注意。
- 遠征・プロジェクトを削除しても取引の `tripId`/`projId` は残る（削除時の確認文言は「指定だけが外れた状態」）。参照先が無い ID を読む側で許容すること。
- rc を完全に削除しても、紐付いていた取引の `receiptIds` には ID が残りうる（推定）。読む側は存在しない rc を飛ばすこと（精算書作成などは既に `filter` している）。
- バックアップ・スナップショットには `_sync` が含まれる。別の同期アカウントの端末へ復元した場合は `u` が違うため無効扱い（基準 rev なし）で送られ、サーバーに同じ行があれば競合として処理される（§9）。
