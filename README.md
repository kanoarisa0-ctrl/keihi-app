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
npm test        # 単体テスト（13件）+ 実ブラウザE2Eテスト（10件）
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

数分後に `https://<ユーザー名>.github.io/keihi-app/` で公開されます。

## オフライン動作

### 初回のみインターネット接続が必要
初めてアプリを開くときだけは、HTML・JS・OCR言語データなどをダウンロードするためにネットワークが必要です
（これはあらゆるWebアプリ・ネイティブアプリ共通の制約です）。一度開けば Service Worker が全ファイルを
キャッシュし、以降は機内モードでも完全に動作します。

### オフラインでできること（実機テスト済み）
- アプリの起動・画面表示
- 支出・収入の登録・編集・削除
- 領収書の撮影・OCR読み取り（日本語・英語、端末内処理）
- Excel・CSVの入出力
- 暗号化バックアップの作成・復元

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
- Service Worker は Supabase の認証付きAPIレスポンスをキャッシュしません。
- 領収書のOCRは常に端末内で処理され、画像が外部に送信されることはありません。

## 既知の制約（未確認・未完成な項目）

- Supabaseでの複数端末リアルタイム同期は実装されていますが、実際のSupabaseプロジェクトでの
  本番運用テストは行っていません（このセッション内では実在のSupabaseプロジェクトを用意できないため）。
  Supabase設定時の動作確認は、ご自身のSupabaseプロジェクトを作成の上、実機で行ってください。
- Supabase経由の領収書画像同期（Supabase Storageへのアップロード）はAPI実装のみで、自動的な
  アップロードの呼び出し箇所はまだ組み込まれていません。画像は常にこの端末のIndexedDBには確実に
  保存されますが、複数端末間での画像同期は現状「取引データ・メタデータのみ」です。

## バージョン

- アプリバージョン: 2.1.0 / データ形式: v1
