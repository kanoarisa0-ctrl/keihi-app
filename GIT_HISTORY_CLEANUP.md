# Git履歴から会社のメールアドレスを削除する手順と影響範囲

**作成日**: 2026年12月2日
**状態**: 📝 将来用の手順。**ユーザーの決定（2026-12-02）により、現時点では過去の履歴を書き換えず維持する。** 履歴の書き換え・force push はユーザーから明示的な指示があるまで実行しない

> この資料自体に会社のメールアドレスは記載しない。以下「会社アドレス」と表記する（会社ドメインのメールアドレス）。

---

## 1. 現状調査（2026-12-02）

| 残っている場所 | 件数・内容 |
|---|---|
| コミットの作成者（author）・コミッター（committer） | **11件**（`main` の初版 `e9d5d91` 〜 `2f9678b` のうち、Claude名義の2件を除く全て） |
| ファイルの中身（過去の版） | `MASTER_BRIEF.md` の過去版 2コミット分（`ef8c516`, `2f9678b`）。現在の版からは削除済み |
| コミットメッセージ | なし |
| タグ | なし |
| プルリクエスト | なし（0件） |
| フォーク | なし（0件） |
| GitHub Actions の実行履歴 | 10件（各実行にコミットの作成者情報が表示される） |

今後のコミットは GitHub の noreply アドレス（`363140584+kanoarisa0-ctrl@users.noreply.github.com`）を使用する（このリポジトリのローカル設定に適用済み）。

## 2. 書き換えによる影響範囲

| 対象 | 影響 |
|---|---|
| **iPhone のアプリ・保存データ** | **影響なし**。データは端末内（URL単位）に保存されており、Git履歴とは無関係 |
| 公開URL・PWA | **影響なし**。force push 後に自動デプロイが走るが、公開されるファイルの中身は同一 |
| コミットID（SHA） | **全コミットのIDが変わる**（初版から書き換わるため、以降すべて連鎖して変わる） |
| 引き継ぎ資料内のコミットID表記（`2e23c5f` 等） | 古いIDになる → 書き換え後に資料を更新する必要あり |
| 他の場所にある複製（clone） | 旧アカウントの Claude セッション・PC 等に残る複製は古い履歴のまま。**書き換え後は使わず、新たに clone し直す**（古い複製から push すると会社アドレス入りの履歴が復活する） |
| 作業中のブランチ | 書き換え前にすべて main に統合しておく（書き換え後に古いブランチを push しない） |
| GitHub 上の古いコミット | force push 後も、**古いコミットIDを直接指定すると一定期間 GitHub 上で閲覧できる**場合がある。完全に消すには GitHub サポートへのキャッシュ削除依頼が必要 |
| GitHub Actions の実行履歴 | 古い実行に作成者情報が残る → 実行履歴を削除する（Actions 画面または API） |
| 外部に既に複製された可能性 | 公開リポジトリだったため、第三者・アーカイブサービス等に複製済みの可能性は否定できない。**完全な削除は保証できない** |

## 3. 安全な削除手順（承認後に実施）

### 事前準備
1. ユーザーに iPhone アプリで暗号化バックアップを作成してもらう（念のため。履歴書き換えはデータに影響しない）
2. 未統合のブランチをすべて main に統合し、作業中のセッションを止める
3. 現在のリポジトリを丸ごとバックアップ: `git clone --mirror https://github.com/kanoarisa0-ctrl/keihi-app.git keihi-app-backup.git`（**このバックアップは公開せず、作業後に削除**）

### 書き換え（git filter-repo を使用）
```bash
pip install git-filter-repo
git clone https://github.com/kanoarisa0-ctrl/keihi-app.git keihi-app-clean   # 新しい複製で作業
cd keihi-app-clean

# (1) 作成者・コミッターのアドレスを置換（mailmap ファイルは作業用。コミットしない）
#     形式: 新しい名前 <新しいアドレス> 旧名前 <会社アドレス>
printf '%s\n' 'kanoarisa0-ctrl <363140584+kanoarisa0-ctrl@users.noreply.github.com> <会社アドレスをここに記入>' > /tmp/mailmap
git filter-repo --mailmap /tmp/mailmap

# (2) 過去版ファイル内の会社アドレスを置換
printf '%s\n' '<会社アドレスをここに記入>==>（削除済み）' > /tmp/replace.txt
git filter-repo --replace-text /tmp/replace.txt --force

# (3) 確認：何も出力されなければ成功
git log --all --format='%ae %ce' | grep -i '<会社ドメイン>'
git log --all -p | grep -i '<会社ドメイン>'
npm install && npm test      # アプリのファイルが変わっていないことの確認（全件PASS）
git diff <旧main のSHA>:index.html HEAD:index.html   # 公開ファイルが同一であること（js/ vendor/ も同様）
```

### 反映（**ユーザーの明示的な承認後のみ**）
```bash
git remote add origin https://github.com/kanoarisa0-ctrl/keihi-app.git   # filter-repo は origin を外すため
git push --force origin main
```
- push 後、GitHub Actions のデプロイ成功と公開URLの表示を確認
- 古い Actions 実行履歴を削除
- 必要に応じて GitHub サポートに「機密データ削除（キャッシュされたコミットの削除）」を依頼
- 資料内のコミットID表記を更新
- 旧アカウント側・他の端末にある古い複製は削除（または使わない）

### GitHub アカウント側の推奨設定
- Settings → Emails →「Keep my email addresses private」を有効化
- 同ページ「Block command line pushes that expose my email」を有効化（会社アドレスでの push を防止）

## 4. 実施の判断材料

- リスク：低（アプリ・データには影響しない）。ただし全コミットIDが変わり、古い複製との整合が取れなくなる
- 効果：GitHub上の通常の閲覧からは会社アドレスが消える。完全削除は保証されない
- 推奨タイミング：開発が一段落し、作業中のブランチ・セッションが無いとき
