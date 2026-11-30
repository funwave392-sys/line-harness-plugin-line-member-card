# LINE会員カード（L Harness プラグイン）

店舗向けのLINE会員カードです。L Harness本体とは**別のWorker・別のD1**で動き、L HarnessにはSDK／APIを通じてタグと友だち情報（メタデータ）を渡します。

- お客さま：リッチメニューからLIFFを開くと、QRコード・ポイント残高・会員ランク・次のランクまでの残り・ポイント履歴が出ます。
- スタッフ：スマホのカメラでQRを読み取り、会計金額を入れるとランク倍率込みでポイントを加算します。ポイントの利用（減算）もできます。
- オーナー：管理画面で会員・履歴・ランク・ポイント設定・店舗・スタッフ・操作ログ・L Harness連携の状態を管理します。
- L Harness：ランクのタグの付け外し、メタデータ（`visitCount` など）の書き込み、ランクアップのお知らせ（初期値オフ）を行います。**初期値は確認モード（DRY_RUN）** で、何をするかを記録するだけです。

配信（セグメント配信・一斉配信・ステップ配信など）はL Harnessで行います。このプラグインはタグと友だち情報を渡すところまでです。L Harness本体の改造・本体D1の変更はしません。

**お店のオーナー向けの使い方は [docs/owner-guide.md](docs/owner-guide.md)** にまとめています。このREADMEは導入する人（開発・設定担当）向けです。

導入と停止の手順は [docs/plugin/install-and-stop.md](docs/plugin/install-and-stop.md)、動作確認の記録は [docs/plugin/compatibility.md](docs/plugin/compatibility.md) にまとめています。

> このプラグインは Funwave International が作ったもので、L Harness の開発元の公式のものではありません。LINE ヤフー株式会社とも関係はありません。「L Harness」「LINE」は、それぞれの持ち主の名前です。L Harness 本体は [line-harness-oss](https://github.com/Shudesu/line-harness-oss)（MIT License）です。

## サポートについて

- 個別のサポート、導入の代行、問い合わせへの返事はしていません。
- [MIT License](LICENSE) のとおり、現状のままの提供です。使うかどうかは、利用する方の判断と責任でお願いします。
- 不具合の報告は GitHub の Issues に書けます。ただし、返事や直す時期は約束しません。
- API キーやお客さまの情報は、Issues に書かないでください。

---

## 目次

1. [構成](#構成)
2. [仮の値と決まっている値](#仮の値と決まっている値)
3. [ローカルで動かす（Windows）](#ローカルで動かすwindows)
4. [LIFFアプリとリッチメニューの設定](#liffアプリとリッチメニューの設定)
5. [L Harnessとの接続](#l-harnessとの接続)
6. [デプロイ](#デプロイ)
7. [最初のオーナーアカウント](#最初のオーナーアカウント)
8. [L Harness連携の詳細](#l-harness連携の詳細)
9. [セキュリティ](#セキュリティ)
10. [カタログ掲載申請に書く項目](#カタログ掲載申請に書く項目)
11. [停止・削除](#停止削除)
12. [開発メモ](#開発メモ)

---

## 構成

```text
L Harness 本体（変更しない）
    ↑ @line-harness/sdk 0.24.0 ＋ 同じ本体APIの直接呼び出し（不足分のみ）
    ↑ 送信Webhook（friend_add。初期値オフ）
このプラグイン（1つのWorker ＋ 専用D1 ＋ 画面ファイル）
 ├ /liff/    お客さま画面（LIFF）
 ├ /staff/   スタッフ画面（スマホ）
 ├ /admin/   管理画面（PC・スマホ）
 ├ /api/*    Hono の API
 └ Cron      */5 送信待ちの再送 ／ 毎日3:00（日本時間）ランクの見直し・未連携会員の再照合
```

| フォルダ・ファイル | 内容 |
| --- | --- |
| `src/app.ts` `src/index.ts` | Hono アプリと Worker の入口（fetch / scheduled） |
| `src/domain/` | ポイント・ランク・QR・会員・設定・操作ログ |
| `src/auth/` | LIFFのIDトークン検証、会員セッション、スタッフのログイン・試行制限、権限チェック |
| `src/harness/` | **L Harness連携はここだけ**（接続・送信待ち・送信と再送・Webhook受信） |
| `src/routes/` | API（`auth` `liff` `staff` `admin`） |
| `src/jobs/scheduled.ts` | Cron の処理 |
| `migrations/` | プラグイン専用D1のスキーマと初期値 |
| `web/` | 画面（Vite ＋ Preact）。`npm run build:web` で `dist-web/` に出力 |
| `scripts/create-owner.mjs` | 最初のオーナーアカウントを作る |
| `test/` | テスト（Vitest。D1は Node.js 組み込みの SQLite で再現、L Harness SDK は偽物に差し替え） |

ひな形は L Harness 本体の `pnpm plugin:create`（条件タグ付けテンプレート）で作成しました（SDK `0.24.0` の固定・独立した構成・wrangler 4 のため）。連携テンプレートは wrangler 3・MCPサーバー用の依存を含むため使っていません。

### 動作確認したバージョン

| 対象 | バージョン |
| --- | --- |
| L Harness 本体 | **v0.24.3**（build `492b8bd`、2026-10-20）で実機確認（2026-11-17：LIFF → QR → 加算 → ランク昇格 → タグ・メタデータ反映 → リッチメニューから起動）。仕様は `main` の `f48e0ac`（2026-11-16）のソースでも確認 |
| `@line-harness/sdk` | `0.24.0`（固定。`package-lock.json` も管理対象） |
| wrangler | 4.162.0 |
| Node.js | 22 以上（24.16.0 で確認） |

---

## 仮の値と決まっている値

画面から変えられるものは、管理画面の「ランク設定」「ポイント設定」で変更できます。

| 項目 | 値 | 状態 |
| --- | --- | --- |
| L Harness | 自分で立てるOSS版（最新の main 相当）を想定 | 決定 |
| 店舗数 | 1（`本店`。管理画面で追加可） | 決定 |
| ポイント | 100円で1ポイント、1ポイント未満は切り捨て | 決定 |
| 利用の上限 | 1回 100,000ポイントまで（1ポイント＝1円） | 決定 |
| ランク | ランクなし ／ ブロンズ（来店3回 または 1万円）／ シルバー（5回 または 3万円）／ ゴールド（15回 または 10万円） | 決定 |
| 条件の組み合わせ | どちらか | 決定 |
| 判定期間 | 直近1年（今日を含む365日）。上がるのは会計のとき、下がるのは毎日の見直し | 決定 |
| 特典 | ポイント倍率 ランクなし1倍／ブロンズ1倍／シルバー1.2倍／ゴールド1.5倍。倍率は会計前のランクで計算 | 決定（ランクなしの1倍は仮） |
| ランクアップのお知らせ | オフ。文面は管理画面で編集 | 決定（初期文面は仮） |
| スタッフの認証 | スタッフごとのアカウント（ログインID＋パスワード） | 決定 |
| 管理画面のログイン | ログインID＋パスワード、2要素認証なし | 決定 |
| QRの有効期限 | 5分、使い捨て | 決定 |
| ポイントの有効期限 | なし | 決定 |
| メタデータ `visitCount` | 累計の来店回数（数値）。直近1年は `visitCount12m` | 決定 |
| friend_add Webhook | 作る。初期値オフ | 決定 |
| 会員登録 | LIFFを初めて開いたときに自動登録。LINEの表示名以外は集めない | 決定 |
| いちばん下のランクの名前 | 「ランクなし」 | **仮** |
| 利用（減算）だけの読み取りも来店に数える | 数える（同じ日・同じ店舗で1回） | **仮** |
| 会計金額の入力上限 | 1回 9,999,999円（打ち間違い防止） | **仮** |
| 会員画面の有効時間 | 1時間（過ぎたらLINEから開き直し） | **仮** |
| スタッフ・管理画面のログイン有効時間 | 12時間 | **仮** |
| ログイン試行の上限 | ログインIDごとに15分で5回、IPごとに15分で20回。超えたら15分ロック | **仮** |
| パスワードの長さ | 10文字以上 | **仮** |
| L Harnessへの再送 | 1・2・4・8・16分あけて計6回。だめなら「失敗」として管理画面に表示 | **仮** |
| 日次の処理時刻 | 日本時間 3:00 を過ぎた最初の5分ごとの回（定期実行は `*/5 * * * *` の1つだけ） | **仮** |
| ポイントの取り消し・返品 | 専用機能なし。手動調整（理由必須）で対応 | **仮** |

---

## ローカルで動かす（Windows）

### 0. 先に確認すること（Windowsでつまずきやすい点）

1. **フォルダの場所は短いパスにする**（例：`C:\dev\line-member-card`）。
   Windows には 260 文字のパス長の制限があり、深いフォルダに置くと `node_modules\@cloudflare\workerd-windows-64\bin\workerd.exe` が制限を超えて `wrangler dev` が起動しません。
2. **Microsoft Visual C++ 再頒布可能パッケージ（x64）を最新版にする**。
   `wrangler dev` が「There was an access violation in the runtime... outdated Microsoft Visual C++ Redistributable」で止まる場合はこれが原因です。Microsoft の公式ページ <https://learn.microsoft.com/ja-jp/cpp/windows/latest-supported-vc-redist> から「X64」版をダウンロードしてインストールし、PCを再起動してください。
   いまの版は PowerShell で確認できます：`Get-ItemProperty HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64 | Select Version`（v14.4x 以上が目安）。
3. Node.js 22 以上（<https://nodejs.org/ja> の LTS 版）。

### 1. インストール

PowerShell で：

```powershell
cd C:\dev\line-member-card
npm install
Copy-Item wrangler.example.jsonc wrangler.jsonc
```

`wrangler.example.jsonc` はひな形です。コピーした `wrangler.jsonc` に自分の環境の値（D1のID、LIFF ID、L HarnessのURLなど）を入れます。`wrangler.jsonc` は `.gitignore` に入っているので、リポジトリには入りません。

### 2. 秘密の値（ローカル用）

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

- `QR_SIGNING_SECRET` と `SESSION_SECRET` に、それぞれ別の32文字以上のランダムな文字列を入れます。作り方の例：
  `[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])`
- `DEV_FAKE_LIFF=true` は、LINEアプリなしで会員画面を試すための開発用ログインです。**localhost からのアクセスでだけ有効**で、本番では設定しません。
- `LINE_HARNESS_API_KEY` は空でかまいません（確認モードで「何をするか」の記録はできます）。

### 3. D1（ローカル）の準備とオーナー作成

```powershell
npm run db:migrate:local
npm run create-owner
```

### 4. 起動

```powershell
npm run dev
```

`http://localhost:8787` で起動します（画面は起動時にビルドされます。画面を直しながら試すときは、別のターミナルで `npm run dev:web` を実行すると自動で再ビルドされます）。

| 画面 | URL |
| --- | --- |
| お客さま（開発用ログイン） | <http://localhost:8787/liff/> |
| スタッフ | <http://localhost:8787/staff/> |
| 管理 | <http://localhost:8787/admin/> |

### 5. 一連の流れを試す

1. `/liff/` を開き「この会員で開く」→ QRコード・残高0・ランクなしが表示されます。
2. 別のタブで `/staff/` にオーナーでログイン。PCのカメラで画面のQRを写すか、「カメラが使えないとき」にコードを貼り付けます（開発用ログインのときだけ、会員画面のQRの下に「（開発用）QRの中身をコピー」が出ます）。
3. 会計金額 `12000` を入力して「確定する」→ 120pt 加算、ブロンズに昇格、来店1回。
4. もう一度同じQRを読むと「使用済み」、利用ポイントを残高より多く入れると「ポイントが足りません」になります。
5. `/admin/` で会員の詳細・ポイント履歴・ランク変更履歴・「L Harnessへの反映」（確認モードの記録）を確認します。

### 6. スマホのカメラで試す（任意）

カメラは https か localhost でないと使えません。Cloudflare のトンネルで一時的な https のURLを作れます：

```powershell
npx cloudflared tunnel --url http://localhost:8787
```

表示された `https://〜.trycloudflare.com/staff/` をスマホで開きます（開発用ログインは localhost 以外では無効なので、会員画面は本物のLIFFで試すか、PC側の `/liff/` を使います）。

### 7. テスト

```powershell
npm test
npm run typecheck
```

テストは workerd を使わず、Node.js 組み込みの SQLite で D1 を再現して動かします（`test/d1-shim.ts`。`batch()` は D1 と同じく1つのトランザクション）。L Harness の SDK は `test/fake-harness.ts` の偽物に差し替えています。

主なテスト：不正なトークン、期限切れのQR、残高不足、二重処理（同じQR・同じ操作キー・同時更新）、同じ日の重複来店、ランクの昇格と降格、権限のないスタッフによる管理操作、L Harnessへの送信失敗と再送、L Harnessに友だちがいない会員、確認モードの記録、Webhookの署名検証。

### ローカルの定期処理を手で動かす

```powershell
curl.exe "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"     # 送信待ちの処理
curl.exe "http://localhost:8787/__scheduled?cron=0+18+*+*+*"       # ランクの見直し・再照合をすぐ動かす（手動）
```

---

## LIFFアプリとリッチメニューの設定

> **LIFFは、L Harnessでつないでいる公式アカウントと同じ LINE プロバイダーの中に作ってください。**
> LINEのユーザーIDはプロバイダーごとに違う値になります。別のプロバイダーで作ると、会員カードのユーザーIDとL Harnessの友だちが一致せず、タグもメタデータも反映されません。

1. [LINE Developers コンソール](https://developers.line.biz/console/) で、公式アカウント（L Harnessで使っているもの）と**同じプロバイダー**を開きます。
2. 「新規チャネル作成」→「LINEログイン」を作成します（既存のLINEログインチャネルでも可）。
   - アプリタイプ：ウェブアプリ
3. 作成したチャネルの「チャネル基本設定」にある **チャネルID** を控えます → `wrangler.jsonc` の `LINE_LOGIN_CHANNEL_ID`。
4. 「LIFF」タブ →「追加」：
   - LIFFアプリ名：会員カード
   - サイズ：Full
   - エンドポイントURL：`https://<このWorkerのURL>/liff/`（デプロイ後のURL）
   - Scope：`openid` と `profile` にチェック（`openid` がないとIDトークンが取れません）
   - 友だち追加オプション：On（Aggressive / Normal はお好みで）
5. 発行された **LIFF ID** を `wrangler.jsonc` の `LIFF_ID` に入れます（公開してよい値です）。
6. LIFFのURL `https://liff.line.me/<LIFF ID>` が会員カードの入口になります。
7. リッチメニュー：L Harness の管理画面（リッチメニュー）か LINE Official Account Manager で、ボタンのアクションを「リンク」にして `https://liff.line.me/<LIFF ID>` を設定します。

---

## L Harnessとの接続

### 1. APIのURL

`wrangler.jsonc` の `LINE_HARNESS_API_URL` に、L Harness本体のWorkerのURL（例：`https://line-harness.xxxx.workers.dev`）を入れます。管理画面の `/console` などは付けません。

L Harness と会員カードが**同じCloudflareアカウントの `workers.dev`** にある場合、Worker どうしの通常の fetch は Cloudflare に止められ、本文のない `HTTP 404`（エラー1042）になります。`wrangler.jsonc` の `compatibility_flags` に入れてある `global_fetch_strictly_public` がこれを避ける設定なので、消さないでください。

### 2. アカウントID

L Harness で使っている LINE アカウントの ID を `LINE_ACCOUNT_ID` に入れます。APIで確認する場合：

```powershell
curl.exe -H "Authorization: Bearer <APIキー>" https://<L HarnessのURL>/api/line-accounts
```

返ってきた一覧の `id` を使います（L Harness の管理画面のアカウント設定にも表示されます）。

### 3. APIキー

1. L Harness の管理画面 →「スタッフ」で、連携専用のスタッフ（例：名前「会員カード連携」、権限 staff）を追加します。
2. **API の範囲（apiScopes）は絞らない**でください。範囲を絞った連携用キー（`messages:read` / `messages:send`）では、タグもメタデータも書けません。
3. 作成時に一度だけ表示される APIキーを控え、Worker の secret に入れます：

```powershell
npx wrangler secret put LINE_HARNESS_API_KEY
```

PowerShell で「スクリプトの実行が無効になっている」と出る場合は、`npx` の代わりに `npx.cmd`（`npm` は `npm.cmd`）と打ってください。実行ポリシーを変える必要はありません。

ローカルでは `.dev.vars` の `LINE_HARNESS_API_KEY=` に入れます。**キーをコード・リポジトリ・ブラウザに入れないでください。**

### 4. ランク用のタグを作り、IDを調べる

1. L Harness の管理画面「タグ」で、`会員:ブロンズ` `会員:シルバー` `会員:ゴールド` などのタグを作ります（「ランクなし」にタグは不要）。
2. タグIDを調べます：

```powershell
curl.exe -H "Authorization: Bearer <APIキー>" https://<L HarnessのURL>/api/tags
```

3. 会員カードの管理画面「ランク設定」で、各ランクの「L HarnessのタグID」に入れて保存します。

タグを付けると、そのタグを起点にした L Harness のシナリオや自動化が動くことがあります。確認モードを外す前に、L Harness 側の設定を確かめてください。

### 5. 確認モード（DRY_RUN）で確かめる

初期値は `DRY_RUN = "true"` です。この間は、友だちの**読み取りだけ**を行い、書き込みはしません。

- 会員カードの管理画面「L Harness連携」または会員詳細の「L Harnessへの反映」に、「どの友だちに、どのタグを付け外しし、何を書き込むか」が記録されます。
- `friend` が `"unverified"` の場合は、APIキー等が未設定で友だちを確認していません。

### 6. 確認モードを外す

1. まずテスト用の公式アカウントか、自分のLINEだけで確認します。
2. `wrangler.jsonc` の `DRY_RUN` を `"false"` にして再デプロイします（`npm run deploy`）。
3. 管理画面「L Harness連携」で「送信済み」になることを確認します。失敗があれば「失敗分をすべて再送」で再送できます。

### 7. （任意）友だち追加の通知（送信Webhook）

L Harness には、イベントを外部へ送る「送信Webhook」があります（管理画面の「Webhook」、API は `/api/webhooks/outgoing`）。会員カードは `friend_add` を受け取り、**会員カードを先に使っていて、あとから友だち追加した人**をすぐにL Harnessの友だちとつなぎ、タグとメタデータを送り直します。受け取らない場合も、毎日3時の再照合でつながります。

1. 32文字以上のシークレットを作り、`npx wrangler secret put HARNESS_WEBHOOK_SECRET` で設定します。
2. `wrangler.jsonc` の `HARNESS_WEBHOOK_ENABLED` を `"true"` にして再デプロイします。
3. L Harness の管理画面「Webhook」で送信Webhookを追加します：URL `https://<このWorkerのURL>/api/harness/webhook`、イベント `friend_add`、シークレットは手順1と同じ値。

署名（`X-Webhook-Signature` = HMAC-SHA256）を検証し、15分より古い通知と同じ通知の重複は受け付けません。

### 8. （任意）ほかのプラグインからポイントを付ける（ポイントAPI）

モバイルオーダーなど、別の Worker から会員カードにポイントを付けるための、サーバー同士で呼ぶAPIです。既定ではオフで、オフの間は 404 を返します。

1. 32文字以上のランダムな値を作り、`npx wrangler secret put POINTS_API_SECRET` で設定します。QR・セッションの鍵とは別の値にします。呼ぶ側にも同じ値を、その側の secret として設定します。
2. `wrangler.jsonc` の vars に `"POINTS_API_ENABLED": "true"` を足して、再デプロイします。
3. 呼ぶ側には、会員カードの URL と店舗ID（管理画面「店舗・スタッフ」の店舗のID）を伝えます。

| エンドポイント | 用途 |
|---|---|
| `POST /api/integrations/points/earn` | 加算。本文 `{ lineUserId, storeId, amountYen, source, externalRef, displayName? }`。会員がいなければ作る |
| `POST /api/integrations/points/reverse` | 取り消し（返金など）。本文 `{ originalIdempotencyKey, reason }` |
| `GET /api/integrations/points/operations/{冪等キー}` | 結果の確認。`{ status: "earned" \| "reversed", earnedPoints, operationId }` |

- **認証**：ヘッダー `X-LMC-Timestamp`（UNIX秒）と `X-LMC-Signature`。署名は `v1=` + base64url(HMAC-SHA256(POINTS_API_SECRET, `v1\n{timestamp}\n{METHOD}\n{path}\n{sha256hex(本文)}`))。時刻のずれは±300秒まで。失敗の理由は返さず、一律 401 です。Cookie のセッションは使いません。
- **冪等キー**：POST には `Idempotency-Key`（8〜100文字、`[A-Za-z0-9._:-]`）が必須です。同じキーの再送には最初の結果を `replayed: true` で返し、同じキーで中身が違えば 422 です（加算の `displayName` は比べません）。
- **計算**：スタッフ画面の会計と同じです（会計前のランクの倍率、来店は1日1回、ランクはその場で上がる、L Harness へ同期）。履歴の理由は `{source}:{externalRef}`、操作ログは `points_api.earned` です。
- **取り消し**：元の加算で付いたポイントを戻し、購入金額からも引きます。取り消した会計は、ランク判定の購入金額と、ダッシュボードの売上合計から外れます。来店の記録とランクはそのままで、ランクは毎日3時の見直しで決まり直します。残高が足りなければ、一部だけ戻すことはせず `409 insufficient_balance` を返します。1つの加算は1回だけ取り消せます。
- レスポンスに、会員IDや個人情報は入りません。

---

## デプロイ

L Harness 本体の Worker 名・更新コマンドは使いません。このプラグインの Worker（`line-harness-plugin-line-member-card`）だけを更新します。

```powershell
npx wrangler login
npx wrangler d1 create line-member-card
```

表示された `database_id` を `wrangler.jsonc` の `d1_databases[0].database_id` に入れます。

```powershell
npm run db:migrate:remote
npx wrangler secret put QR_SIGNING_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put LINE_HARNESS_API_KEY
npm run deploy
npm run create-owner -- --remote
```

`wrangler.example.jsonc` の `triggers.crons` は `[]`（定期処理なし）から始まります。動作を確かめたら `["*/5 * * * *"]` にして再デプロイしてください。定期処理がないと、L Harness への反映の再送・毎日のランクの見直し（降格）・未連携会員の再照合が自動では行われません（[導入と停止の手順](docs/plugin/install-and-stop.md#定期処理がないとき)）。

デプロイ後に表示される URL（`https://line-harness-plugin-line-member-card.<アカウント>.workers.dev`）を、LIFF のエンドポイントURLに設定します。

- 本番の secret に `DEV_FAKE_LIFF` は**設定しないでください**。
- スキーマを変えたときは `migrations/` に新しいファイルを追加し、`npm run db:migrate:remote` を実行してからデプロイします。

---

## 最初のオーナーアカウント

```powershell
npm run create-owner              # ローカル
npm run create-owner -- --remote  # 本番
```

ログインID・表示名・パスワード（10文字以上・入力は表示されません）を聞かれます。パスワードはその場で PBKDF2-SHA256（10万回）でハッシュ化され、平文はどこにも保存されません。2人目以降は管理画面「店舗・スタッフ」から追加します。

パスワードを忘れた場合：別のオーナーが「パスワード再設定」をするか、`npm run create-owner` で別のオーナーを作ります。

---

## L Harness連携の詳細

### やること

| いつ | L Harness に対して |
| --- | --- |
| 会員登録・会計・利用・手動調整・ランク変更 | 友だちのメタデータを書き込む：`visitCount`（累計来店回数・数値）、`visitCount12m`（直近1年）、`memberRank`（ランク名）、`pointBalance`（残高）、`lastVisitDate`（YYYY-MM-DD） |
| 同上（ランクにタグIDが設定されているとき） | 今のランクのタグが付いていなければ付け、ほかのランクのタグが付いていれば外す |
| ランクが上がったとき（お知らせがオンのとき） | `friends.sendMessage` 相当でテキストを送る |
| 同上（ランクにリッチメニューIDが設定されているとき） | その友だちのリッチメニューを、今のランクのメニューに切り替える（`friends.setRichMenu`）。メニューのないランクになったら個別の設定を外す（`friends.removeRichMenu`）。前回と同じなら呼ばない |

- `visitCount` は公式プラグイン「条件タグ付け」がそのまま使える数値です（例：来店3回以上でタグ付け）。
- メタデータの書き込みは「追加・更新（マージ）」で、ほかのキーは消しません。送る直前の会員の最新の値を書くので、再送で古い値に戻ることはありません。
- LINEのメッセージ送信APIは直接呼びません。お知らせも必ずL Harness経由です。

### 送信の流れ

1. ポイント操作と同じD1のトランザクションで、送信待ち（`harness_outbox`）に積みます。
2. レスポンスを返した後に送ります。**L Harnessへの送信に失敗しても、ポイント操作は成功のまま**です。
3. 失敗したら 1・2・4・8・16分あけて自動で再送（5分ごとのCronも拾います）。6回失敗、またはAPIキーの誤りなど直らない失敗は「失敗」として管理画面に出ます。
4. L Harness の友だちに見つからない会員は「スキップ（friend_not_found）」として記録し、会員カードはふつうに使えます。毎日3時の再照合（または friend_add Webhook）でつながります。

### 二重処理を防ぐキー

| 操作 | キー |
| --- | --- |
| タグ追加・解除 | `member-card:<会員ID>:<ランク変更ID>:add|remove:<タグID>` |
| ランクアップのお知らせ | `member-card:rankup:<ランク変更ID>` |

L Harness 側でキーごとに最初の結果が再生されるため、再送しても二重に付け外し・送信されません（本体の `docs/api-idempotency.md`）。お知らせが「要確認（409 line_delivery_requires_review）」になった場合は自動で再送せず「失敗」にします。L Harness 側で配信状況を確かめてください。

### SDK 0.24.0 で足りない部分（重要）

資料の指定どおり SDK は npm 公開版の `0.24.0` に固定しています。ただし `0.24.0` には次の3つが**入っていません**（本体リポジトリの未公開ソースにだけあります）：

- `friends.findByLineUserId`
- `addTag` / `removeTag` / `sendMessage` の `idempotencyKey`
- `friends.list` の `lineUserId` 絞り込み

そのため `src/harness/client.ts` で、**同じL Harness本体のAPI**を直接呼んで補っています（`GET /api/friends?lineUserId=&lineAccountId=`、`Idempotency-Key` ヘッダー付きの `POST/DELETE /api/friends/:id/tags`、`POST /api/friends/:id/messages`）。`friends.get` と `friends.setMetadata` は SDK を使っています。新しいSDKが公開されたら、この補完部分を SDK の呼び出しに置き換えてください。

**必要な本体の機能**：`lineUserId` での友だち検索と、冪等キー（本体のマイグレーション `076_api_idempotency_keys.sql` / `077_api_line_sends.sql`）。2026-11-16 時点の `main` には入っています。本体 v0.24.3 では `lineUserId` の絞り込みが無視されることを実機で確認しました。そのため、友だち一覧を100人ずつページをたどり、ユーザーID・アカウントIDが完全に一致する友だちを探しています（上限2,000人。超える場合は連携画面に「探しきれませんでした」と出ます。本体を更新して絞り込みが効けば1回の呼び出しで済みます）。冪等キーに対応していない本体では、再送のときに二重送信になる可能性があります。**本体を更新してから DRY_RUN を外してください。**

---

## セキュリティ

- LIFFのIDトークンはサーバーでLINEの検証API（`https://api.line.me/oauth2/v2.1/verify`、チャネルIDの一致も確認）で確かめ、ユーザーIDをクライアントの言うまま信じません。
  - プラグインのガイドラインにある「`api.line.me` を直接呼ばない」は、メッセージ送信と記録を本体に任せるための決まりです。この検証APIは**本人確認だけ**に使い、メッセージは送りません。メッセージ（ランクアップのお知らせ）は必ず L Harness の `POST /api/friends/:id/messages` を通します。LINE のメッセージ送信API・チャネルアクセストークンは使いません。
- QRには会員IDと使い捨てのID・有効期限（5分）を入れ、HMAC-SHA256で署名します。LINEのユーザーIDは入れません。読み取ったQRは使用済みとして記録し、二度と使えません。スタッフ画面からの送信には操作キー（`Idempotency-Key`）を付け、通信の再送で二重に加算されません。
- 残高はアプリ側の確認に加え、D1の `CHECK (balance >= 0)` でもマイナスを防ぎます。同じ会員への同時更新は楽観ロックで片方を取り消します。加算・利用・手動調整は必ず履歴に残ります。
- 権限：スタッフはスタッフ画面のAPIだけ。管理画面のAPI（会員一覧・CSV・設定・スタッフ管理など）はすべてオーナーだけです。スタッフは割り当てられた店舗でだけ操作できます。
- パスワードは PBKDF2-SHA256（10万回・ソルト付き）で保存。ログイン試行に上限があります。セッションはランダムな値をハッシュで保存し、Cookie は `HttpOnly; Secure; SameSite=Strict`。書き換えの要求は同じオリジンからのものだけ受け付けます。スタッフを停止・権限変更するとログイン中の端末も切断されます。
- ポイントAPI（`/api/integrations/*`）は既定でオフです。HMAC-SHA256 の署名と時刻（±300秒）で認証し、比較は時間の変わらない方法で行います。POST は冪等キー必須で、二重に加算されません。
- 会員CSVは数式として実行されないよう加工し、出力は操作ログに残ります。
- APIキー等の秘密の値は `wrangler secret`（ローカルは `.dev.vars`）だけで扱います。画面に返すのは公開値（LIFF ID）だけです。
- 画面には CSP などのセキュリティヘッダーを付けています（`web/public/_headers`）。

---

## カタログ掲載申請に書く項目

申請文の下書きは [docs/plugin/market-submission.md](docs/plugin/market-submission.md) にあります。[掲載申請フォーム](https://github.com/Shudesu/line-harness-oss/issues/new?template=plugin-submission.yml)は公開Issueになります。**APIキーや顧客データは書かないでください。**

| 項目 | 記入例 |
| --- | --- |
| プラグイン名 | LINE会員カード（ポイント・会員ランク） |
| 概要 | LIFFの会員QR、スタッフのQR読み取りでポイント加算・利用、来店回数と購入金額で会員ランクを自動判定。ランクのタグと来店情報をL Harnessの友だちに反映 |
| ソースURL | （このリポジトリのURL） |
| ライセンス | MIT |
| 動作確認したバージョン | L Harness v0.24.3（build 492b8bd）で実機確認、`main` f48e0ac（2026-11-16）でソース確認／ `@line-harness/sdk` 0.24.0 |
| 使うAPI | `GET /api/friends`（lineUserId・lineAccountId で検索）、`GET /api/friends/:id`、`PUT /api/friends/:id/metadata`、`POST /api/friends/:id/tags`、`DELETE /api/friends/:id/tags/:tagId`、`POST /api/friends/:id/messages`（お知らせがオンのときだけ）、`POST /api/friends/:id/rich-menu`・`DELETE /api/friends/:id/rich-menu`（ランク別リッチメニューを設定したときだけ。SDK `friends.setRichMenu` / `removeRichMenu`）、送信Webhook `friend_add` の受信（任意） |
| 必要な権限 | 範囲を絞らないスタッフAPIキー（タグ・メタデータの書き込みのため） |
| L Harnessに送る情報 | 友だちID宛てに：ランクのタグ、メタデータ（visitCount, visitCount12m, memberRank, pointBalance, lastVisitDate）、ランクアップのお知らせ文（任意） |
| プラグインが保存する情報 | 専用D1に：LINEユーザーID、LINEの表示名、ポイント・来店・購入金額の履歴、スタッフのアカウント（パスワードはハッシュ）、操作ログ |
| 外部への送信 | L Harness本体と、IDトークン検証のための LINE のログイン検証API（`https://api.line.me/oauth2/v2.1/verify`）だけ。LINEのメッセージ送信APIは呼ばず、送信はすべて L Harness 経由 |
| 導入手順 | README の「L Harnessとの接続」「デプロイ」 |
| 停止の手順 | README の「停止・削除」 |
| 初期状態 | 確認モード（DRY_RUN=true）、お知らせオフ、Webhook受信オフ |

---

## 停止・削除

- **L Harnessへの書き込みだけ止める**：`DRY_RUN` を `"true"` に戻して `npm run deploy`。
- **定期処理を止める**：`wrangler.jsonc` の `triggers.crons` を `[]` にして `npm run deploy`（送信待ちの再送とランクの見直しも止まります）。
- **会員カード全体を止める**：`npx wrangler delete`（このプラグインの Worker だけが消えます）。リッチメニューのリンクも外してください。
- **データを消す**：`npx wrangler d1 delete line-member-card`（元に戻せません。必要なら先に会員CSVを出力）。
- 停止しても、L Harness 側に付けたタグ・メタデータ・開始済みのシナリオは残ります。必要に応じて L Harness 側で外してください。
- L Harness の送信Webhookを設定していた場合は、L Harness の管理画面から削除してください。

---

## 開発メモ

- 型チェックは `@cloudflare/workers-types` を使います（`wrangler types` は workerd を起動するため使っていません）。
- テストはスタッフ画面・管理画面のUIまでは自動化していません。画面は手で確認してください。
- 変更履歴は `CHANGELOG.md` に書きます。

ライセンス: MIT
