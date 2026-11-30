# マーケット掲載申請の下書き（LINE会員カード）

L Harness Plugin Market の掲載申請フォーム（GitHub の Issue フォーム「プラグイン掲載申請」）に貼る文の下書きです。

- フォーム：https://github.com/Shudesu/line-harness-oss/issues/new?template=plugin-submission.yml
- 題名：`[Plugin] LINE会員カード（ポイント・会員ランク）`
- **申請は公開の Issue になります。** API キー、顧客の情報、店舗の LINE アカウント ID、Worker の URL は書かないでください。
- 送るのは外に出る操作です。オーナーが確かめてから、本人が送ります。

---

## プラグイン名・バージョン

LINE会員カード（ポイント・会員ランク） `line-harness-plugin-line-member-card` 0.3.1

## 解決する課題・できること

飲食店・美容室・小売など店舗の会員カードとポイントカードを、紙やアプリなしで LINE の公式アカウントの中に置けるようにします。会員のランクや来店回数は L Harness の友だちに反映されるので、ランク別・来店回数別の配信を L Harness でそのまま行えます。

- お客さま：リッチメニューから会員カード（LIFF）を開くと、QR コード・ポイント残高・会員ランク・次のランクまでの残り・ポイント履歴が出ます
- スタッフ：スマホのカメラで QR を読み、会計金額を入れるとランクの倍率込みでポイントを加算します。ポイントの利用もできます
- オーナー：会員と履歴、ランク（来店回数と12か月の購入金額で自動判定。昇格・降格）、ポイント設定、店舗とスタッフと権限、会員カードのデザイン、会員CSV、操作ログ、L Harness 連携の状態
- L Harness への反映：ランクのタグの付け外し、友だちのメタデータ（来店回数・ランク・残高・最終来店日）、ランクアップのお知らせ（任意・初期値オフ）、ランク別のリッチメニュー（任意）
- 任意：ほかのプラグイン（モバイルオーダーなど）から、署名付きの API でポイントを付ける・返金で取り消す
- 最初は確認モード（`DRY_RUN`）で、L Harness に書き込まずに、何をするかを記録するだけです

## ソースコードURL・ライセンス

https://github.com/funwave392-sys/line-harness-plugin-line-member-card ／MIT License

## 導入・停止手順のURL

https://github.com/funwave392-sys/line-harness-plugin-line-member-card/blob/main/docs/plugin/install-and-stop.md

## 動作確認した本体・SDK・実行環境のバージョン

- L Harness 本体 v0.24.3（build `492b8bd`）
- `@line-harness/sdk` 0.24.0
- Cloudflare Workers ＋ D1（`compatibility_date` 2026-09-07）、wrangler 4、Node.js 22 以上
- テスト：型チェックと自動テスト 94件（ID トークンの検証、署名付きで使い捨ての QR、二重加算の防止、残高がマイナスにならない、ランクの昇格と降格、確認モード、送信待ちと再送、ポイントAPI の署名と冪等キー、権限など）。実機では、LIFF の会員カード、QR を読んだ加算と利用、ランクの昇格、別のプラグインからの加算と取り消し、確認モードと実際の L Harness への反映（タグ・メタデータ）を確認
- 既知の制限：
  - 定期処理がないときは、反映の再送・毎日のランクの見直し（降格）・未連携会員の再照合を、管理画面から手で行う
  - L Harness の API キーは範囲を絞れない（タグとメタデータを書くため）
  - LIFF アプリは、公式アカウントと同じ LINE プロバイダーに作る
  - 1 Worker で1つの公式アカウント

くわしくは `docs/plugin/compatibility.md` を見てください。

## 使用するAPI・データ・外部送信先

- **L Harness 本体 API**（API キー `LINE_HARNESS_API_KEY`）
  - `GET /api/friends`（`lineUserId`・`lineAccountId` で検索）、`GET /api/friends/:id`：会員を友だちと突き合わせる。読むだけ
  - `POST /api/friends/:id/tags`・`DELETE /api/friends/:id/tags/:tagId`：ランクのタグを付け外しする
  - `PUT /api/friends/:id/metadata`：来店回数・ランク・残高・最終来店日を書く
  - `POST /api/friends/:id/messages`：ランクアップのお知らせ（オンにしたときだけ）
  - `POST /api/friends/:id/rich-menu`・`DELETE /api/friends/:id/rich-menu`：ランク別のリッチメニュー（設定したときだけ）
  - 送信Webhook `friend_add` の受信（任意。署名を確かめる）
  - タグ・シナリオ・リッチメニューを作ることはしません。本体の D1 にも手を入れません
- **LINE ログインの ID トークン検証 API**（`api.line.me/oauth2/v2.1/verify`）
  - LIFF のログインを、サーバーで確かめるためだけに使います。メッセージは送りません。LINE のメッセージ送信 API は呼ばず、送るときは必ず L Harness 経由です
- **そのほかの秘密の値**：`QR_SIGNING_SECRET`、`SESSION_SECRET`、任意で `HARNESS_WEBHOOK_SECRET`・`POINTS_API_SECRET`
  - どの値も `wrangler secret` に置き、リポジトリには入れません
- **プラグインの D1 に保存するもの**
  - 会員の LINE ユーザーID・LINE の表示名
  - ポイント・来店・購入金額の履歴、ランクの変化
  - スタッフ（PBKDF2 でハッシュ化したパスワード）
  - 設定、操作ログ、送信の記録
- **反映の重複防止**
  - 冪等キーを付けて、同じ反映は1回だけ行います
  - 送信待ちの表（outbox）で、間をあけて送り直します
  - 確認モード（`DRY_RUN`）では、書き込まずに記録だけします
- **停止後に残るデータ**
  - プラグインの D1（消すまで）
  - L Harness の友だちに付けたタグとメタデータ、L Harness の送信履歴
  - 消し方は導入・停止手順に書いています

## 作者名・サポート窓口URL

Funwave International Co., Ltd.／https://github.com/funwave392-sys/line-harness-plugin-line-member-card （個別のサポートはしていません。MIT License のとおり現状のままの提供で、使うかどうかは利用者の判断と責任です。不具合の報告は Issues に書けますが、返事や直す時期は約束しません）
