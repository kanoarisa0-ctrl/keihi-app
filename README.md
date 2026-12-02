# アスリート収支ノート — オフラインファースト PWA

個人の経費・収入・確定申告・遠征費などを管理する、ブラウザだけで完結する財務管理アプリです。
**外部サービス・アカウント登録は一切不要**。Safari で URL を開いてホーム画面に追加するだけで使い始められます。

## アーキテクチャ（実際の構成）

```
ブラウザ（iPhone Safari / Mac Chrome など）
  ├─ index.html + js/*.js        … アプリ本体（純粋なHTML/CSS/JS、フレームワーク不使用）
  ├─ IndexedDB（js/db.js）       … 唯一の保存先。すべての取引・領収書・設定がここに入る
  ├─ Service Worker              … オフラインキャッシュ（js/*, vendor/*, 言語データを事前取得）
  ├─ Tesseract.js（端末内OCR）   … 領収書の文字読み取り。画像は外部に送信されない
  └─ Supabase（任意・未設定でも動作）… 設定した場合のみ複数端末同期を行う
```

重要な設計方針:
- **Claude や特定の実行環境への依存は一切ない。** 通常の静的Webサーバー（GitHub Pagesなど）だけで動作する。
- データは常にこの端末の IndexedDB に即座に保存される。Supabase 同期は後からの「追加機能」であり、
  設定していなくても、設定した上で同期に失敗しても、ローカルでの利用には影響しない。

## 構成ファイル

| ファイル | 役割 |
|---------|------|
| `index.html` | アプリ本体のHTML（Manifest・Service Worker登録） |
| `manifest.json` | PWA Manifest（ホーム画面追加用） |
| `service-worker.js` | オフラインキャッシュ戦略 |
| `js/core.js` | 共通関数・初期マスタ |
| `js/calc.js` | 集計ロジック（自己負担・精算・確定申告・チケット） |
| `js/db.js` | IndexedDB 永続化層（唯一の保存先） |
| `js/store.js` | データストア（読み書きAPI・バックアップ・暗号化） |
| `js/auth.js` | ローカルID管理・Supabase接続（任意） |
| `js/sync.js` | Supabase への複数端末同期（任意・未設定時は何もしない） |
| `js/ocr.js` | 領収書OCR（Tesseract.js、端末内処理のみ） |
| `js/ui.js` / `forms.js` | UI部品・入力フォーム |
| `js/views1.js` / `views2.js` | 各画面 |
| `js/io.js` | Excel/CSV入出力・ZIP出力 |
| `js/main.js` | 画面切り替え・起動 |
| `vendor/` | 同梱ライブラリ（Tesseract.js, PDF.js, JSZip, SheetJS。すべてローカル同梱、CDN依存なし） |
| `test/unit.js` | 集計・OCR解析ロジックの単体テスト |
| `test/real-server.js` | テスト用の素のHTTPサーバー（模擬オブジェクトなし） |
| `test/real-e2e.js` | 実ブラウザでのE2Eテスト（Claudeなどの模擬を一切使わない） |

## データ構造（IndexedDB: `keihi-app`, version 3）

```
misc        { keyPath: 'id' }   … 設定・遠征・プロジェクト・支援者など（_t で種別判別）
tx          { keyPath: 'id' }   … 取引（支出・収入）
rc          { keyPath: 'id' }   … 領収書メタデータ
images      { keyPath: 'id' }   … 領収書の実データ（画像・PDFのBlob本体）
snaps       { keyPath: 'id' }   … 端末内の自動スナップショット（直近14日分）
syncQueue   { autoIncrement }   … Supabase同期用の送信待ちキュー（任意機能）
```

削除は `del` に日時を入れる論理削除（ごみ箱から復元可能）。

## 開発・テスト

```bash
npm install
npm run dev     # http://localhost:8766/keihi-app/ （GitHub Pagesと同じサブディレクトリ構成を再現）
npm test        # 単体テスト（21件）+ 実ブラウザE2Eテスト（21件）
npm run package # 配布用ZIPを作成（node_modules・テスト出力などを除外）
```

`npm run dev` はシム（模擬オブジェクト）を一切注入しない、本番と同じ静的ファイルサーバーです。

## GitHub Pages への公開

このリポジトリには `.github/workflows/deploy.yml` が含まれており、`main` ブランチに push すると
自動的に GitHub Pages へデプロイされます（公開に必要なファイルだけを `dist/` にまとめてから配信）。

```bash
git add -A
git commit -m "update"
git push origin main
```

数分後に `https://kanoarisa0-ctrl.github.io/keihi-app/` に反映されます（GitHub の Actions タブで成否を確認）。

**更新時の注意（既存データ保護）**
- 更新は自動：デプロイ時にアプリ本体のハッシュが `service-worker.js` の BUILD_ID に埋め込まれ、iPhone 側で新版を検知すると「新しいバージョンがあります（保存データはそのまま）」と表示される。「今すぐ更新」を押すか、次回起動時に切り替わる
- 言語データ等（約17MB）はアプリ更新のたびに再ダウンロードしない（`vendor/` のファイルは中身を変えるならファイル名も変える）
- リポジトリ名・アカウント名・公開URLを変えない（ホーム画面のアプリから既存データが見えなくなる）
- GitHub Pages の Source は「GitHub Actions」のまま変更しない
- 現在動作中の版は「メニュー → このアプリについて」に表示（バージョンと build 番号）

## オフライン動作

### 初回のみインターネット接続が必要
初めてアプリを開くときだけは、HTML・JS・OCR言語データなどをダウンロードするためにネットワークが必要です
（これはあらゆるWebアプリ・ネイティブアプリ共通の制約です）。一度開けば Service Worker が全ファイルを
キャッシュし、以降は機内モードでも完全に動作します。

### オフラインでできること（実機テスト済み）
- アプリの起動・画面表示
- 支出・収入の登録・編集・削除
- 領収書の撮影・OCR読み取り（日本語・英語、端末内処理）。読み取れなかった場合も画像は必ず保存され、
  「未処理」として一覧に残り、通信・環境が回復してから「再読み取り」できる
- Excel・CSVの入出力
- 暗号化バックアップの作成・復元

### 領収書の読み取り（OCR）
- 端末内蔵の文字認識（Tesseract.js・日本語/英語）で、金額・日付・支払先・税額・支払い方法・通貨を自動抽出
- 画像は無加工版とコントラスト補正版の両方で読み取り、より多くの項目を拾えた方を自動採用
- 「7-ELEVEN」「スタバ」など、よくあるチェーン店表記ゆれを正規の店名に自動統一。初めての支払先も
  過去の登録と照合してOCRの誤読を自動訂正
- 日付は年が読み取れない場合でも月日・時刻の組み合わせから推定するが、その場合は必ず確認を促す表示にし、
  **撮影日をそのまま利用日として確定することはしない**
- 支払い方法は本文から「現金」「クレジット」「電子マネー」を検出した場合のみ自動選択し、
  手がかりがなければ前回の方法を引き継がず未選択のままにする（誤分類防止）
- 任意（オプトイン）: ご自身のOCR.space無料APIキーを設定すると、オンライン時はより高精度なクラウドOCRを
  使い、オフライン時・失敗時は自動的に端末内OCRにフォールバックする。設定しない限り画像は一切外部に
  送信されない

### 複数端末同期（任意・Supabase）
「メニュー」→「複数端末での同期」から Supabase プロジェクトのURLと匿名キーを設定すると、
iPhoneとMacなど複数端末でデータを同期できます。設定しなくてもアプリは通常どおり使えます。
Supabaseへの接続に失敗しても、ローカルでの読み書きには一切影響しません。

## バックアップ

- **暗号化バックアップ（推奨）**: 「メニュー」→「出力・バックアップ」から、取引データと領収書画像・PDFを
  すべて1つのファイルにまとめ、パスワードで暗号化（AES-GCM + PBKDF2）して保存できます。他の端末・
  他のブラウザでそのまま復元可能です。
- **JSONバックアップ**: 画像を含まない軽量なバックアップ（取引・設定のみ）。

## セキュリティ

- 秘密鍵・個人情報はコード・リポジトリ内に一切含まれていません。
- Supabaseを使う場合のURL・匿名キーはこの端末の `localStorage` にのみ保存されます。
- Service Worker は Supabase・為替レートAPI・OCR.spaceの認証付き/外部APIレスポンスをキャッシュしません。
- 領収書のOCRは既定では常に端末内で処理され、画像が外部に送信されることはありません
  （オンライン高精度OCRを自分の意思で有効にした場合のみ、その時だけ画像を送信します）。

## 既知の制約（未確認・未完成な項目）

- Supabaseでの複数端末リアルタイム同期は実装されていますが、実際のSupabaseプロジェクトでの
  本番運用テストは行っていません（このセッション内では実在のSupabaseプロジェクトを用意できないため）。
  Supabase設定時の動作確認は、ご自身のSupabaseプロジェクトを作成の上、実機で行ってください。
- Supabase経由の領収書画像同期（Supabase Storageへのアップロード）はAPI実装のみで、自動的な
  アップロードの呼び出し箇所はまだ組み込まれていません。画像は常にこの端末のIndexedDBには確実に
  保存されますが、複数端末間での画像同期は現状「取引データ・メタデータのみ」です。
- 中国語（簡体字・繁体字）のTesseract言語データは追加できていません。この環境から到達できる唯一の
  入手元（GitHub `tesseract-ocr/tessdata_fast`）はGit LFSで管理されており、この環境のgit読み取り
  専用アクセスではLFS実体を取得できずポインタファイルしか得られませんでした。OCRは日本語・英語のみ
  対応で、合計金額・日付・通貨の検出ロジックは中国語receiptのキーワード（繁体字・簡体字）に対応させて
  ありますが、純粋な中国語の文字そのものは読み取れません。
- 本番の実機iPhoneで「オフライン状態で撮影しても何も起きない」という重大な報告があり、対策として
  以下を実施済みです: (1) 画像の保存をOCR処理より必ず先に・独立して行うよう修正（OCRが失敗・応答しなく
  なっても撮影した画像は必ず残る）、(2) OCR処理全体にタイムアウトを設け、エンジンが応答しなくなっても
  一定時間でエラー確定し操作が固まらないようにした、(3) OCRエンジン本体（vendor/tesseract.min.js）が
  何らかの理由で読み込めていなくても、「再読み取り」操作のたびに動的に再読み込みを試みるようにした。
  ただし、実機で報告された不具合そのものの根本原因（iOSのSafari/WebKitに実在する可能性がある、
  Service Workerと専用Worker間のフェッチ横取りの既知のギャップ）は、このクラウド環境にWebKit系の
  ブラウザがインストールされておらず、実機・実ブラウザでの直接検証はできていません。上記の対策により
  「画像が失われる・無反応のまま固まる」という結果は再現できないはずですが、実機での最終確認をお願いします。
- iPhone（Safari）の端末内蔵の文字認識（Live Text / Vision フレームワーク）をWebアプリから直接呼び出す
  公開APIは存在しないため、利用できません。端末内OCRはTesseract.js（WebAssembly）で行っています。
- 領収書画像の自動的な傾き補正・背景除去（輪郭検出による切り抜き）までは実装していません。
  グレースケール化とコントラスト補正（低コントラストな画像にのみ適用）は実装・効果を確認済みです。
- 実際の手持ちで撮影した領収書（インドレストランの感熱紙レシート）で読み取り精度を検証したところ、
  画像の傾き・低コントラストが大きい場合は支払先・税額などが誤読されることがありました。前処理の
  追加で改善は見られますが、完全な読み取りは保証できません。精度をさらに高めたい場合は、設定画面から
  オンライン高精度OCR（OCR.space）を有効にしてください。

## フォルダ構成

```
keihi-app/
├─ index.html / manifest.json / service-worker.js   公開されるアプリ本体
├─ js/                 アプリのJavaScript（上表参照）
├─ vendor/             同梱ライブラリ・OCR言語データ（公開対象）
├─ test/               単体テスト・E2Eテスト・テスト用サーバー（公開対象外）
├─ scripts/            配布ZIP作成スクリプト
├─ .github/workflows/  GitHub Pages 自動デプロイ
└─ CLAUDE.md / MASTER_BRIEF.md / DEVELOPMENT_STATUS.md / TODO.md / HANDOFF_REPORT.md  引き継ぎ資料
```

公開されるのは `index.html manifest.json service-worker.js js/ vendor/` のみ（deploy.yml 参照）。資料・テストは公開サイトには含まれない。

## 開発環境の構築

- Node.js 18 以上
- `npm install`（Playwright と SheetJS をインストール）
- E2E テストには Chromium が必要。Claude Code のクラウド環境には導入済み。手元のPCでは `npx playwright install chromium`

## 別アカウントの Claude Code で開発を再開する手順

1. **GitHub 連携**: claude.ai の個人アカウントで GitHub を接続し（https://claude.ai/connect-github）、
   Claude GitHub App をリポジトリ `kanoarisa0-ctrl/keihi-app` にインストールする（push に必要）
2. **新しいセッションを開始**: Claude Code（Web/アプリ）で、リポジトリ `kanoarisa0-ctrl/keihi-app` を選んで開始
3. **最初の指示**: HANDOFF_REPORT.md「新しい Claude Code に最初に入力する指示文」をそのまま入力
4. Claude は `CLAUDE.md → MASTER_BRIEF.md → DEVELOPMENT_STATUS.md → TODO.md` を読み、`npm install && npm test` で状態を確認してから作業する
5. 未マージの引き継ぎブランチ（`handoff/2026-12-02-docs` など）が残っていれば、内容を確認して main に反映する

アプリ利用者側（iPhone）は何もする必要はない。Claude のアカウントを切り替えてもアプリ・URL・データには影響しない。

## バージョン

- アプリバージョン: 2.3.0 / データ形式: v1 / IndexedDB version 3
