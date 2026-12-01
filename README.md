# アスリート収支ノート（個人専用 競技活動・経費・財務管理アプリ）

本人専用の収支・経費・領収書管理アプリ。Claude の **非公開 Artifact** として公開し、データは Artifact の
データベース（本人だけが読める `data/users/<本人ID>/` 配下）と画像ストレージに保存する。
個人公式ホームページ（別 Artifact「ARISA KANO Official」）とは完全に別物で、相互に参照しない。

## 構成

| パス | 役割 |
|---|---|
| `index.html` | 画面の骨格とCSS（公開時にArtifactのページ本体になる） |
| `js/core.js` | 共通関数・初期マスタ（カテゴリー、通貨など）・バージョン番号 |
| `js/calc.js` | 集計ロジック（自己負担、精算、確定申告、チケット）。DOM非依存 |
| `js/store.js` | 保存・同期層。送信待ちキュー、オフライン一時保存、画像保存、バックアップ |
| `js/ocr.js` | 領収書OCR（Tesseract.js 端末内処理）とテキスト→項目抽出、カテゴリー候補 |
| `js/ui.js` `js/forms.js` | UI部品、取引フォーム、領収書取り込み |
| `js/views1.js` `js/views2.js` | 各画面 |
| `js/io.js` | Excel/CSV出力、インポート、ZIP |
| `js/main.js` | 画面切り替え・起動 |
| `vendor/` | 同梱ライブラリ（SheetJS 0.18.5 / JSZip 3.10.1 / Tesseract.js 5.1.1 + 日本語・英語データ(base64テキストで同梱) / pdf.js 3.11.174） |
| `test/` | 単体テスト・ブラウザ自動テスト（模擬保存先を使用。本番データには触れない） |

## データ構造（Artifact db）

`data/users/<uid>/main/` の下に以下のコレクション。IDの先頭の年(yy)で年ごとに分割。

- `tx_<yy>` 取引（支出 `kind:'exp'` / 収入 `kind:'inc'`）
- `rc_<yy>` 領収書（`assetId` で画像を参照）
- `im_<yy>` 画像ストレージが使えない環境用の縮小画像
- `misc` 設定(`settings`)、遠征(`_t:'trip'`)、プロジェクト(`proj`)、支援者(`sup`)、チケット利用(`use`)、精算申請(`batch`)、インポート履歴(`imp`)

削除は `del` に日時を入れる論理削除（ごみ箱）。完全削除はごみ箱画面からのみ。
為替レートと円換算額は取引ごとに保存し、後から再計算しない。

## テスト

```
node test/unit.js            # 集計・OCR解析の単体テスト
node test/server.js 8765 &   # 模擬サーバー
node test/e2e.js             # ブラウザ自動テスト（Playwright）
```

## 更新（アップデート）手順

1. Claude Code のセッションでこのアプリの Artifact を読み込む（`Artifact` ツールの read / files 一覧でソース一式を取得できる）。
2. ファイルを修正し、`js/core.js` の `APP_VERSION` を上げ、テストを実行。
3. **同じ Artifact URL を指定して** 再公開する（`capabilities` は省略して既存の宣言を引き継ぐ）。
   URLは変わらず、保存済みデータもそのまま。開いている画面には自動で新しい版が配信される。
4. データ形式を変える場合は `SCHEMA_VERSION` を上げ、古い形式を読める移行処理を `store.js` に入れる。既存データを消す変更はしない。

## 公開時の capabilities

```
db:        { rules: [{ path: "", read: "owner", write: "owner" }] }   # 所有者以外は読み書き不可
user:      {}
assets:    {}            # 領収書画像（編集権限＝所有者のみ）
downloads: true          # Excel/CSV/バックアップの保存
sample:    { images: true }   # 任意機能「Claudeで読み取る」。設定でONにしボタンを押したときだけ使用
```

## 制約（Artifact上で動かすことによるもの）

- Service Worker / PWAマニフェストは使えない。ホーム画面アイコンは Safari の「ホーム画面に追加」（ブックマーク）で代用。完全オフラインでの起動は不可。
- 外部サイトへの通信は不可のため、為替レートの自動取得はできない（手入力＋直近レートの記憶）。
- メール送信機能はない（文面の下書きとコピーのみ）。

## 公開先と開発の再開

- 公開URL: https://claude.ai/artifact/WeYdqTS3bPnGfs7TocYSke （非公開。所有者のみ）
- ソース一式（`index.html`, `js/`, `vendor/`, `test/`, `README.md`）はこの Artifact の公開ファイルとして保存されている。
  別のセッションからは Artifact ツールで URL を read し、`scope: "files"` の一覧から各ファイルを取得して再開する。
- SheetJS だけは公開ファイルに含められないため cdnjs から読み込んでいる（`xlsx/0.18.5/xlsx.full.min.js`）。
  ローカルでテストする場合は `npm pack xlsx@0.18.5` で取得した `dist/xlsx.full.min.js` を `vendor/` に置く（テストサーバーがCDNのURLをそこへ差し替える）。
- 本番データは `data/users/<本人ID>/main/...` にあり、ArtifactData ツールでは `data/users/me/main/misc` などのパスで本人として読める。
  テストで本番の保存先に書き込まないこと（テストは `test/shim.js` の模擬保存先だけを使う）。
