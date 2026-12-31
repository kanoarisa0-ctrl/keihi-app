# 公開・更新・復旧ガイド（DEPLOYMENT_GUIDE）

MY FINANCE を公開・更新する方法、利用者の端末（iPhone のホーム画面アプリ）へ更新が届く仕組み、問題が起きたときの戻し方をまとめます。
（旧 SETUP_GUIDE.md の内容をこのファイルに統合しました。初期構築手順は現在は不要です）

---

## 1. 公開の構成（変更禁止の項目あり）

| 項目 | 値 | 変更 |
|---|---|---|
| 公開URL | `https://kanoarisa0-ctrl.github.io/keihi-app/` | **禁止**（変えると別のアプリ扱いになり、ホーム画面のアプリから既存データが見えなくなる） |
| リポジトリ | GitHub `kanoarisa0-ctrl/keihi-app`（公開リポジトリ） | 名前・所有者の変更**禁止** |
| 公開方法 | GitHub Pages（Settings → Pages → Source: **GitHub Actions**） | 変更禁止 |
| 自動公開 | `.github/workflows/deploy.yml`：`main` に push すると公開 | — |
| 公開されるファイル | `index.html` `manifest.json` `service-worker.js` `js/` `vendor/` `icons/` のみ（資料・テスト・`worker/` は公開されない） | — |
| PWA | `manifest.json` の `start_url: "./"`・`scope: "./"`、`id` は無し、アイコン `icons/` | `start_url`・`scope`・アイコンの変更、`id` の追加は**禁止**（ホーム画面のアプリを作り直す必要が出る） |
| データ | 利用者の端末の IndexedDB `keihi-app`（version 3）と localStorage | DB名の変更・version を下げる・ストア削除は**禁止**（DATA_SCHEMA.md） |

**`main` への push ＝ 即本番（ユーザーの iPhone に配信）**。開発はブランチで行い、テスト全件合格・ユーザーの暗号化バックアップ確認の後に `main` へ反映します。

## 2. 公開の手順（毎回）

> **いま（2026-12-31）：`develop` に公開を保留している機能は無い。1/19 以降の v2.20.0 は、本人の承認の後に PR #49（`develop` → `main`）で公開する**（本人の手順は docs/WITHOUT_CLAUDE.md 3章）。本番だけを急いで直すときは、下の段落の `release/vX.Y.Z` の方法を使う。
>
> **（経緯。K-41 は 2026-12-23 に v2.17.0 で公開済みなので、この制限は終わった）** **2026-12-22〜：`develop` には公開保留の PRIVATE STUDIO 用の書き出し（K-41）が入っている。公開条件がそろうまで `develop` を `main` に反映しない。** 本番の修正だけを公開するときは、`main` から `release/vX.Y.Z` を作る（PROGRESS.md 3章 5a）。その場合、下の 1 と 5 の `develop` は `release/vX.Y.Z` に読み替え、公開後に `main` を `develop` に取り込む。K-41 を公開するときの手順・確認・戻し方は docs/RELEASE_STUDIO_EXPORT.md

1. 作業用ブランチ（`develop` から作成）で変更 → `develop` 宛てのプルリクエスト → `develop` に集める（2026-12-10〜、PROGRESS.md 3章）。公開する内容は `develop` で `node --check js/*.js` → `npm test`（全ファイル合格）。`worker/` を変えたら `npm run test:worker`
2. 版数を上げる（機能追加時）：`js/core.js` の `APP_VERSION`、`service-worker.js` の `APP_VERSION`、`package.json` の `version` を**同じ値**に（単体テストで検査）
3. CHANGELOG.md・HANDOFF.md ほか関連資料を更新
4. **ユーザーに暗号化バックアップの作成を依頼し、完了の連絡と明示的な「公開して」の指示を受ける**（USER_GUIDE.md / BACKUP_GUIDE.md）。並行作業の都合で無断で `main` に反映しない
5. `main` に反映（fast-forward またはマージコミット。**force push 禁止**）
   ```bash
   git checkout main && git pull
   git merge --no-ff develop           # またはプルリクエストでマージ（2026-12-09 までは feature/update-management から）
   git push origin main
   ```
6. GitHub の Actions タブで「Deploy to GitHub Pages」が成功したことを確認
7. 公開URLを開き、起動と版数（メニュー → 設定 →「このアプリについて」）を確認
8. HANDOFF.md 0章に、版・日時・PR の番号・マージコミットを書く（戻すときの目印。タグは使っていない）

## 3. 利用者の端末への更新の届き方（PWA）

- `service-worker.js` がアプリの全ファイルをキャッシュし、オフラインでも起動する
- 公開時に GitHub Actions がアプリ本体の内容ハッシュを `service-worker.js` の `BUILD_ID` に埋め込む（`const BUILD_ID = 'dev';` の行の形を変えないこと）
- アプリのファイルが変わると、**利用者の端末で自動的に最新版に切り替わる**（v2.14.1〜、`js/updater.js`）：起動・再開（画面に戻る）のたびに `service-worker.js` を HTTP キャッシュなしで確認 → 新しい Service Worker が届く → 操作の途中でなければ自動で切り替え（途中なら終わるまで待ち、「新しいバージョンがあります」と「今すぐ更新」を表示）。v2.14.0 以前の画面からは、新しい Service Worker がすぐ有効になって画面を読み込み直す
- 公開時に `version.json`（`{"version","build"}`）も作る（deploy.yml）。アプリはこれと動いている版を比べ、準備できない状態（ファイルの取得の失敗など）を設定画面に表示する。Service Worker はこのファイルをキャッシュしない
- **手動でキャッシュ名を上げる必要はない**。資料だけの変更では BUILD_ID は変わらない
- Service Worker が消すのはこのアプリのキャッシュ（`keihi-app-*` / `keihi-vendor-*` / `keihi-dynamic-*` と旧 `v*:static`）だけ。**IndexedDB・localStorage には触れない**（データは更新で消えない）
- `vendor/` のライブラリは不変扱い（中身を変えるときはファイル名を変える）。`js/`・`vendor/` にファイルを追加したら `service-worker.js` の APP_ASSETS / VENDOR_ASSETS に追加（漏れは単体テストで検出）
- **PWA の再インストールは不要**（URL・manifest の start_url/scope/アイコンを変えない限り）

## 4. 不具合が出たときの戻し方（復旧）

データは端末にあるため、アプリのコードを戻してもデータは消えません（ただし新しい版でデータ形式を変えた場合は、古い版が新しい項目を無視するだけで読めることを事前に確認しておく。DATA_SCHEMA.md「スキーマ変更のルール」）。

1. 直前の正常な版を確認：`git log --oneline origin/main` またはタグ（`git tag`）。**v2.4.0 公開直前の本番（v2.2.0）はブランチ `release/v2.2.0` に保存済み**（コミット `1fd060b`。v2.4.0 への反映は早送りマージなので、戻すときは `git revert --no-edit 1fd060b..<v2.4.0 の最後のコミット>` で v2.2.0 以降の変更を打ち消すか、`git checkout release/v2.2.0 -- .` で中身を戻して新しいコミットとして push する）
   - v2.4.0 → v2.2.0 に戻しても、v2.4.0 で作ったデータ・画像はそのまま v2.2.0 で読めることを test/migrate-e2e.js M1 で確認済み（DB version 3 のまま。新しい項目は旧版が無視する）
2. **履歴を書き換えずに戻す**（force push は禁止）：
   ```bash
   git checkout main && git pull
   git revert --no-edit <問題のコミット>     # マージコミットなら: git revert -m 1 <マージコミット>
   git push origin main
   ```
3. Actions の成功を確認 → 利用者の端末は次に開いた（戻った）ときに自動で切り替わる
4. 端末側で画面が開かない場合：ホーム画面のアプリを**削除しない**。Safari で公開URLを開き直す／しばらく待って再度開く。データが見えない場合は BACKUP_GUIDE.md の復元手順へ
5. 原因・対処を CHANGELOG.md と HANDOFF.md「既知の不具合」に記録

GitHub Actions が使えない場合の一時対応：リポジトリの Settings → Pages の設定は変えずに、Actions の「Re-run」または `workflow_dispatch`（Actions タブの「Run workflow」）で再実行。

## 5. 開発環境

- 必要なもの：Node.js（18 以上）、Git。ビルド工程は無い（HTML/CSS/JS をそのまま公開）
- 起動（ローカル確認）：`node test/real-server.js 8080 /keihi-app` → `http://localhost:8080/keihi-app/`
- テスト：`npm install`（Playwright）→ `npm test`。詳細は TEST_GUIDE.md
- iPhone の Safari に近い確認：`npx playwright install webkit`（WebKit。クラウド環境ではネットワーク許可が必要な場合あり）
- 本番と別の確認用環境（プレビュー）：本番以外のアドレスで開くと自動的に「プレビュー版」になり、保存場所が本番と別（保存できない環境ではメモリ）。サンプルデータを入れられる（`js/preview.js`）。本番データには一切影響しない

## 6. 任意の外部サービス（未設定でもアプリは動く）

| サービス | 用途 | 設定場所 | 手順 | 費用 |
|---|---|---|---|---|
| **Cloudflare（いま使っている同期先。2026-12-28〜）** | iPhone と Mac の同期（画像・PDF含む）。中継サーバーと同じ場所 | アプリの設定画面（URL を端末に保存）、サーバーの設定は Cloudflare | `docs/cloudflare/SYNC_SETUP.md` | 無料プラン |
| Supabase（予備。使っていない） | iPhone と Mac の同期（画像・PDF含む） | アプリの設定画面（URL・公開キーを端末に保存） | `docs/supabase/SETUP.md` | 無料プラン |
| Cloudflare Workers | Claude API の中継サーバー（APIキーはここだけに保存）。2026-12-14 から同期サーバー（Durable Object `SyncStore`）も同じ所に置く | `worker/`（`wrangler secret` または Cloudflare の画面の Secret）。公開は Mac の `npx wrangler deploy` か、`deploy/worker` ブランチへの push で GitHub Actions（`.github/workflows/deploy-worker.yml`、リポジトリのシークレット `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`。2026-12-14〜） | `worker/README.md` | 無料プラン |
| Anthropic（Claude API） | 領収書のAI読み取り | Cloudflare の暗号化シークレット | `worker/README.md` | 1枚 約0.1〜0.2円、月上限1ドル（上位プランのAPIクレジット利用可） |
| OCR.space | 予備の読み取り（任意） | アプリの設定画面 | — | 無料枠 |
| frankfurter.app | 為替レート（キー不要） | 不要 | — | 無料 |

環境変数・秘密情報の一覧は `.env.example`。**秘密情報をリポジトリ・資料に書かない**（SECURITY.md）。

## 7. アカウント・権限の分離

- GitHub・Cloudflare・Anthropic・Supabase はすべて**個人アカウント**で作成・所有する（会社のアカウント・メールは使わない）
- 開発用の Claude（個人・会社どちらでも）には **GitHub リポジトリへのアクセスだけ**を渡す。利用者の実データ・領収書画像・APIキーは渡さない（コードと資料・テスト用のダミーデータだけで修正できる構成）
- コミットの作成者は `kanoarisa0-ctrl` / `363140584+kanoarisa0-ctrl@users.noreply.github.com`（会社のメールアドレス禁止）
- 会社の Claude アカウントから開発する場合も、push 権限は個人の GitHub 側で付与・取り消しする（HANDOFF.md「アカウント切り替えの手順」）
