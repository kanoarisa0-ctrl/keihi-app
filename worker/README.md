# AI読み取り用 中継サーバー（Claude API 完全自動読み取り）

アプリ（GitHub Pages・公開）から Claude API を直接呼ぶと APIキーがブラウザに露出するため、
**APIキーはこの中継サーバー（Cloudflare Workers）の暗号化シークレットにだけ保存** します。GitHub にもブラウザにも置きません。

> ⚠️ **有料契約・API利用開始はユーザーの承認後に行います。** 中継サーバーを用意しなくても、アプリの他の機能
>（撮影・保存・端末内OCR・ChatGPT半自動読み取り・手入力・出力）はすべて通常どおり使えます。

## 仕組みと安全装置

> 2026-12-14 から、この中継サーバーは **iPhone と Mac の同期**も受け持つ（Durable Object `SyncStore`、`wrangler.toml` の `SYNC`・migration `v2`）。公開すると同期も一緒に有効になり、追加のシークレットは要らない（Anthropic の API キーが無くても同期は動く）。詳細は docs/cloudflare/SYNC_SETUP.md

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

## 費用（2026-12-10 に公式資料で再確認）

| 項目 | 内容 |
|---|---|
| モデル | **Claude Haiku 5.5**（`claude-haiku-5-5`）。画像全体を理解して読み取る、最も安価な現行モデル |
| 料金 | 入力 $0.10 / 出力 $0.50（100万トークンあたり。1回の要求が10万トークン以下の場合。1枚ずつ送るので常にこの料金） |
| 画像のトークン | 28×28ピクセルごとに1トークン（⌈幅/28⌉×⌈高さ/28⌉）。アプリは長辺1600pxに縮小して送る → 一般的なレシート 1200×1600 ＝ 2,494、最大（正方形1600）＝ 3,364。Haiku 5.5 は高解像度の区分（長辺2,576pxまで縮小されない）なので、この値がそのまま使われる |
| 1枚あたり（標準） | 入力 約4,900（画像 2,494／指示文 約1,650／出力形式と付帯分 約750）＋ 出力 約500（JSON 約150＋思考）→ **約 $0.00074（約0.11円）** |
| 1枚あたり（多めの見積もり） | 入力 約5,800（正方形の画像 3,364）＋ 出力 約1,200 → **約 $0.0012（約0.18円）** |
| 1回の要求で予約する最悪の費用 | 約 $0.0039（入力9,000・出力6,000トークンの上限で計算。実費で確定し、差額は戻る） |
| 中継サーバー | Cloudflare 無料プランの範囲（Workers 1日10万回、Durable Objects 無料枠）。1枚ずつ送るため無料プランのCPU時間制限内 |

| カード明細（2026-12-16〜） | `/v1/extract-statement`。1ページずつ（画像）または明細のテキスト（3万文字ずつ）。1ページ 約 $0.001〜0.002（約0.2〜0.3円）。最悪の予約は 入力 画像6,000＋文字数＋3,000・出力12,000 トークン |
| まとめ取り込み（2026-12-17〜） | `/v1/extract-shots`。スクリーンショット・領収書を1回1枚（画像の種類の判別と、1枚に写った複数の決済）。1枚 約 $0.0006〜0.0012（約0.1〜0.2円。決済の多い履歴の画面は出力が増える）。最悪の予約は 入力 画像6,000＋4,000・出力8,000 トークン |

Ultra の解約（2027年1月予定）前後の運用と維持費は **docs/AI_COST_PLAN.md**。

### 月の枚数ごとの試算（1ドル＝155円で計算）

| 月の枚数 | 標準 | 多めの見積もり | 月上限 $1 に対して |
|---|---|---|---|
| 50枚 | 約 $0.037（約6円） | 約 $0.059（約9円） | 6% 以下 |
| 100枚 | 約 $0.074（約11円） | 約 $0.12（約18円） | 12% 以下 |
| 200枚 | 約 $0.15（約23円） | 約 $0.24（約37円） | 24% 以下 |
| （参考）月上限 $1 で読める枚数 | 約1,350枚 | 約850枚 | — |

- **現在の運用（2026-12-16 本人設定）：Ultra プラン付帯の API クレジット（毎月 $200）で支払う。追加の支払いは 0 円**。Console の組織と紐付け済み（付帯クレジット残高 $200・購入クレジット $0・支払い方法は未登録）。月200枚でも約 $0.24 なので、付帯クレジットの 0.2% 以下
- 付帯クレジットは毎月の請求周期で補充され、繰り越しなし。使い切っても**プランには請求されず API が止まるだけ**。支払い方法を登録していないので、自動チャージも購入も起こらない
- **Console の月の上限 $1 は付帯クレジットの利用にも効く**（クレジットでの利用も月の利用額に数える）。月に読める枚数は約850〜1,350枚で、日常の利用には十分。上げる場合は本人の判断で Console の Spend limits を変える
- Ultra プランを解約・変更すると付帯クレジットが無くなり、API が止まる（残高不足。アプリは1枚目で止めて未処理に残す）。その後も使う場合だけ、前払いクレジットを購入する（最低額。**購入から1年で失効**、年 約$5）。購入は本人の承認後
- 未実測：上の値は公式の計算式とこのアプリの指示文の長さからの見積もり。実際の領収書で数枚試すと、アプリの設定画面に1枚ごとの実費が表示される（本人の承認後）
- 料金: https://platform.claude.com/docs/en/about-claude/pricing ／ 画像トークン: https://platform.claude.com/docs/en/build-with-claude/vision ／ プランのクレジット: https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers ／ 支払い: https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage

## 料金の上限・自動課金の防止（3重の歯止め）

| 歯止め | 設定場所 | 上限に達したとき |
|---|---|---|
| ① 前払いのみ・**自動チャージ（auto-reload）オフ** | Console → Settings → Billing。初期状態でオフ（「Set up auto-reload」を押さなければオンにならない）。オンになっていたら「Manage auto-reload」→「Turn off」 | 残高が0になると API が止まる（超過請求なし）。Anthropic は 400「Your credit balance is too low…」を返す |
| ② **Console の月の利用上限（Spend limits）**：$1 を推奨 | Console の Spend limits（`platform.claude.com/spending/spend-limits`）→ Monthly spend limit →「Set limit」 | その月は API が止まる（400「You have reached your specified API usage limits…」）。翌月1日 0:00 UTC（日本時間 9:00）に自動で再開 |
| ③ **中継サーバーの月上限**：`wrangler.toml` の `MONTHLY_BUDGET_USD = "1"` | 中継サーバー（Cloudflare） | API を呼ぶ前に止める（最悪の費用を予約する方式なので、同時に送っても超えない）。翌月に自動で再開 |

**アプリの動き（v2.14.1 の次の版〜、テスト ai 24・26、worker テスト）**：どの歯止めで止まっても、撮影した画像は端末に保存されたまま「未処理」に残る。中継サーバーは Anthropic 側の残高不足・Console の上限・利用段階の上限・支払いの問題を `upstream_billing`（402）にまとめて返し、アプリはまとめて読み取っている途中でも**最初の1枚で止めて**、残りを送らない（失敗した要求は課金されない）。理由は領収書ごとに記録され（「クレジット残高が不足しているか、Console の月の利用上限に達しました」）、補充・翌月の後に「まとめて読み取る」でやり直せる。ChatGPT 半自動・手入力はそのまま使える。

## 撮影から登録までの操作（設定後）

| 場面 | 操作 | タップ数 |
|---|---|---|
| 1枚ずつ（オンライン） | ホーム「撮影」→ シャッター →「写真を使用」→ 数秒で金額・日付・支払先・通貨・カテゴリー・支払方法（手がかりがある場合のみ）が入る → 確認して「保存」 | **4**（2枚目からは「保存して次を撮影」で 3） |
| まとめて（後で） | 「写真・PDF」から複数選択 → 各画像を順に自動で読み取り →「確認待ち」でまとめて確認 →「一括登録」 | 選択＋2〜3 |
| オフライン中 | 撮影 →「画像だけ保存」または手入力。通信が戻るとバナー →「読み取る」→ 確認して一括登録 | 復帰後 3 |

- 負担区分の初期値は「自己負担」、遠征は今日開催中の遠征が自動で選ばれるため、多くの場合は確認だけで保存できる
- 利用日を撮影日で埋めない・支払方法を推測しない（CLAUDE.md の禁止事項）ため、読み取れなかった項目は「要確認」で残る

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
2. 支払い（どちらか。**2026-12-16 時点は上位プランの付帯クレジットを使用**）：
   - 上位プラン（Max・Ultra）を契約中：claude.ai → Settings → Billing →「API credits」で Console の組織を選んで紐付け（1回だけ・後から自分では変えられない）。Console の Billing の「Promotional credits」に表示されれば完了
   - それ以外：Console → Billing →「Buy credits」で最低額を購入（1年で失効。上の「費用」参照）。**「Set up auto-reload」は押さない**
3. Console の Spend limits（`platform.claude.com/spending/spend-limits`）で **Monthly spend limit を $1** に設定（上の②）
4. API Keys でキーを発行（名前は例：`keihi-ai-proxy`）→ **どこにも貼らず**、次の手順の `wrangler secret put` の入力にだけ使う

### 2a. 中継サーバー：iPhone だけで公開する（Mac が無いとき。2026-12-14〜）
GitHub Actions（`.github/workflows/deploy-worker.yml`）が公開する。`deploy/worker` ブランチに push したときだけ動き、アプリ本体（`main`・GitHub Pages）には影響しない。
1. **MY FINANCE 専用の Cloudflare アカウント**を用意する（無料。**カードは登録しない**＝Workers Free のまま）
   - すでに別の用途（PRIVATE STUDIO など）で Cloudflare を使っている場合（2026-12-16 本人の状況）：**同じログインのまま、新しい Free アカウントを追加する**（ダッシュボード → Accounts →「Create Account」→ 名前「MY FINANCE」。ログインから7日以上・既存アカウントの Super Administrator であることが条件）。既存のアカウントの設定・リソースには触れない
   - 理由：Workers Free の上限（1日10万リクエスト、Durable Objects の保存容量 合計5GB）は**アカウント単位で共有**される。同じアカウントに置くと、PRIVATE STUDIO の利用で MY FINANCE が止まる（逆も）可能性がある。別アカウントなら上限・データ・シークレット・APIトークンの権限が完全に分かれる
   - Cloudflare を使っていない場合：https://dash.cloudflare.com/sign-up で個人のアカウントを作る
2. 「Workers & Pages」を一度開き、workers.dev のサブドメイン（URL の一部になる名前）を決める
3. **API トークン**：右上の人のアイコン → My Profile → API Tokens → Create Token → テンプレート「**Edit Cloudflare Workers**」→ Account Resources は「Include」で **MY FINANCE のアカウントだけ**（All accounts にしない。他の用途の Worker を変更できないようにする）、Zone Resources は All zones → Continue → Create Token。表示されたトークンは一度しか見られないので、そのまま次の手順の入力欄に貼る（メモ・チャットに貼らない）
4. **アカウント ID**：「Workers & Pages」の画面右側（または アカウントのホーム）に表示される英数字
5. **GitHub に登録**：Safari で github.com → keihi-app → Settings → Secrets and variables → Actions → New repository secret で、`CLOUDFLARE_API_TOKEN`（3 のトークン）と `CLOUDFLARE_ACCOUNT_ID`（4）を登録
6. **公開**：本人の最終確認の後、Claude が `develop` の内容を `deploy/worker` ブランチに push → Actions の「Deploy relay server」でテスト → 公開。ログに `https://keihi-ai-proxy.<サブドメイン>.workers.dev` が出る
7. **秘密の値の登録**（Cloudflare の画面）：Workers & Pages → keihi-ai-proxy → Settings → Variables and Secrets → Add → 種類 **Secret** で
   - `SETUP_CODE`：iPhone の「パスワード」アプリで新規 → 強力なパスワードを自動生成して保存し、その値を貼る
   - `ANTHROPIC_API_KEY`：Console で発行したキー（発行した画面から直接貼る）
   - 保存すると新しい版として自動で反映される。以後の公開（6）でもシークレットは消えない
8. 2 回目以降の公開（修正の反映）は 6 だけ

### 2. 中継サーバー（Cloudflare Workers・無料。Mac から公開する場合）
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
6. **登録が済んだら登録コードを変更**（使い捨てのため。漏れても使えないようにする）：Cloudflare の画面（2a の 7）で `SETUP_CODE` を新しい値に変える（Mac から公開した場合は `npx wrangler secret put SETUP_CODE`）。新しいコードはパスワード管理アプリに保存し、別の端末を追加するときだけ使う

> 本人向けの1ステップずつの順番は **docs/AI_SETUP_STEPS.md**（2026-12-17）
7. 実際の領収書で試す前に、テストしたい枚数・内容を Claude に伝える（外部送信は本人の承認後のみ。精度と実費は設定画面と Console の Usage で確認）

## ほかのアプリとのつながり（K-47、未公開。**本人の承認の後だけ**）
本人が画面の操作だけで始める・止める手順は **docs/AUTO_COSTS_STEPS.md**。
`src/link.js`。下の設定が無い間は、受け口もアプリの画面も閉じている。始める前に、iPhone と Mac の同期が動いていることが必要。
1. PRIVATE STUDIO に費用を読ませる：`wrangler.toml` の `STUDIO_EXPORT` を `"off"` から `"on"` に → 公開 → アプリの「設定 → ほかのアプリとのつながり」に、PRIVATE STUDIO が表示する照合用の値を貼る
2. MY FENCING の大会を読む：`FENCING_URL`（大会の一覧の住所、https）を `[vars]` に、`LINK_SECRET`（`openssl rand -base64 48`）を暗号化した変数（Secret）に入れる → 公開 → アプリで「つなぐ準備をする」→ 出た値を MY FENCING の設定に貼る →「つながるか確かめる」
3. 止める：アプリの「つながりを切る」（すぐ止まる）。全体を閉じるときは `STUDIO_EXPORT` を `"off"` にし、`FENCING_URL` を消して公開する。アプリを v2.19.0 以前に戻すときは、**先に「つながりを切る」**（切らないと写しが更新されず、相手が古い金額を読み続ける。linkflow-e2e L7）。同期・取引には影響しない
- `LINK_SECRET` を変えると、MY FENCING の鍵は作り直しになる（データは消えない）

## 運用・トラブル時
- 利用額の確認：アプリの設定画面「接続・利用額を確認」、または Console の Usage
- 端末を紛失した：設定画面「すべての端末をログアウト」（別の端末から）、または `npx wrangler secret put SETUP_CODE` で登録コードを変更
- APIキーが漏れた疑い：Console でキーを無効化 → 新しいキーを `wrangler secret put ANTHROPIC_API_KEY`
- すぐに止めたい：`wrangler.toml` の `MONTHLY_BUDGET_USD` を `0` にして `npx wrangler deploy`（設定不足として全停止）、または Console でキーを無効化
- 上限・モデルの変更：`wrangler.toml` を編集して `npx wrangler deploy`（料金表は `js/ai-prompt.js` の `PRICES`）
- 別のAIに切り替え：`src/index.js` の API 呼び出し部分を差し替え、結果を `js/ai-prompt.js` の形式で返せばアプリ側の変更は不要
- 本番相当の検証：`npm test`（17件：パスキーの署名検証・リプレイ防止・総当たりロック・同時要求での上限・入力検証など）
