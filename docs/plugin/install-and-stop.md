# 導入と停止の手順（LINE会員カード）

L Harness のプラグインとして、お店ごとの Cloudflare アカウントに入れて使います。L Harness 本体のファイルやデータベース（D1）には手を入れません。

外に出る操作（デプロイ、秘密の値の登録、削除）は、1つずつ確かめながら進めてください。秘密の値はオーナー本人が入力します。

くわしい説明は [README](../../README.md) の「LIFFアプリとリッチメニューの設定」「L Harnessとの接続」「デプロイ」にあります。

## 用意するもの

- 動いている L Harness 本体と、その API キー（このプラグイン専用に発行するのがおすすめ。範囲は絞らない）
- お店の Cloudflare アカウント
- LINE Developers の LINE ログインチャネル（LIFF アプリを作る）。L Harness でつないでいる公式アカウントと**同じプロバイダー**の中に作ります
- Node.js 22 以上、Git

## 導入

1. リポジトリを取得する：`npm install` → `wrangler.example.jsonc` を `wrangler.jsonc` に、`.dev.vars.example` を `.dev.vars` にコピーする
2. プラグイン専用の D1 を作る：`npx wrangler d1 create line-member-card`
   - 出てきた `database_id` を `wrangler.jsonc` に入れる
   - そのあと `npm run db:migrate:remote`
3. 秘密の値を `npx wrangler secret put` で入れる：
   - `QR_SIGNING_SECRET`
   - `SESSION_SECRET`
   - `LINE_HARNESS_API_KEY`
   - 送信Webhook を使うなら `HARNESS_WEBHOOK_SECRET`、ポイントAPI を使うなら `POINTS_API_SECRET`（どちらも32文字以上）
4. `wrangler.jsonc` の `LINE_HARNESS_API_URL` と `LINE_ACCOUNT_ID` を入れる
   - `LINE_HARNESS_API_URL` には、本体 API のオリジンを入れます（`/console` は付けない）
5. `DRY_RUN` は `"true"`、`triggers.crons` は `[]` のまま `npm run deploy`
6. LINE Developers で LIFF アプリを作る（エンドポイント URL：`https://<Worker の URL>/liff/`、Scope は `openid` と `profile`）
   - `LIFF_ID` と `LINE_LOGIN_CHANNEL_ID` を `wrangler.jsonc` に入れて、もう一度デプロイする
7. `npm run create-owner -- --remote` でオーナーを作る（パスワードは本人が入力）
8. L Harness でランク用のタグ（例：`会員:ブロンズ`）を作り、会員カードの管理画面「ランク設定」に、そのタグID を入れる
9. 管理画面（`/admin/`）で、ポイント設定・店舗・スタッフを作る
10. 試しに会員カードを開いて加算し、管理画面「L Harness連携」で、L Harness にするはずだったこと（タグ・メタデータ）を確かめる（確認モードでは、書き込まずに記録だけします）
11. まずテスト用の LINE アカウントで `DRY_RUN` を `"false"` にして再デプロイし、L Harness の友だちにタグとメタデータが付くことを確かめる
12. 本番のアカウントでは `DRY_RUN` を `"true"` から始め、同じ順で切り替える
13. 定期処理を有効にする（おすすめ）
    - `triggers.crons` を `["*/5 * * * *"]` にすると、次を行います。
      - 5分ごと：L Harness への送信待ち（失敗したもの）の再送
      - 日本時間3:00を過ぎた最初の回に1日1回：ランクの見直し（12か月の条件を満たさなくなった会員の降格を含む）と、L Harness の友だちに見つからなかった会員の再照合
    - Cloudflare の無料プランでは、cron はアカウント全体で5つまでです。このプラグインが使うのは1つです。
14. 会員カードの入口 `https://liff.line.me/{LIFF_ID}` を、L Harness のリッチメニューなどに置く

### 定期処理がないとき

定期処理がなくても、加算・利用・手動調整のたびに、その場で L Harness へ反映します。ただし、次のことが自動では行われません。

- **L Harness への反映が失敗したときの再送**：管理画面「L Harness連携」の「失敗分をすべて再送」で、手で送り直します。
- **毎日のランクの見直し**：来店のない会員の降格が起きません。管理画面「ランク設定」の「今すぐ見直す」で、手で見直します。
- **未連携会員の再照合**：会員カードを先に使い、あとから友だち追加した人が、L Harness の友だちとつながりません。送信Webhook（`friend_add`）を使うか、会員詳細の「L Harnessへの反映やり直し」で手でつなぎます。

## 停止

### 一時的に止める（データは残す）

1. L Harness への書き込みを止める：`DRY_RUN` を `"true"` にし、`triggers.crons` を `[]` にして再デプロイする
   - 加算・利用はそのまま使えます。L Harness へは送らずに記録だけになります
   - **定期処理を止めると、送信待ちの再送・毎日のランクの見直し・再照合も止まります**
2. 加算・利用そのものも止めるときは、管理画面「店舗・スタッフ」で店舗かスタッフを停止する
3. ポイントAPI を使っていたら、`POINTS_API_ENABLED` を `"false"` にして再デプロイする（呼ばれても 404 になります）

再開するときは、逆の順に戻します。`DRY_RUN` の間にたまった反映は、管理画面「L Harness連携」で確かめてから送ります。

### 完全にやめる

1. お客さまに、お店から会員カードをやめることとポイントの扱いを知らせる（このプラグインからは一斉にお知らせしません）
2. L Harness のリッチメニューなどから、会員カードの入口を外す
   - ランク別リッチメニューを使っていたときは、先に管理画面「デザイン」で設定を外し、L Harness の側でもリッチメニューを確かめる
3. 必要なら、管理画面「会員」から会員CSVを出力して保管する
4. Worker を消す：`npx wrangler delete line-harness-plugin-line-member-card`
   - 画面と API が止まり、Worker の秘密の値も一緒に消えます
5. L Harness で、このプラグイン用に発行した API キー（連携用のスタッフ）を無効にする。送信Webhook を設定していたら消す
6. LINE Developers で LIFF アプリを消す
7. プラグインの D1 を消すかどうか決める：`npx wrangler d1 delete line-member-card`
   - 元に戻せません
   - お客さまの LINE ユーザーID・表示名・ポイントと来店の履歴が入っているので、残す理由がなければ消してください

### やめたあとに残るもの

| 残る場所 | 残るもの | 消し方 |
| --- | --- | --- |
| プラグインの D1（消すまで） | 会員（LINE ユーザーID・表示名）、ポイント・来店・購入金額の履歴、ランクの変化、スタッフ（ハッシュ化したパスワード）、設定、操作ログ、送信の記録 | 手順 7 |
| L Harness の友だち | このプラグインが付けたランクのタグと、メタデータ（`visitCount`・`visitCount12m`・`memberRank`・`pointBalance`・`lastVisitDate`） | L Harness の側で外す |
| L Harness の動き | ランクのタグを起点に始まったシナリオ、ランク別に付けたリッチメニュー | L Harness の側で扱う |
| L Harness の送信履歴 | ランクアップのお知らせ（オンにしていたときだけ） | L Harness の側で扱う |
| LINE | お客さまのトーク画面に届いたお知らせ | 消せない |
