# アスリート収支ノート v2.0 — ローカルファースト PWA

**オフライン対応、個人専用財務管理アプリ**

## 概要

- 🔌 **完全オフライン対応**: インターネット接続不要で起動・利用可能
- 📱 **PWA対応**: iPhone/Macのホーム画面に追加可能
- 💾 **ローカルファースト**: IndexedDBで端末内に完全保存
- 🔄 **オプション同期**: Supabase + Firebase Auth で複数デバイス同期可能（設定時のみ）
- 🔒 **プライベート**: ログイン不要で起動、データは所有者のみアクセス可能
- ⚡ **高速**: Service Worker でファイルをキャッシュ、オフラインで瞬時に起動

## アーキテクチャ

```
iPhone/Mac (ブラウザ)
  ↓
  Service Worker (キャッシュ戦略)
  ↓
  IndexedDB (ローカルデータベース)
  ↓
  [同期キュー] ←→ Supabase (オプション)
```

### データフロー

1. **オフライン時**: IndexedDB + ローカルメモリのみで動作
2. **オンライン時**: 同期キュー経由で Supabase と同期
3. **アプリ再起動**: IndexedDB から自動復元
4. **複数デバイス**: Supabase Realtime で同期（設定時）

## 構成

| ファイル | 役割 |
|---------|------|
| `index.html` | PWA HTML（Manifest, Service Worker登録） |
| `manifest.json` | Web App Manifest（ホーム画面設定） |
| `service-worker.js` | Service Worker（キャッシュ戦略） |
| `.env.example` | 環境変数テンプレート |
| `js/core.js` | 共通関数・初期マスタ（カテゴリー、通貨など） |
| `js/calc.js` | 集計ロジック（自己負担、精算、確定申告、チケット） |
| `js/db.js` | IndexedDB + Supabase統合層（新規） |
| `js/store.js` | データストア・同期管理（修正予定） |
| `js/ocr.js` | 領収書OCR（Tesseract.js 端末内処理） |
| `js/ui.js` / `forms.js` | UI部品、フォーム |
| `js/views1.js` / `views2.js` | 各画面 |
| `js/io.js` | Excel/CSV入出力 |
| `js/main.js` | 画面切り替え・起動 |
| `vendor/` | 同梱ライブラリ（Tesseract, PDF.js, JSZip等） |
| `test/` | ユニットテスト・E2Eテスト |

## データ構造（IndexedDB）

IndexedDB スキーマ（`keihi-app`, version 2）:

```javascript
{
  misc: {},           // 設定、遠征、プロジェクト、支援者など
  tx: { keyPath: 'id' },   // 取引（支出/収入）
  rc: { keyPath: 'id' },   // 領収書
  im: { keyPath: 'id' },   // 画像ストレージ
  settings: {},            // ユーザー設定
  syncQueue: { autoIncrement: true },  // 同期待機キュー
  images: { keyPath: 'assetId' },      // 画像メタデータ
}
```

削除は `del` に日時を入れる論理削除（ごみ箱）。

## テスト

```bash
npm install
npm run dev           # http://localhost:8765 (テストサーバー)
npm run test          # 単体テスト + E2Eテスト
```

## 更新（アップデート）手順

1. ローカルでコード修正、`js/core.js` の `APP_VERSION` を上げる
2. `npm run test` でテスト実行
3. `git add . && git commit -m "..."` でコミット
4. `git push origin main` で GitHub にプッシュ
5. GitHub Pages が自動デプロイ（数分待機）
6. ユーザーへは手動で再読み込みを促す（PWA の自動更新は不確実）

---

## 本番セットアップ（ユーザー操作）

### 1. GitHub リポジトリ作成（iPhone で実施可能）

以下の手順を iPhone Safari で実施してください:

1. [GitHub.com](https://github.com) にアクセス、個人アカウント作成
2. 右上 `+` メニュー → "New repository"
3. Repository name: `keihi-app`
4. Description: "Personal Finance Management App"
5. Public（公開OK、個人情報は入らないので安全）
6. ✓ "Add a README file"
7. "Create repository"

### 2. Supabase セットアップ（クラウド同期が必要な場合）

以下は **後で** 設定可能です（ローカルのみなら不要）:

1. [Supabase.com](https://supabase.com) にアクセス、個人アカウント作成
2. "New project" → Organization 作成
3. Project name: `keihi-app`, Password 設定
4. Region: `Tokyo`（日本から推奨）
5. プロジェクト作成完了
6. Settings → API → Project URL and Keys コピー
7. `.env.local` ファイル作成:
   ```
   VITE_SUPABASE_URL=https://your-project.supabase.co
   VITE_SUPABASE_ANON_KEY=your-anon-key
   ```

### 3. GitHub Pages デプロイ

GitHub にソースコードを push 後、自動で `https://your-username.github.io/keihi-app` で公開됩니다.

---

## オフライン動作ガイド

### 初回セットアップ（要インターネット）

1. Wi-Fi に接続してアプリを開く
2. Service Worker がインストール、ファイルがキャッシュされる
3. 完了メッセージが表示される

### オフライン時の操作

✅ **できること**:
- アプリ起動・ホーム表示
- 領収書撮影・読み取り・保存
- 支出・収入登録
- データ編集・削除
- 検索・分析
- Excel/CSV 出力

❌ **できないこと**（同期が必要）:
- Supabase へのデータ送信
- 複数デバイス同期
- 新規画像アップロード

---

## セキュリティ

### 個人情報の保護

- `.env.local` は `.gitignore` で除外（GitHub に保存されない）
- Supabase API キーは **anon public key** のみ（読み書き制限）
- 領収書画像は端末内に保存
- バックアップは暗号化してローカルダウンロード

### Row Level Security（RLS）設定

Supabase を使用する場合、以下を設定してください（SQL Editor で実行）:

```sql
-- ユーザーのデータのみアクセス可能
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can access their own transactions"
  ON transactions FOR ALL
  USING (auth.uid() = user_id);
```

---

## トラブルシューティング

### オフラインでアプリが起動しない

**原因**: Service Worker がキャッシュを作成できていない

**対応**:
1. 初回は必ず **Wi-Fi に接続** してアプリを開く
2. ブラウザのデベロッパーツール → Application → Service Workers で状態確認
3. キャッシュサイズ: Storage → Cache Storage で確認

### データが保存されない

**原因**: IndexedDB のクォータが満杯

**対応**:
1. 設定 → ストレージ管理 で容量確認
2. 大きな画像を削除
3. バックアップを作成して復元

### iPhone でホーム画面に追加できない

**原因**: Safari でのみ対応（Chrome 不可）

**対応**:
1. Safari でアプリを開く
2. 下部メニュー → 共有 → "ホーム画面に追加"
3. ホーム画面に「収支ノート」が追加される

---

## 無料運用での注意

| サービス | 無料枠 | 備考 |
|---------|-------|------|
| **GitHub Pages** | 無制限 | 100GB/月転送量制限なし |
| **Supabase DB** | 500MB | 50,000リクエスト/月 |
| **Supabase Storage** | 1GB | 50,000読み込み/月 |
| **Tesseract.js OCR** | 無料 | 端末内処理のみ |

**推奨**: 画像は端末内保存を優先し、Supabase ストレージ使用を最小化

---

## よくある質問

### Q: Claudeにログインが必要？
**A**: いいえ。ログイン不要で起動・利用できます。

### Q: オフラインで本当に全機能が使える？
**A**: はい。ただし Supabase への同期は不可。複数デバイス間の同期が必要な場合のみ Wi-Fi 接続後に実行。

### Q: 2026年の Excel データは移行できる？
**A**: はい。メニュー → インポート で Excel ファイルを読み込み可能です。

### Q: 会社のClaudeアカウントが使えなくなったら？
**A**: 問題ありません。ローカルデータはそのまま利用可能。同期機能だけが止まります。

### Q: データを PC/Mac にバックアップできる？
**A**: はい。メニュー → バックアップ → "全データをバックアップ" で JSON ダウンロード。

---

**Version**: 2.0.0  
**Last Updated**: 2026-12-02  
**GitHub**: https://github.com/YOUR_USERNAME/keihi-app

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
