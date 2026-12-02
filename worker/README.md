# AI読み取り用 中継サーバー（Claude API 自動読み取り）

アプリ（GitHub Pages・公開）から Claude API を直接呼ぶと APIキーがブラウザに露出するため、
**APIキーはこの中継サーバー（Cloudflare Workers）の暗号化シークレットにだけ保存** します。
GitHub にもブラウザにも APIキーは置きません。

> ⚠️ **有料契約はユーザーの承認後に行います。** この中継サーバーを用意しなくても、アプリの他の機能
>（撮影・保存・端末内OCR・ChatGPT半自動読み取り・手入力・出力）はすべて通常どおり使えます。

## 仕組み

```
iPhone/Mac のアプリ ──(画像・アクセストークン)──▶ 中継サーバー(Cloudflare) ──(APIキー)──▶ Claude API
                                                   │
                                                   ├ アクセストークンの確認（アプリ以外からの利用を拒否）
                                                   ├ 送信元URLの確認（公開アプリのURL以外を拒否）
                                                   ├ 月の利用上限（ドル）を超える読み取りを拒否
                                                   └ 1日の枚数上限
```

- 中継サーバーは画像を保存しません（読み取りが終われば破棄）。保存するのは「今月の利用額と枚数」だけです。
- Anthropic の API 規約上、API に送られたデータは AI の学習に使われません（標準の保存期間は30日）。採用前に最新の規約を確認してください。
- Cloudflare Workers・Workers KV は無料枠で足ります（1日10万リクエストまで等）。

## 費用の目安（Claude Haiku 5.5、2026-12 時点の料金）

| | 費用（1ドル＝150円で換算） |
|---|---|
| 領収書1枚 | 約0.0008ドル（約0.12円） |
| 月100枚 | 約0.08ドル（約12円） |
| 月300枚 | 約0.23ドル（約35円） |
| 月500枚 | 約0.39ドル（約58円） |

- 前提: 画像を長辺1600pxに縮小（約2,500トークン）＋指示文 約1,200トークン、出力 約800トークン。不鮮明な画像・長いレシートは増えます。
- より高精度なモデルに切り替えた場合（`MODEL` を変更）: Claude Opus 5.5 は1枚 約0.031ドル（約4.6円）、月500枚で約15.4ドル（約2,300円）。
- アプリの「設定 → 領収書の読み取り方法」でも同じ目安と、今月の実際の利用額を確認できます。

## 料金の上限・自動課金の防止（3重）

1. **前払い（プリペイド）のみ**：Anthropic Console のクレジットは前払い制。購入した額を超えて請求されることはありません。
2. **自動チャージ（Auto reload）をオフのまま**にする：Console → Settings → Billing。初期状態はオフ。**オンにしないでください。**
3. **中継サーバーの月上限**：`wrangler.toml` の `MONTHLY_BUDGET_USD`（初期値 1ドル）を超える読み取りはサーバーが拒否します。
   さらに Console → Limits でワークスペースの月間上限も設定できます（任意）。

## セットアップ手順（承認後に実施。Mac で約15分）

### 1. Claude API（Anthropic Console）
1. https://platform.claude.com で **個人のアカウント** を作成（会社のアカウントは使わない）
2. Settings → Billing でクレジットを購入（最低5ドル）。**Auto reload はオフのまま**
3. 新しいワークスペース（例: `keihi-app`）を作り、API Keys でキーを発行 → **どこにも貼らず**、次の手順の入力欄にだけ入力する

### 2. 中継サーバー（Cloudflare Workers）
```bash
cd keihi-app/worker
npm install
npx wrangler login                                 # 個人の Cloudflare アカウント（無料）でログイン
npx wrangler kv namespace create USAGE             # 表示された id を wrangler.toml の REPLACE_WITH_YOUR_KV_NAMESPACE_ID と置き換える
npx wrangler secret put ANTHROPIC_API_KEY          # 手順1のAPIキーを入力（画面には表示されない）
openssl rand -base64 32                            # アクセストークンを生成（アプリにも入力するので控える）
npx wrangler secret put APP_TOKEN                  # 生成したアクセストークンを入力
npm test                                           # 中継サーバーのテスト（本物のAPIは呼ばない）
npx wrangler deploy                                # 公開。https://keihi-ai-proxy.<あなたのサブドメイン>.workers.dev が表示される
```
- `MONTHLY_BUDGET_USD`（月上限）・`MODEL`・`DAILY_MAX_RECEIPTS` は `wrangler.toml` で変更し、再度 `npx wrangler deploy`。
- `wrangler.toml` の KV の id は秘密情報ではありません（コミットして問題なし）。APIキー・アクセストークンは絶対にファイルに書かないでください。

### 3. アプリ側
1. アプリの「メニュー → 設定 → 領収書の読み取り方法」で「Claude API（自動）」を選ぶ
2. 中継サーバーのURL と アクセストークン を入力 →「接続を確認」
3. 画像を Anthropic へ送ることへの同意にチェック

## トラブル時
- アクセストークンが漏れた疑い：`npx wrangler secret put APP_TOKEN` で新しい値に変更し、アプリにも入力し直す（APIキーは無事）
- APIキーが漏れた疑い：Console でキーを無効化 → 新しいキーを `wrangler secret put ANTHROPIC_API_KEY`
- 利用をすぐ止めたい：`wrangler.toml` の `MONTHLY_BUDGET_USD` を `0` にして deploy、または Console でキーを無効化
- 別のAIに切り替えたい：`src/index.js` の API 呼び出し部分だけを差し替え、結果を `js/ai-prompt.js` の形式（`receipts` 配列）で返せば、アプリ側の変更は不要
