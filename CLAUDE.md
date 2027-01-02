# 開発ガイド: MY FINANCE（旧称: アスリート収支ノート / リポジトリ名 keihi-app）

> 新しいセッション（別アカウント・別のAIを含む）は、まずこのファイル → **docs/WITHOUT_CLAUDE.md**（2027-01-02 以降の運用・公開・残作業。困ったときの復旧は docs/RECOVERY.md、v2.20.0 まで残る不具合の避け方は docs/KNOWN_ISSUES.md）→ **HANDOFF.md**（現状・未完了・不具合・次の作業）→ **PROGRESS.md**（優先順位・作業ごとの進捗・ブランチ運用）→ **DECISIONS.md**（決定事項の記録）→ MASTER_BRIEF.md（**L節＝確定仕様の総覧**、K節）→ TODO.md → CHANGELOG.md（過去の不具合。元に戻さない）→ DATA_SCHEMA.md の順に読むこと。
> **本番は `main`（v2.19.0、2026-12-31 公開：MY FENCING の大会から遠征を作る K-44。v2.18.0 2026-12-28 公開：同期で両方の端末の直しが重なったときの修正 K-46。v2.17.0 2026-12-23 公開：PRIVATE STUDIO 用の書き出し K-41・同期とバックアップと復元の安全性・年またぎの修正（CHANGELOG 74〜87）。同期は 2026-12-28 に iPhone と Mac で開始（運用中。同期や保存を変えるときは、2台が同期中の状態からの更新と戻しも試験する）。v2.15.0 2026-12-22 公開：予納金・遠征費の精算 K-40・請求書の再取り込み K-39・まとめ取り込み K-38・同期の画面 K-36。v2.14.3 2026-12-22 公開：画像を読み出せないと暗号化バックアップが失敗する不具合の修正（CHANGELOG 73）。v2.14.2 2026-12-16 公開：ChatGPT 一括読み取りの修正 K-37。`develop` の同期・Claude API の変更は含まない。v2.14.1 2026-12-09 公開：自動更新の修正 K-34。v2.14.0 カード明細の照合画面の操作性 K-33・v2.13.0 取り込みの入口 K-32・v2.12.0 照合画面 K-31）。統合ブランチは `develop`（2026-12-10 作成。作業用ブランチは `develop` から作り、プルリクエストも `develop` 宛て。以前の開発ブランチ `feature/update-management` は新しい作業に使わない）**。**本番公開は本人の暗号化バックアップの確認と明示的な公開の指示の後だけ**（2026-12-08・12-10 の指示。並行作業の都合で無断で `main` に反映しない。開発ブランチでの修正・テストは進めてよい）。公開後は HANDOFF.md 0章・PROGRESS.md を更新する。**2026-12-21 の常設ルール：合意済みの仕様に沿った開発・テスト・`develop` への統合・資料更新は承認を待たずに進める。本番公開・既存の本番データの変更・追加課金・実際の領収書／請求書／カード明細の外部 API への送信は事前承認。本人の操作が必要な項目は報告の最後に優先順位と所要時間を付けてまとめる**（DECISIONS.md）。本人の新しい指示・決定は **DECISIONS.md** に、実機確認の報告は **DEVICE_CHECK.md** に、その都度記録する（2026-12-10）。公開前の v2.2.0 は `release/v2.2.0`

## アプリの目的

**競技活動に伴う事務作業（領収書管理・経費精算・収支管理）にかかる時間を大幅に削減する、毎日使える実用アプリ。**
見た目より「安定して毎日使えること」を重視する。多機能化よりも **①領収書の処理精度 ②入力の簡単さ ③データの安全性** を優先する。

> 確定した開発要件は **MASTER_BRIEF.md「K. 開発要件（2026-12-02 確定）」** にある。決定済みの仕様は、改めてユーザーに一から確認しない。

- オフラインファースト PWA（iPhone Safari でホーム画面に追加して使用中）
- 経費管理・精算・確定申告用データ・遠征/プロジェクト管理・応援チケット管理を1つのアプリで
- 外部サービス登録不要（Supabase 同期・OCR.space は任意）
- 公開URL（変更禁止）: `https://kanoarisa0-ctrl.github.io/keihi-app/`
- 正式名称 **MY FINANCE**、デザインはアイボリー（#F1EEE7）・ホワイト・チャコール（#222222）基調（MASTER_BRIEF K-13）。色・余白・角丸・文字は `index.html` 冒頭の CSS 変数（トークン）で一元管理し、色を直接書かない。アイコンは `icons/`（PNG。元データ `icons/icon.svg`）
- 最新の総合開発指示は MASTER_BRIEF **K-15**（本番完成に向けた20項目）。Claude API をメインに使う方針は **K-14**

## ユーザーの要望・優先順位（開発判断に迷ったらこれに従う）

> **「アプリを多機能にすることより、領収書を撮影して保存するだけで経費登録がほぼ完了することを最優先にしてください。」**

1. **既存データを絶対に失わない・必ず動作する・画像が失われない**
2. **ほぼ自動で完了する**（OCR精度、自動補完、スマートな既定値）
3. **スマホで簡単**（縦スクロール＋タップで完結、大きいボタン、ドロップダウンよりボタン選択）
4. 多機能より、使いやすさ・精度・確実性

### 移行時（2026-12-02）にユーザーから明示された開発ルール
- **ゼロから作り直さない**／これまでの指示・仕様を引き継ぐ
- **実装済みの機能を不用意に変更しない**
- **既存データを消失させない**
- 現在の GitHub リポジトリ・公開URL・PWA を継続利用する
- 「実装済み」と記載された機能も、実際のコードと動作を確認してから扱う
- **不明点を勝手に推測して仕様変更しない** → 不明な点はユーザーに質問する

## 開発の優先順位と判断の委任（2026-12-02 確定）

> **2026-12-29 本人の指示：新しい機能の追加は一旦止める。** 既存機能の安定性と実運用を優先し、行うのは不具合の修正・試験・資料・予定済みの公開だけ。再開は本人が決める（DECISIONS.md）。**2026-12-31 13:44 本人：これ以上の新しい機能は作らない。別ブランチの新機能（`claude/project-thread-nnbtut`）と中継サーバーの改善は試験と資料の整理まで、本番への反映は v2.20.0（候補日 1/19）の安定の後に本人が判断する。**

> **現在の優先順位は 2026-12-10 の K-35**：①引き継ぎ資料の整備 ②実機確認・カード明細の照合 ③実際の利用で発見した不具合の修正 ④Supabase 同期 ⑤Claude API ⑥精算書の書式調整 ⑦PRIVATE STUDIO・総合ダッシュボード連携（PROGRESS.md 2章）。下の K-9 は経緯（すべて実装済み）。

（経緯）優先順位（MASTER_BRIEF.md K-9）：①更新管理・版数統一 → ②AI画像認識の比較・導入 → ③未処理領収書の一括読み取り・確認・一括登録 → ④ボタン選択UIの仕上げ → ⑤画像・PDF込みのデバイス間同期 → ⑥カード確定請求額の一括修正 → ⑦経費精算・確定申告の出力改善

**技術的な判断は Claude に任されている。** ユーザーに確認するのは **有料契約／外部への個人情報送信／既存データに影響する変更** の3つの場合のみ（K-11）。

## 領収書処理の基本方針（2026-12-02 確定）

> AI方式の比較・提案は **AI_OCR_PROPOSAL.md**。

### AI読み取りの実装構成（v2.3.0〜、2026-12-02 実装）
- `js/ai-prompt.js`：AIに依存しない共通部品（回答の種類の判別 `classifyAnswer`＝kind 優先、無ければバッチの接頭辞 K＝領収書・S＝カード利用明細、v2.10.2。結果の JSON Schema・指示文・回答の検証/正規化・費用の目安）。**アプリと中継サーバーの両方が使う**。結果は既存OCRと同じ `rc.ocr.fields` 形式に変換するため、入力フォームと安全ルールはそのまま適用される
- `js/ai.js`：アプリ側。読み取り方法の設定（`device` / `chatgpt` / `api`、localStorage `kh_ai_cfg`）、ChatGPT半自動（番号付き画像の写し・指示文自動生成・共有シート・回答の一括取り込み・番号で自動紐付け、バッチは `kh_ai_batches`。v2.6.0〜 枚数の上限なしの一括読み取り：1〜10枚（初期3枚）ずつに自動分割・進捗・1タップ取り込み・再開 `kh_ai_gpt_run`。v2.7.0〜 送り方「写真に保存して添付」（`gptVia:'photos'`、回答の `image_batch` で別の回の画像を拒否）・共有の記録 `kh_ai_share_log`）、API呼び出し、一括確認・一括登録画面、オンライン復帰時の案内、設定画面
- `worker/`：Claude API の中継サーバー（Cloudflare Workers、公式SDK使用）。**APIキーは Cloudflare の暗号化シークレットにのみ保存**。手順は `worker/README.md`
  - 本人認証: パスキー（Face ID / Touch ID、`worker/src/webauthn.js` で ES256 署名を検証）。初回のみ登録コード（`SETUP_CODE` シークレット）で端末登録。予備として登録コードでのログイン（5回失敗で1時間ロック）。セッション30日。**アプリの通常利用・オフライン利用にログインは不要**（AI読み取り時のみ）
  - `worker/src/guard.js`（Durable Object・1インスタンス）: 認証情報・セッション・利用額を一か所で順番に処理。**呼ぶ前に最悪費用を予約→実費で確定**するので同時要求でも月上限を超えない。1分あたりの回数・1日の枚数上限
  - 送信元URL制限、料金表にないモデルは拒否、設定不足なら全停止（fail closed）
  - アプリは1回1枚で送る（無料プランのCPU 10ms 制限対策）
- モデルは `claude-haiku-5-5`（`worker/wrangler.toml` の `MODEL`）。料金表は `js/ai-prompt.js` の `PRICES`（料金改定時に更新）
- **有料契約（Anthropic のクレジット購入）と中継サーバーの公開はユーザーの承認後**。Claude が勝手に契約・デプロイしない
- 撮影時：API設定済み・オンライン・同意済みなら先にAI、失敗したら端末内OCR（`Receipts.runOcr`）。オフライン分は「未処理」に残し、復帰時にバナーで本人の確認を取ってからまとめて読み取る
- 別のAIへ切り替える場合は `worker/src/index.js` の呼び出し部分を差し替え、`js/ai-prompt.js` の形式（`receipts` 配列）で返せばアプリ側は変更不要


- **オンライン時**：高精度な画像認識AI（ChatGPT・Gemini 等、画像全体の意味を理解できるAI）を読み取りの主役にする
- **オフライン時**：**画像の確実な保存が最優先**。その場で登録を完了させる必要はない
- 流れ：撮影 → 即座に端末内保存 → OCRの成否に関係なく画像を保持 → 「未処理」に蓄積 → 通信回復後に **本人の許可を得て** まとめてAI読み取り → 結果を確認して **一括登録**
- 端末内OCR（Tesseract.js）は **任意の補助機能として維持**（削除しない）。**自動実行は初期設定でOFF**（2026-12-03 K-18。精度が低く、直すより手入力が早いため。改善に時間を使わない）
- AI の採用方式（API直接連携／ChatGPT Plus を使った半自動の一括取り込み 等）は、**精度・料金・個人情報保護・海外での利用可否** を比較して **提案** し、ユーザーが決める
- **無料運用を優先。有料サービスはユーザーの事前承認なしに契約・利用開始しない**
- 画像を外部AIへ送るのは本人が許可した場合のみ。APIキーはリポジトリに置かない
- AIの評価基準（K-10）：日・英・中の実領収書での精度／金額・日付・支払先・通貨・支払方法・カテゴリーの自動入力／追加料金の最小化／操作回数の少なさ／個人情報の安全性／海外での利用可否。ChatGPT Plus 連携は行き来・コピペ回数を最小化する

## デバイス間同期の方針（2026-12-02 確定）
- iPhone で撮影 → Mac で精算・確定申告作業、のため **自動同期は最終的に必須**。**画像・PDFも同期対象**
- 同期できない環境でも、端末内の保存・操作を **絶対に妨げない**（ローカル優先を維持）

## 技術構成

- 純粋な HTML/CSS/JavaScript（React・Vue・TypeScript・jQuery・ビルド工程なし）
- ホスティング: GitHub Pages（GitHub Actions `.github/workflows/deploy.yml` で `main` push 時に自動デプロイ）
- 保存先: IndexedDB（DB名 `keihi-app`, version 3）＋一部設定は localStorage
- オフライン: Service Worker（`service-worker.js`）が全ファイル・OCR言語データをキャッシュ
- OCR: Tesseract.js（WASM・端末内、日本語/英語）＋ 任意の OCR.space（オプトイン）
- 為替: Frankfurter API（オンライン時のみ、キャッシュあり）
- 同期（任意）: Supabase（supabase-js は設定時のみ CDN から読み込み）
- 同梱ライブラリ: `vendor/`（Tesseract.js, PDF.js, JSZip, SheetJS）
- テスト（v2.8.0、実ブラウザ・アプリのコードは模擬なし。詳細は TEST_GUIDE.md）: `npm test` ＝ 単体118件（`test/unit.js`）＋ **同期の荒らし試験300回（`test/sync-chaos.js`、2026-12-30。ブラウザなし。多い回数は `npm run test:chaos`）と版の混在200回・連携の比較（`test/compat.js`、2026-12-31）**＋ E2E 21（`real-e2e`）＋ バックアップ7（`backup-e2e`）＋ **画像を読み出せないときのバックアップ 8×2（`bkread-e2e`、2026-12-21：iPhone の「The I/O read operation failed.」。Chromium と WebKit）**＋ AI読み取り5（`ai-e2e`、本物の中継サーバーのコード＋仮想パスキー。読み取り中の二重送信の防止・残高不足で止める）＋ カード・精算・申告8（`card-e2e`）＋ カード明細の自動照合13（`card2-e2e`、v2.8.0）＋ 性能・やること9（`perf-e2e`、取引5,000件・領収書2,000件）＋ 同期13（`sync-e2e`、偽Supabase＋2端末。S13 容量の上限）＋ **Cloudflare 同期22×2（`cfsync-e2e`、C22 はサーバーを作り直した後のつなぎ直し（2026-12-28）、C16〜C19 は設定・設定のし直し・2つのタブ・届いていない画像（2026-12-22）、2026-12-14：本物の中継サーバーのコード＋2端末。iPhone 側を WebKit でも）**＋ **両方の端末の直しの合わせ方 16×2（`conflict-e2e`、2026-12-24 K-46）**＋ 入力保護・回帰12（`ux-e2e`）＋ プレビュー2（`preview-e2e`）＋ **iPhone のタッチ操作 7×2（`touch-e2e`、WebKit と Chromium。v2.12.0 で照合画面 T7）** ＋ 既存データの移行8（`migrate-e2e`、本物の v2.2.0 からの更新・M4 本番 v2.14.2 に戻しても新しい項目が消えない・M5 書き出しの後に v2.15.0 へ戻してもデータと控えが残る・M6・M7 本番 v2.15.0／v2.17.0 からの更新と戻しの予行）＋ 読み取り方針・簡単登録8（`quick-e2e`）＋ ChatGPT 一括読み取り 13×2（`gptrun-e2e`、Chromium と WebKit。v2.14.2 で G10 途中で手動の方式に切り替わらない・G11 自動の再開・G12 共有が基本・G13 実機の状態からの更新）＋ **一覧の一括操作 11×2（`bulk-e2e`、v2.9.0、Chromium と WebKit）** ＋ **実際の使い方に近い大きな流れ8（`scenario-e2e`、v2.10.0：遠征3つ・3通貨・カード2枚・領収書55枚・明細124行・オフライン・再開・再取り込み）** ＋ **回答待ちの管理・貼り付け・PDF 8×2×2（`paste-e2e`、v2.11.0：iPhone と Mac の画面、Chromium と WebKit）** ＋ **キーボード表示・入力画面 7×2（`kb-e2e`、v2.11.0：visualViewport の代役で iOS のキーボードを再現、Chromium と WebKit のダーク）** ＋ **カード明細の取り込み 8×2（`cardimp-e2e`、v2.13.0：入口・カードごと・行の修正・複数の領収書で1件の決済・私的利用、Chromium と WebKit）** ＋ **照合画面の操作性 7×2（`cmsafe-e2e`、v2.14.0：戻る・反映せず戻る・該当なし・保留・選択解除・明示した分だけ確定・弱い候補、Chromium と WebKit）** ＋ **描き直しと保存前の入力 7×2（`drafts-e2e`、2026-12-28 K-48）** ＋ **自動更新 6×2（`update-e2e`、v2.14.1：本番 v2.13.0 からの更新・操作中は待つ・準備できないときは今の版を残す、Chromium と WebKit）** ＋ **まとめ取り込み 8×2（`shots-e2e`、2026-12-17 K-38：混在の画像・同じ決済のまとめ・二重登録の防止・カード明細を既存の照合へ・Claude API は1回1枚）** ＋ **ChatGPT の回答の自動判別5（`route-e2e`、v2.10.2：領収書 K…／明細 S… の混在・両方の画面から取り込み・重複防止）** ＋ **請求書・読み取り失敗後の再取り込み 8×2（`reimport-e2e`、2026-12-21 K-39：失敗した画像だけ同じバッチで取り込み直す・保存前は確認して置き換え・保存済みは二重登録しない・請求書／精算書／振込明細／返金）** ＋ **予納金・遠征費の精算 9×2（`billing-e2e`、2026-12-21 K-40：未払いの請求・振込明細で支払済み・追加請求額・返金予定と返金・遠征の画面・経費計上日・内訳で分ける・既存データ）** ＋ **PRIVATE STUDIO 用の書き出し 7×2（`studio-e2e`、2026-12-22 K-41）**＋ **MY FENCING の大会から遠征を作る 7×2（`fencing-e2e`、2026-12-24 K-44）**＋ **年またぎ 5×2（`yearend-e2e`、2026-12-22：端末の時計を 2027-01-01 の朝にする）**。＋ **インポートと精算の記録 8×2（`import-e2e`、2027-01-02：Excel の日付を5つの時間帯で・アプリが出した表の読み戻し・ごみ箱に入れた支出）**。中継サーバーは `npm run test:worker`（40件。同期を含む）。全画面の表示の点検は `npm run test:layout`（iPhone・Mac の幅とダークで横のはみ出し・不正な表示を検査。`npm test` には含めない、2026-12-16）。本物の Cloudflare の実行環境（workerd）での同期は `npm run test:workerd`（6件、2026-12-16。GitHub Actions「Test」でも実行）。同期サーバーの `docs/supabase/schema.sql` は `npm run test:schema`（本物の PostgreSQL で権限・競合を検査。`npm test` には含めない、2026-12-10）
  - `ai-e2e.js` は `worker/node_modules`（`@anthropic-ai/sdk`）が必要: 初回は `npm run test:worker` か `cd worker && npm install`
  - 並行してテストする場合はポートを変える: `E2E_PORT=8866 AI_E2E_PORT=8868 UX_E2E_PORT=8870 PERF_E2E_PORT=8880 SYNC_E2E_PORT=8883 SYNC_E2E_SB_PORT=8884 npm test`
  - `npm test` は最初に失敗したテストファイルで止まる（後のファイルは実行されない）点に注意

## データ管理方法（最重要）

ユーザーの実データ（領収書画像・取引・設定）は **iPhone の Safari 内（オリジン `https://kanoarisa0-ctrl.github.io`）の IndexedDB / localStorage にのみ存在** する。GitHub にもこの開発環境にも無い。

- IndexedDB のストア: `misc` / `tx` / `rc` / `images` / `snaps` / `syncQueue`（README.md 参照）
- localStorage の主なキー: `kh_user_id`, `kh_last`, `kh_fx_cache_v1`, OCR.space 設定（ON/OFF・APIキー）、同期（`kh_cloud_cfg` URL・公開キー／`kh_cloud_session` トークン／`kh_cloud_state` 受信位置など／`kh_device_id`／`kh_cloud_purged`）。旧 `sb_url`/`sb_key` は使われない
- 削除は論理削除（`del` に日時）→ ごみ箱から復元可能
- バックアップ: アプリ内「メニュー → 出力・バックアップ」の暗号化バックアップ（画像込み）、端末内自動スナップショット（14日）

### データを失わないための絶対ルール
1. **URL（ユーザー名 `kanoarisa0-ctrl`・リポジトリ名 `keihi-app`・パス）を変えない**。変えると別オリジン/別パス扱いになり、ホーム画面のアプリから既存データが見えなくなる
2. **IndexedDB の DB名 `keihi-app` を変えない。version を下げない。既存ストアを削除しない**。スキーマ変更は version を上げ、`onupgradeneeded` で既存データを移行する
3. データ形式を変える場合は、旧形式を読めるマイグレーションとテストを必ず追加
4. Service Worker の `activate` で消してよいのは **Cache Storage（アプリのファイル）だけ**。IndexedDB/localStorage を消す処理を入れない
5. GitHub Pages の公開設定（Settings → Pages → Source: GitHub Actions）を変更しない
5a. **ホーム画面のアプリアイコンを継続利用する**：`manifest.json` の `start_url`・`scope`・`id`・アイコンを不用意に変更しない
6. 大きな変更をリリースする前に、ユーザーに **暗号化バックアップの作成** を依頼する

## 開発ルール

- 作業前に `git status` と `git log` で状態を確認
- 変更後は必ず `npm test`（全ファイル）を全件PASSさせてからコミット。`worker/` を変更したら `npm run test:worker` も
- コミット前に `node --check js/*.js` で構文確認（1行の文の途中に `//` コメントを入れると以降が無効になり、アプリが起動しなくなった事例あり）
- 新機能・修正には対応するテストを追加
- **更新管理（v2.3.0〜）**：デプロイ時に GitHub Actions がアプリ本体のハッシュを `service-worker.js` の `BUILD_ID` に埋め込む。アプリのファイルが変われば利用者の端末で自動的に更新が検知され、**操作の途中でなければ自動で切り替わる**（v2.14.1〜 `js/updater.js`。起動・再開のたびに確認、入力画面・入力中・長い処理の間は待ち「新しいバージョンがあります」を表示。長い処理は `holdUpdate()` で囲む）。**手動でキャッシュ名を上げる必要はない**。公開時に `version.json` も作る。**Service Worker の登録を外す・データやキャッシュを消す方式の「復旧」は入れない**（取得に失敗し続けるとオフラインで起動できなくなる）
  - `const BUILD_ID = 'dev';` の行の形を変えない（デプロイ時の置換対象。単体テストで検査）
  - 版数表記は `js/core.js` APP_VERSION・`service-worker.js` APP_VERSION・`package.json` version の3か所を **同じ値** にする（単体テストで検査）。機能リリース時に上げる
  - `js/` や `vendor/` にファイルを追加したら `service-worker.js` の APP_ASSETS / VENDOR_ASSETS に追加する（漏れは単体テストで検出）
  - **`vendor/` のファイル（自作の `vendor/ocr-worker.js` を除く）は不変扱い**。中身を変えるときはファイル名を変える（言語データ等は更新のたびに再ダウンロードしない設計のため）
  - Service Worker はこのアプリのキャッシュ（`keihi-app-*` / `keihi-vendor-*` / `keihi-dynamic-*` と旧形式 `v*:static`）だけを削除する。同じオリジンの他アプリのキャッシュ、IndexedDB、localStorage には触れない
- 無駄な整形変更をしない。コメントは「なぜ」が非自明な場合のみ
- `main` への push は即本番反映（＝ユーザーのiPhoneに配信）。**force push 禁止**
- 機能開発はブランチで行い、テスト後に main へ反映するのが望ましい
- コミット作成者には GitHub の noreply アドレスを使う: `git config user.name kanoarisa0-ctrl` / `git config user.email 363140584+kanoarisa0-ctrl@users.noreply.github.com`（会社のメールアドレスは使用禁止）
- **force push・Git履歴の書き換えはユーザーの明示的な承認なしに実行しない**。**過去の履歴は現時点では書き換えず維持する**（会社アドレスの履歴削除手順は将来用として GIT_HISTORY_CLEANUP.md に保管）
- **会社アカウントに依存しない**（会社の GitHub・メール・クラウドサービスを使わない）。**2026-12-30 本人の決定：開発に会社の Claude を使うのは可**（アプリ・データ・GitHub・Cloudflare は個人のアカウントのまま。GitHub をつなぐ範囲は HANDOFF.md 8章）。**2027-01-02 本人の決定：移行先は「別のアカウント」とし、会社に限らない**
- 機能の状態は **「実装済み」「テスト済み（自動テスト）」「実機確認済み／実機未確認」** を区別して HANDOFF.md に記録する（未実装を実装済みと混同しない）
- **資料更新のルール（必須・2026-12-02 ユーザー指示）**：修正・機能追加・仕様変更のたびに、同じコミット（または同じ作業の区切り）で関連資料を更新して GitHub に push する。このルール自体も維持する
  | 変更の種類 | 必ず更新する資料 |
  |---|---|
  | すべての変更 | HANDOFF.md（状況・未完了・不具合）、CHANGELOG.md（版ごとの変更。不具合の修正は「過去の不具合」表にも、再発防止のテスト名と一緒に）、PROGRESS.md（作業の行の状態） |
  | 本人の新しい指示・決定 | DECISIONS.md（新しい行を上に追記）。仕様なら MASTER_BRIEF.md の K 節・L 節にも |
  | 実機確認の報告 | DEVICE_CHECK.md（不具合なら HANDOFF.md 4章・CHANGELOG.md にも） |
  | 仕様の追加・変更 | MASTER_BRIEF.md（L節の該当分野と、指示の原文要旨を K 節に追記） |
  | データ構造・保存方法・同期 | DATA_SCHEMA.md（＋移行とテスト）、BACKUP_GUIDE.md（復元への影響）、SECURITY.md（外部送信が増える場合） |
  | 公開環境・PWA・デプロイ・外部サービス | DEPLOYMENT_GUIDE.md、.env.example（名前のみ） |
  | 操作の変更 | USER_GUIDE.md（毎月・毎年の作業なら docs/OPERATIONS.md も） |
  | 復旧・障害対応の手順 | docs/RECOVERY.md（公開・サーバーの手順は docs/WITHOUT_CLAUDE.md） |
  | 外部に送る情報・個人情報の扱い・同梱するプログラム | docs/legal/LEGAL_NOTES.md（同梱プログラムは vendor/THIRD_PARTY_LICENSES.txt も。中身を変えるときはファイル名を変える） |
  | テストの追加・変更 | TEST_GUIDE.md |
  | ユーザーの操作が必要になったこと | TODO.md と HANDOFF.md 7章 |
- GitHub に push できなかった場合は「保存済み」と報告しない（原因と必要な対応を報告する）。最新の状態がローカルや一時セッションにしか無い状態で作業を終えない

## セキュリティ・プライバシー

- APIキー・認証情報・パスワードをコード・資料・コミットに書かない（Supabase URL/キー、OCR.space キーは利用者の端末の localStorage にのみ保存する設計）
- 個人情報・会社の機密情報（会社名・会社メール・会社カードの明細など）をリポジトリに入れない
- **実物の領収書画像を絶対にコミット・push しない**（リポジトリは公開）。検証用の実画像は `/tmp` 等 git 管理外で扱う
- 外部への画像送信は、ユーザーが設定で明示的に有効にした場合のみ（無料運用を維持）

## 禁止事項・注意事項

### ❌ してはいけないこと
1. 撮影日を利用日として自動確定する
2. 支払方法を推測で自動設定する（本文に「現金」「クレジット」等の明確な手がかりがある場合のみ）
3. 読み取れなかった情報を無理に埋める（未確認として扱う）
4. 外部サービスへの暗黙の通信
5. フレームワーク・ビルドツールの導入、ゼロからの作り直し
6. 公開URL・DB名の変更、既存データを消す可能性のある処理
7. ユーザーに確認せずに仕様を変更・追加する

### ⚠️ 注意点
- iPhone 実機（WebKit）での動作は未確認の項目が多い（特にオフライン撮影・パスキー・共有シート）。クラウド環境では `npx playwright install webkit` で WebKit（Safari のエンジン）を入れてタッチ操作を再現できる（ネットワーク許可 `cdn.playwright.dev` が必要な場合あり）。UI を変えたら touch-e2e を WebKit で通す
- **同期先は 2026-12-14 から Cloudflare**（K-36）：中継サーバーの Durable Object `SyncStore`（`worker/src/sync.js`。owner＝行と使用量、blob-0〜7＝画像）。本人確認は AI 読み取りのパスキーのセッションを共用（Guard の `syncAuth`）。アプリは `kh_cloud_cfg.type:'cf'`、`js/cloud.js` の `backend`（Supabase と Cloudflare を切り替え。送信待ち・rev・競合の仕組みは共通）。下の Supabase 版は予備
- **iPhone/Mac 同期は `js/cloud.js`（CloudSync）**（2026-12-02 作り直し。旧 `sync.js`/`auth.js` は削除）。Supabase を fetch で直接呼ぶ（CDN 不要）。未設定なら一切通信しない。端末での保存は `Store.onWrite` → 送信待ち（IndexedDB `syncQueue`、キー `種類:ID`）→ RPC `sync_push`（base rev 付きの条件付き書き込み）。受信は `Store.applyRemote`（`updated` を変えず送信待ちにも入れない）。各データの `_sync: {r: 最後に受け取った rev, u: ユーザーID}`、領収書の `cloud: {path,size,at}` は同期用。両方の端末の直しは `js/merge.js` で項目の組ごとに合わせ、食い違いはデータの `conf` に付けて同期する（v2.18.0〜。DATA_SCHEMA §9）。**保存するときは、元のオブジェクトを書き換えずに写しを `Store.put` に渡す**（直す前の内容と比べるため）。サーバー側は `docs/supabase/schema.sql`、手順は `docs/supabase/SETUP.md`
- **設定（misc `settings`）は1件にすべて入っているので、同期・復元でまるごと置き換えない**（`SyncLogic.mergeSettings`、CHANGELOG 74・75）。複数のタブは `keihi-app-store`・`keihi-app-outbox`（BroadcastChannel）で共有する（77）
- 保存の安全策（v2.3.0〜）: 設定は書き込みのたびに `st.settings` を更新／`navigator.storage.persist()` を要求／起動は端末データ優先（認証・通信を待たない）／IndexedDB の接続切れは自動で開き直す／重要な書き込みは `Store.written(id)` で完了確認
- 中国語OCRは未対応、傾き補正・切り抜きは未実装

## ファイル構成の要点

```
keihi-app/
├─ index.html            アプリ本体のHTML/CSS、SW登録
├─ manifest.json         PWAマニフェスト
├─ service-worker.js     オフラインキャッシュ・更新管理（BUILD_ID はデプロイ時に自動埋め込み）
├─ js/
│  ├─ core.js   共通関数・初期マスタ    ├─ db.js     IndexedDB
│  ├─ store.js  データ読み書き・暗号化  ├─ calc.js   集計（精算・確定申告・チケット）
│  ├─ ocr.js    OCR・解析・OCR.space   ├─ fx.js     為替レート
│  ├─ ui.js     h()/Sheet/pickGrid     ├─ forms.js  入力フォーム
│  ├─ views1.js / views2.js  各画面    ├─ io.js     Excel/CSV/ZIP入出力
│  ├─ cloud.js  iPhone/Mac 同期（任意）   └─ main.js 起動・タブ切替
│  ├─ backup.js 分割暗号化バックアップ・復元・バックアップ状況（Backup）
│  ├─ finance.js カード照合（v2.8.0〜 カード登録・ChatGPT 明細・返金・二重計上防止 findCardTwin。v2.8.1〜 逆算レートと参考レートの比較 ratePool/refRate/rateCheck、全体の割り当て）・確定請求額・精算書テンプレート・仕訳（Fin、純粋関数）
│  ├─ views3.js カード請求額画面（カード登録・照合状況5分類・明細取り込み、取り込み途中は localStorage `kh_card_session`）・精算書作成・テンプレート/勘定科目の設定
│  ├─ merge.js  両方の端末の直しの合わせ方（Merge、DOM 非依存。K-46。項目の組 GROUPS・三者比較 merge3・選択待ち open/choose・PRIVATE STUDIO に渡さない組 EXPORTED。取引などに項目を足したら GROUPS にも足す。無い項目は「内部の記録」として新しい方になる）
│  ├─ conflict.js 「両方の端末で直したデータ」の画面と「直しの記録」（Conflicts。保存は cloud.js の resolveConflict・restoreFrom）
│  ├─ todo.js   ホームの「やること」（HomeTodo）
│  ├─ bulk.js   一覧の複数選択と一括操作（BulkOps＝計算・Bulk＝画面。Bulk.bar／Bulk.openActions。新しい一覧にも使う）
│  ├─ ai.js / ai-prompt.js  AI読み取り
│  ├─ gptq.js   ChatGPT回答待ちの管理（GptQueue：領収書のバッチ＋明細の依頼 kh_card_ai_req、一覧・破棄・再送、やることの項目）
│  ├─ updater.js 新しい版の確認と自動適用（Updater・holdUpdate。Service Worker の登録もここ）
│  ├─ clip.js   クリップボードからの貼り付け（Clip：⌘V・「貼り付け」ボタン・貼り付け欄、読めない環境の案内）
│  ├─ billing.js 予納金・遠征費の精算（Billing、DOM 非依存。2026-12-21 K-40：未払いの請求 `payStatus`・`bill`・支払済みにする・返金予定と返金・遠征ごとの状況 `tripStatus`。実際の支出の集計は未払いを含めない＝`Calc.isUnpaidExp`、確定申告の年は `Calc.bookDateOf`）
│  ├─ studio.js PRIVATE STUDIO 用の費用の書き出し（2026-12-22 K-41。StudioCore＝計算・StudioExport＝画面。書き出した費用の控え misc `_t:'stexp'` は追記だけ。費用の ID は常に取引の ID、結び付いていない費用は `event_id:'#free'`。仕様は docs/INTEGRATION_SPEC.md 6章）
│  ├─ shots.js / shotcore.js  スクリーンショット・領収書のまとめ取り込み（2026-12-17、K-38。Shots＝画面・ShotCore＝同じ決済のまとめ・二重登録の判定・カード明細の行の整理。カード明細の照合は views3.js の既存の画面に渡す。回答のバッチは M…、進行は localStorage `kh_shots`）
│  ├─ fencing.js MY FENCING の大会のファイルから遠征の候補を作る（2026-12-24、K-44・v2.19.0 で公開済み。FencingCore＝計算・FencingImport＝画面。既存の遠征は上書きせず本人が選ぶ。遠征の `fencingId` は studio.js の書き出しで費用の結び付け先に使う）
│  ├─ links.js  ほかのアプリとのつながり（2026-12-24、K-47・未公開。Links＝画面と写しの準備。サーバー側は worker/src/link.js。サーバーの設定が無い間は何も表示せず、何も送らない。写しは cloud.js の placeCopy が同期の最後に置く。試験は test/links-e2e.js・test/linkflow-e2e.js（始める→止める→前の版に戻す）と worker/test。本人の手順は docs/AUTO_COSTS_STEPS.md）
├─ vendor/               同梱ライブラリ・OCR言語データ（`vendor/pdf-cmaps/`＝PDF.js の日本語 cMap。PDF を開くときは必ず cMapUrl を指定）
├─ icons/                アプリアイコン（PNG・SVG）
├─ docs/INTEGRATION_SPEC.md  個人HP等との将来連携の仕様
├─ worker/               AI読み取り用の中継サーバー（Cloudflare Workers。公開対象外）
├─ test/                 unit.js / real-server.js / real-e2e.js / ai-e2e.js
├─ scripts/              make-dist-zip.js
└─ .github/workflows/deploy.yml
```

## UI部品メモ
- **描き直しと保存前の入力（K-48）**：同期の受信などで画面はいつでも描き直される。タブの画面に入力欄と「保存」ボタンを直接置くときは、`Drafts.parts()` の `part(key, () => 要素)` で包み、保存で `Drafts.saved(要素)` を `Store.saveSettings` より**前**に呼ぶ。`input` が起きない操作（行の削除など）は `Drafts.touch`。一覧の保存は `Drafts.mergeList` で今の内容と合わせる（開いたときの一覧をまるごと書かない）。描き直しは `scheduleRefresh` を通す（押している間は待つ）
- `h()` でDOM生成、`Sheet.open()` でモーダル
- `pickGrid(id, options, value, opts)`（js/ui.js）: ボタン格子で選択。頻出順表示、残りは「その他」、選択中は濃紺。新しい選択UIはこれを使う
- **ボタンの並び（pickGrid・seg・複数のボタン）を `<label>` の中に入れない**（iPhone の Safari でタップが先頭のボタンに回され、JPY 以外の通貨が選べない不具合の原因と推定・2026-12-02）。`field(label, control)` は control が入力欄1つのときだけ `<label>`、それ以外は `<div>` を作る。選択ボタンのクリック処理でボタン自体を作り直さない（表示の切替だけ）。test/touch-e2e.js の T1 が全画面で検査
- **カード明細の照合画面（v2.12.0、K-31）**は `js/views3.js` の `drawOver`（照合状況：分類 `CATS`・絞り込み `CardUI.f`・明細の行 `lineItem`・まとめて操作 `lineActions`／`applyLines` → `applyImport(sel, opts)`）。照合の計算は `Fin.matchStatement`（割り当ては `Fin.assignMax`＝明細全体×支出全体の点数の合計を最大）。候補の行は `<label>` にしない（中に領収書の画像のボタンがあるため）。v2.13.0〜 入口は `openCardImport(cardId)`（ホーム `#q-card`・＋ `#add-card`）、選択の値 `multi:ID,ID`（`selIds()` で支出IDの配列に。`Fin.multiCands`・`Fin.multiIds`）、行の修正 `editLine`、手動の組み合わせ `openCombine`。**v2.14.0（K-33）〜 確定は本人が選んだ分だけ**：`choices(st)` の `get`（明示の選択か確実な一致）と `sugg`（表示だけの候補）を分ける。選択の値 `''`＝選択解除。確定の対象は `confirmTargets()`（チェック∩選択あり∩保留でない）。上部 `drawTop`（`#cm-top-back`・`#cm-top-discard`）、下部の固定欄 `drawDock`（`#cm-dock`・`#cm-confirm`）。弱い候補（`weak`・`nonCard`、`Fin.scoreCandidate`）は最有力にしない
- **一覧の複数選択と一括操作**は `js/bulk.js`：`Bulk.bar({picked, visible, all, onChange})` で選択バー、`Bulk.openActions(取引IDの配列)` で共通メニュー（v2.9.0、K-25「どの一覧からでも複数選択してまとめて処理」）。新しい一覧にもこれを使う
- **円換算が未確定の外貨（`Calc.isMissing`）は 0円として表示・集計しない**（v2.10.0）。金額の表示は `yenOf(t)`（js/ui.js）、未確定の件数の注記は `missNote()`、状態は `Fin.jpyStatus`（jpy/confirmed/rate/provisional/missing）。新しい集計・出力もこれに従う
- **入力画面・キーボード表示の共通設計（v2.11.0、K-30）**：モーダルは必ず `Sheet.open`／`confirmDlg` を使う（`Viewport`（js/ui.js）が見えている領域 `--vvt`/`--vvh` への追従・背後の固定と inert・重なり・入力欄の表示位置を担当）。独自の `position:fixed` のモーダルを作らない。`.sheet-wrap,.dlg-wrap` の位置指定は index.html の1か所だけ（以前、後ろの `inset:0` がキーボード用の指定を上書きした・CHANGELOG 58）。入力欄の文字は16px以上。勝手に `focus()` してキーボードを出さない。ChatGPT の回答の取り込み画面は `answerSheet`（ボタンで読み取り、手入力欄は折りたたみ）。test/kb-e2e.js が全入力画面で検査
- `append(null)` は DOM の仕様で "null" という文字になるため、`js/ui.js` で null・undefined・false を無視するようにしてある（消さない）
- 金額の読み取りは `num()`（js/core.js）。欧州式の小数（`28,50`）に対応済み。独自の parseFloat を書かない

## OCR の流れ
画像を IndexedDB に保存（ここで「失われない」が確定）→ 端末内OCR（無加工＋コントラスト補正の二重読取り・採点）または有効時のみ OCR.space → チェーン名正規化・履歴照合 → 日付・支払方法の安全チェック → 「要確認」付きでフォームに表示

## テストの特徴
- `ctx.route()` で Service Worker 経由の fetch まで傍受（`page.route()` では不十分）
- 合成画像には日付を埋め込む／重複確認ダイアログに応答が必要

---
**最終更新**: 2026年12月10日（資料の整備：PROGRESS.md・DECISIONS.md・DEVICE_CHECK.md を新設、統合ブランチ `develop`。コードの変更なし）。それ以前：2026年12月9日（v2.14.1（2026-12-09 公開）：新しい版への自動更新（起動・再開のたびに確認し、操作の途中でなければ自動で切り替え）。v2.14.0（2026-12-09 公開）：カード明細の照合画面の操作性（戻る・選択解除・保留・本人が選んだ分だけ確定・弱い候補）。v2.13.0（2026-12-08 公開）：カード明細の取り込みの入口・カードごとの管理・行の修正・複数の領収書で1件の決済・私的利用。v2.12.0（同日公開）：カード明細の照合画面の見直し。v2.11.0：ChatGPT回答待ちの管理・貼り付けでの取り込み・PDF の日本語。v2.10.2：ChatGPT の回答で領収書とカード利用明細を自動判別。v2.10.1：一括操作の残りの一覧を統一。v2.10.0：品質改善・実用性の総点検）
