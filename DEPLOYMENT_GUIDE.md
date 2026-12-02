# アスリート収支ノート v2.0 セットアップガイド

**初回セットアップ手順（iPhone で実施可能）**

> ⚠️ 2026-12-02 追記：このガイドは **最初の公開時の手順** で、すでに完了しています（公開URL: `https://kanoarisa0-ctrl.github.io/keihi-app/`）。
> 現在のアプリを使い続ける場合、ステップ1〜4を **やり直さないでください**（別URLになると既存データが見えなくなります）。
> また「Supabase セットアップ」の `.env.local` / `VITE_*` 変数は現在のアプリでは使われていません。Supabase を使う場合はアプリの「メニュー → 複数端末での同期」から入力します。

---

## ステップ 1: GitHub リポジトリ作成（5分）

### iPhone Safari で実施:

1. [github.com](https://github.com) を開く
2. 右上 `+` をタップ → "New repository"
3. 以下を入力:
   - **Repository name**: `keihi-app`
   - **Description**: "Personal Finance Management App"
   - **Visibility**: Public（✓ チェック）
   - **Initialize this repository with**: "Add a README file"（✓ チェック）
4. 下の "Create repository" をタップ

**完了**: リポジトリが作成されます

→ URL: `https://github.com/YOUR_USERNAME/keihi-app`

---

## ステップ 2: アプリケーションコードをアップロード

### PC/Mac で実施（必須）:

以下のコマンドを実行してください:

```bash
# 1. ローカルでリポジトリをセットアップ
cd /home/user/keihi-app-v2
git remote set-url origin https://github.com/YOUR_USERNAME/keihi-app.git
git branch -M main
git push -u origin main
```

**完了後**: GitHub ページに最新コードが表示されます

---

## ステップ 3: GitHub Pages を有効化（3分）

このリポジトリには `.github/workflows/deploy.yml`（GitHub Actions によるビルド・公開）が
あらかじめ含まれています。**「Deploy from a branch」ではなく「GitHub Actions」を選んでください。**

### iPhone Safari で実施:

1. GitHub リポジトリを開く（`https://github.com/YOUR_USERNAME/keihi-app`）
2. **Settings** タブをタップ
3. 左メニュー "Pages" をタップ
4. **Build and deployment**:
   - Source: **`GitHub Actions`** を選択（「Deploy from a branch」は選ばない）
5. `main` ブランチに push 済みであれば、Actions タブで自動的にワークフローが実行されます

**完了後**（数分待機後）:
- ページが表示されます: `https://YOUR_USERNAME.github.io/keihi-app/`
- リポジトリの "Actions" タブで緑のチェックマーク ✓ が表示されたら準備完了

---

## ステップ 4: アプリをiPhoneにインストール

### iPhone Safari で実施:

1. `https://YOUR_USERNAME.github.io/keihi-app` にアクセス
2. 下部メニュー → 共有（↑ 矢印アイコン）
3. "ホーム画面に追加"
4. アプリ名: "収支ノート"（デフォルト）→ "追加"

**完了**: ホーム画面に「収支ノート」アイコンが追加されます

---

## ステップ 5: 機内モードでテスト（確認のみ）

### iPhone で実施:

1. ホーム画面から "収支ノート" をタップ
2. 設定 → 機内モードを ON
3. 再度アプリを開く → **起動することを確認**
4. 領収書を撮影してみる（ファイルが保存されることを確認）

---

## ステップ 6: Mac でも同じURLでアクセス

1. Mac の Safari / Chrome で `https://YOUR_USERNAME.github.io/keihi-app` を開く
2. ブックマークに追加（オプション）
3. ホーム画面に追加する場合（Safari on Mac）:
   - Cmd+Shift+D でホーム画面に追加

---

## Supabase セットアップ（クラウド同期が必要な場合のみ）

複数デバイス間でデータを同期したい場合のみ実施してください。ローカルのみの利用なら不要です。

### 後日、以下を実施:

1. [supabase.com](https://supabase.com) にアクセス
2. 個人アカウント作成
3. 新規プロジェクト作成:
   - Organization: 新規作成
   - Project name: `keihi-app`
   - Password: 任意の強力なパスワード
   - Region: `Tokyo`
4. プロジェクト作成完了後、Settings → API → Keys をコピー:
   - Project URL
   - Anon public key
5. `.env.local` ファイルを作成:
   ```
   VITE_SUPABASE_URL=https://your-project.supabase.co
   VITE_SUPABASE_ANON_KEY=your-anon-public-key
   ```
6. ローカルでテスト、コミット、GitHub に push

---

## トラブルシューティング

### Q: "GitHub Pages が見つかりません" エラー

**A**: Settings → Pages を確認
- ✓ Build and deployment の Source が **"GitHub Actions"** になっているか（"Deploy from a branch" ではない）
- ✓ Actions タブで最新のデプロイが成功（緑のチェック）しているか
- **5分待ってから** リロード

### Q: アプリが "このサイトは表示できません" と出る

**A**: URL を確認
- ✓ `https://YOUR_USERNAME.github.io/keihi-app/`（最後に `/`）
- ✓ GitHub ユーザー名は小文字か

### Q: ホーム画面に追加できない

**A**: Safari でのみ対応
- Chrome では追加できません
- Safari でアクセス → 共有 → ホーム画面に追加

### Q: データが保存されない

**A**: ブラウザのプライベートモードを確認
- プライベートモードでは IndexedDB が使えません
- 通常のモードで開いてください

---

## 次のステップ

✅ **完了**:
- アプリは起動・利用可能
- オフラインで動作
- 領収書撮影・登録可能
- Excel インポート・エクスポート可能

📌 **今後のアップデート**:
- 修正・新機能追加時は、ここからお知らせします
- アプリの再読み込みで自動に最新版に更新されます

---

## よくある質問

**Q: 2026年の Excel データはどうやって読み込む？**
A: メニュー → インポート → ファイル選択 → 列の対応 → プレビュー → 取り込み

**Q: バックアップはどうやってする？**
A: メニュー → 出力・バックアップ → "全データをバックアップ" で JSON ダウンロード

**Q: Supabase 同期はいつ設定すればいい？**
A: ローカルで十分なら不要。複数デバイスで同期したい時に設定。

---

**サポート**: README.md / README内のトラブルシューティングセクションを参照してください。
