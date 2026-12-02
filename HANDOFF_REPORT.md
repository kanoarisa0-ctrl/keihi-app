# 引き継ぎ完了報告書（アカウント移行）

**作成日**: 2026年12月2日（旧版を実コード検証のうえ全面改訂）
**対象**: 会社の Claude アカウント → 個人の Claude（Ultra）アカウントへの開発移行

> 旧版の本報告書には、存在しないパス（`/home/user/keihi-app-v2`）、未確認なのに「正常」とした本番状況、
> 「会社情報なし」とした誤りがありました。本版で訂正しています。

---

## 1. プロジェクトの保存場所

| 項目 | 内容 |
|---|---|
| 正本（唯一の保存場所） | GitHub `https://github.com/kanoarisa0-ctrl/keihi-app`（公開リポジトリ） |
| 本番ブランチ | `main`（引き継ぎ資料を反映済み。アプリ本体の最終変更は `2e23c5f`＝v2.2.0） |
| 引き継ぎ資料の更新ブランチ | `handoff/2026-12-02-docs`（push 済み・main に反映済み） |
| 公開URL（PWA） | `https://kanoarisa0-ctrl.github.io/keihi-app/`（変更しない） |
| 作業時のローカルパス | Claude Code クラウド環境では `/home/user/keihi-app`（セッションごとに新しく取得される一時領域。保存場所ではない） |
| ユーザーの実データ | iPhone の Safari（ホーム画面アプリ）内の IndexedDB / localStorage のみ。GitHub・Claude には無い |

## 2. 保存・確認したファイル

- 未コミットの変更：**なし**（移行準備開始時点で working tree clean、`main` = `origin/main`）
- ソースコード：全て GitHub `main` に保存済み（index.html, manifest.json, service-worker.js, js/×15, vendor/, test/, scripts/, .github/workflows/deploy.yml, package.json, package-lock.json）
- 今回更新した資料：
  - `CLAUDE.md`（目的・ユーザーの優先順位・開発ルール・データ管理・禁止事項）
  - `README.md`（テスト件数の訂正、フォルダ構成、開発環境、更新時の注意、別アカウントでの再開手順）
  - `MASTER_BRIEF.md`（会社メールアドレス・実物領収書の住所/電話の削除、未確定仕様と移行時の指示を追記）
  - `DEVELOPMENT_STATUS.md`（実コード検証に基づき全面改訂。要望と実装状況の対照表）
  - `TODO.md`（優先順位付き作業、最初に取り組む作業）
  - `SETUP_GUIDE.md`（初回手順をやり直さない旨の注意、誤った記載の訂正）
  - `HANDOFF_REPORT.md`（本書）
- アプリのコード：**一切変更していない**

## 3. 現在の開発状況（要約）

- テスト：単体 20/20、E2E 19/19 PASS（2026-12-02 移行準備環境で実行）
- 実装済み：領収書撮影・保存（画像はOCRより先に保存）、端末内OCR、OCR.space任意連携、ボタン選択UI、連続撮影、外貨の自動円換算、精算・Excel/CSV/ZIP出力、遠征・プロジェクト管理、収支・確定申告集計、応援チケット、暗号化バックアップ
- 一部実装：Supabase同期（未検証・画像同期は未接続）、オンライン復帰時の処理（同期のみ）、収入区分はドロップダウンのまま
- 未確認：**iPhone 実機でのオフライン撮影**、公開URLへの v2.2.0 反映、実物領収書でのOCR精度
- 詳細：DEVELOPMENT_STATUS.md

## 4. 公開中のPWAと開発中バージョンの違い

- 開発中（`main`）＝ v2.2.0 相当（`2e23c5f`）。以降のコミットは資料のみで、公開されるファイル（index.html, manifest.json, service-worker.js, js/, vendor/）は `2e23c5f` から変わっていない
- 公開版は `2e23c5f` の内容を反映済み（GitHub Actions の最新デプロイ `2f9678b` が成功していることを、個人アカウント連携後に確認）
- 未公開の開発途中コード：**なし**

## 5. データ保護

- Claude のアカウント切替は、iPhone のアプリ・URL・保存データに **一切影響しない**（データは端末内にあり、アカウントとは無関係）
- データが失われる可能性があるのは「URL・リポジトリ名の変更」「IndexedDB 名や構造の破壊的変更」「Safari のWebサイトデータ削除」「アプリをホーム画面から削除」の場合。CLAUDE.md にルール化済み
- **推奨**：開発再開前に、iPhone アプリの「メニュー → 出力・バックアップ」で **暗号化バックアップ** を作成し、iCloud Drive 等に保存してください（パスワードは別途安全に保管）

## 6. 移行対象から除外した情報・要注意事項

| 内容 | 対応 |
|---|---|
| 会社のメールアドレス（MASTER_BRIEF.md 本文） | **削除済み** |
| 会社のメールアドレス（既存11コミットの作成者情報） | 履歴は未変更（書き換えには force push が必要で、ユーザーの判断が必要）。TODO.md P0 参照 |
| 実物領収書の店舗住所・電話・金額（MASTER_BRIEF.md） | 削除済み |
| 実物レシートのOCR結果を模したテキスト（test/unit.js） | テストに必要なため未変更。匿名化するかユーザー確認待ち |
| APIキー・パスワード・トークン | リポジトリ・履歴ともに無し（OCR.space キー、Supabase 設定は利用者の端末内のみ） |
| 旧アカウントでの会話履歴そのもの | 移行不可（Claude のアカウント間で会話は移せない）。内容は MASTER_BRIEF.md に要約済み（再構成のため、不明点はユーザーに確認） |
| 実物の領収書画像 | リポジトリに無し。移行もしない |

## 7. 新しい Claude Code で再開する具体的な手順

1. 個人アカウントで claude.ai にログイン
2. **GitHub を接続**：https://claude.ai/connect-github で GitHub アカウント `kanoarisa0-ctrl` を接続し、Claude GitHub App を `keihi-app` リポジトリにインストール（これが無いと Claude は push できない）
3. Claude Code（Web / アプリ）で新しいセッションを作成し、リポジトリ `kanoarisa0-ctrl/keihi-app` を選択
4. 下記「最初に入力する指示文」を入力
5. Claude の確認結果を見て、TODO.md の P0（バックアップ・iPhone実機確認・会社メールの扱い）に回答する

## 8. 新しい Claude Code に最初に入力する指示文

```
このリポジトリは「MY FINANCE」（旧称: アスリート収支ノート。経費管理・経費精算PWA）です。別アカウントから引き継いで開発を再開します。

まず CLAUDE.md → MASTER_BRIEF.md（特に「K. 開発要件（2026-12-02 確定）」）→ DEVELOPMENT_STATUS.md → TODO.md を読み、次を守ってください。K節の仕様は決定済みなので、改めて一から確認しなくてよいです。
- ゼロから作り直さない。実装済み機能を不用意に変更しない。既存データを絶対に消さない
- 公開URL https://kanoarisa0-ctrl.github.io/keihi-app/ と同じPWA・同じリポジトリを使い続ける
- 不明点は推測で仕様変更せず、私に質問する
- APIキー・個人情報・会社情報・実物の領収書画像をGitHubに入れない

最初に git の状態確認、npm install、cd worker && npm install、npm test（単体・E2E・AI E2E）と npm run test:worker を行い、その後 TODO.md の「ユーザーの操作・承認が必要なこと」と「次に取り組む作業」に沿って進めてください。
- コミットは noreply アドレス（CLAUDE.md 記載）で行い、承認なしに force push しない。Git の過去履歴は書き換えない
- 有料サービスの契約・APIキー取得は事前に私の承認を得る
- 機能の状態は「実装済み／自動テスト済み／実機未確認」を区別して DEVELOPMENT_STATUS.md に記録し、作業の区切りごとに引き継ぎ資料を更新する
- アプリ本体を変更して main に反映する前に、バックアップ作成を私に依頼する

私の最終目的は、アスリートとしての事務作業（特に領収書管理・経費精算・収支管理）にかかる時間を大幅に削減することです。見た目より、毎日使える安定した実用アプリを優先してください。
```

## 9. 移行時の注意事項

- リポジトリ名・GitHub ユーザー名・Pages 設定を変更しない（URLが変わるとホーム画面アプリから既存データが見えなくなる）
- アプリを iPhone のホーム画面から削除しない。Safari の「履歴とWebサイトデータを消去」をしない
- GitHub 上のブランチは `main` のみで、未コミットの変更はなし。ただし **旧アカウントの Claude セッション内に未 push の作業が残っていたかは、こちらから確認できない**（旧資料では push 済みと記載）。旧アカウントにまだアクセスできる場合は、最後のセッションで `git status` が clean だったか確認してください
- 公開リポジトリのため、コミットされた内容は誰でも閲覧可能

---
**本番URL**: https://kanoarisa0-ctrl.github.io/keihi-app/
**リポジトリ**: https://github.com/kanoarisa0-ctrl/keihi-app
