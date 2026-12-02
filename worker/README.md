# AI読み取り用 中継サーバー（Claude API 完全自動読み取り）

アプリ（GitHub Pages・公開）から Claude API を直接呼ぶと APIキーがブラウザに露出するため、
**APIキーはこの中継サーバー（Cloudflare Workers）の暗号化シークレットにだけ保存** します。GitHub にもブラウザにも置きません。

> ⚠️ **有料契約・API利用開始はユーザーの承認後に行います。** 中継サーバーを用意しなくても、アプリの他の機能
>（撮影・保存・端末内OCR・ChatGPT半自動読み取り・手入力・出力）はすべて通常どおり使えます。

## 仕組みと安全装置

```
iPhone / Mac のアプリ ──(画像・セッション)──▶ 中継サーバー（Cloudflare Workers） ──(APIキー)──▶ Claude API
                                               │
                                               └ Guard（Durable Object・1つだけ）で順番に処理
                                                  ├ 本人認証：パスキー（Face ID / Touch ID）。初回のみ登録コード
                                                  ├ 月の利用上限：呼ぶ前に最悪の費用を予約 → 実費で確定（同時要求でも超えない）
                                                  ├ 1日の枚数上限・1分あたりの要求数・登録コードの総当たりロック（5回失敗で1時間）
                                                  └ 送信元URLの制限（公開アプリのURL以外は拒否）
```

- **登録コードは使い捨て**：最初の端末を登録すると、そのコードでは登録も予備ログインもできなくなります（漏えい・再利用対策）。
  もう1台登録する・予備ログインを使う場合は、コードを新しい値に変更します（`npx wrangler secret put SETUP_CODE`）。変更すると、古いコードでの予備ログインは全端末で無効になります。
  （常に予備ログインを使いたい場合のみ `wrangler.toml` に `ALLOW_CODE_LOGIN = "true"`。おすすめしません）
- **総当たり対策**：登録コードの失敗5回で1時間ロック。パスキーの失敗とは別に数えるため、第三者がコードを試しても本人の Face ID ログインは止まりません。
- **端末の失効**：設定画面「登録端末の管理」から削除すると、その端末のパスキーとログインがすぐ無効になります。
- **あなた以外は使えません**：パスキーはあなたの iPhone（iCloud キーチェーンで Mac にも同期）にだけあり、Face ID / Touch ID が必要です。
  パスキーが使えない場合の予備として「登録コード」でもログインできます（長い乱数。失敗5回で1時間ロック）。
- **アプリの通常利用・オフライン利用にログインは不要**。AI読み取りを使うときだけ本人確認（30日有効）。
- 中継サーバーは画像を保存しません。保存するのは「登録した端末の公開鍵・ログイン状態・今月の利用額と枚数」だけです。

## 費用（2026-12-02 時点の公式料金で確認）

| 項目 | 内容 |
|---|---|
| モデル | **Claude Haiku 5.5**（`claude-haiku-5-5`）。画像全体を理解して読み取る、最も安価な現行モデル |
| 料金 | 入力 $0.10 / 出力 $0.50（100万トークンあたり、10万トークン以下の要求） |
| 1枚あたり（標準） | 入力 約4,300トークン（画像 2,494 ＝ 1200×1600、⌈幅/28⌉×⌈高さ/28⌉／指示文 約1,050／出力形式と付帯分 約750）＋ 出力 約500（JSON 約150＋思考）→ **約 $0.00068（約0.10円）** |
| 1枚あたり（多めの見積もり） | 入力 約5,200（正方形1600×1600 ＝ 3,364）＋ 出力 約1,200 → 約 $0.0011（約0.17円） |
| 月100枚 | 約10〜17円（$0.07〜0.11） |
| 月300枚 | 約31〜50円（$0.20〜0.34） |
| 月500枚 | 約51〜84円（$0.34〜0.56） |
| 月上限1ドルで読める枚数 | 約890枚以上（多めの見積もりで計算） |
| 中継サーバー | Cloudflare 無料プランの範囲（Workers 1日10万回、Durable Objects 無料枠）。1枚ずつ送るため無料プランのCPU時間制限内 |

- **Claude の上位プラン（Max / Ultra）には毎月の API クレジットが含まれます**（Max 月$100、Ultra 月$200。claude.ai の Settings → Billing で Console の組織と紐付け、加入7日後から。繰り越しなし）。
  このアプリの想定利用額（月数十円）はその範囲に十分収まるため、**追加の支払いなしで運用できる可能性が高い**です（紐付けの可否・条件は手続き時に画面で確認してください）。
  出典: https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers
- 料金: https://platform.claude.com/docs/en/about-claude/pricing ／ 画像トークン: https://platform.claude.com/docs/en/build-with-claude/vision

## 料金の上限・自動課金の防止

1. **前払い（またはプランのクレジット）のみ**：使い切ると API が止まり、超過請求はされません。
2. **自動チャージ（auto-reload）はオフのまま**：Console → Settings → Billing。設定していなければオフ。オンにしないでください。
3. **中継サーバーの月上限 1ドル**（`wrangler.toml` の `MONTHLY_BUDGET_USD`）：同時に送っても超えない予約方式。
4. （任意）Console の Limits でワークスペースの月間上限も設定できます。

## データの扱い（規約の要点）

- API に送った画像・回答は **AI の学習に使われません**（Anthropic 商用規約）。https://www.anthropic.com/legal/commercial-terms
- 保存期間: 最長30日（不正利用の調査目的。Haiku 5.5 は既定で保存しない旨の記載もあり）。https://platform.claude.com/docs/en/manage-claude/api-and-data-retention

## 海外での利用

- 日本・台湾・EU・英国・米国など: 利用できます。
- **中国本土・香港・マカオ: Claude API の対象外**（利用者の所在地で判断されます）。滞在中は撮影した画像を端末に保存して「未処理」に残し、
  対象地域に移動してからまとめて読み取ってください（アプリは自動で送らず、通信回復時に確認します）。ChatGPT も中国本土では使えません。
- （任意）`wrangler.toml` の `[placement] region = "aws:ap-northeast-1"` のコメントを外すと、中継サーバーを東京付近で動かせます。

## セットアップ手順（承認後に実施。Mac で約15分）

### 1. Claude API（Anthropic Console）
1. https://platform.claude.com で **個人のアカウント** を作成（会社のアカウントは使わない）
2. （上位プランのクレジットを使う場合）claude.ai → Settings → Billing で Console の組織と紐付け。使わない場合は Billing でクレジットを購入（最低$5）
3. **Auto reload はオフのまま**。API Keys でキーを発行 → **どこにも貼らず**、次の手順の入力欄にだけ入力する

### 2. 中継サーバー（Cloudflare Workers・無料）
```bash
cd keihi-app/worker
npm install
npm test                                           # 中継サーバーのテスト（本物のAPIは呼ばない）
npx wrangler login                                 # 個人の Cloudflare アカウント（無料）でログイン
npx wrangler secret put ANTHROPIC_API_KEY          # 手順1のAPIキーを入力（画面には表示されない）
openssl rand -base64 24                            # 登録コードを生成（パスワード管理アプリに保存）
npx wrangler secret put SETUP_CODE                 # 生成した登録コードを入力
npx wrangler deploy                                # 公開。https://keihi-ai-proxy.<サブドメイン>.workers.dev が表示される
```

### 3. アプリ側（iPhone）
1. 「メニュー → 設定 → 領収書の読み取り方法（AI）」で **Claude API（自動）** を選ぶ
2. 中継サーバーのURLを入力し、送信への同意にチェック →「保存」
3. 「この端末を登録（初回）」→ 登録コードを入力 →「Face ID / Touch ID で登録」
4. 「接続・利用額を確認」で、今月の利用額と上限（$1）が表示されれば完了
5. Mac では、同じ URL を開いて同じ設定をし、「本人確認（ログイン）」を押す（iCloud キーチェーンのパスキーで Touch ID / iPhone から確認）
6. **登録が済んだら登録コードを変更**（使い捨てのため。漏れても使えないようにする）：`openssl rand -base64 24` → `npx wrangler secret put SETUP_CODE`（新しいコードはパスワード管理アプリに保存。別の端末を追加するときだけ使う）
7. 実際の領収書で試す前に、テストしたい枚数・内容を Claude に伝える（外部送信は本人の承認後のみ。精度と実費は設定画面と Console の Usage で確認）

## 運用・トラブル時
- 利用額の確認：アプリの設定画面「接続・利用額を確認」、または Console の Usage
- 端末を紛失した：設定画面「すべての端末をログアウト」（別の端末から）、または `npx wrangler secret put SETUP_CODE` で登録コードを変更
- APIキーが漏れた疑い：Console でキーを無効化 → 新しいキーを `wrangler secret put ANTHROPIC_API_KEY`
- すぐに止めたい：`wrangler.toml` の `MONTHLY_BUDGET_USD` を `0` にして `npx wrangler deploy`（設定不足として全停止）、または Console でキーを無効化
- 上限・モデルの変更：`wrangler.toml` を編集して `npx wrangler deploy`（料金表は `js/ai-prompt.js` の `PRICES`）
- 別のAIに切り替え：`src/index.js` の API 呼び出し部分を差し替え、結果を `js/ai-prompt.js` の形式で返せばアプリ側の変更は不要
- 本番相当の検証：`npm test`（12件：パスキーの署名検証・リプレイ防止・総当たりロック・同時要求での上限・入力検証など）
