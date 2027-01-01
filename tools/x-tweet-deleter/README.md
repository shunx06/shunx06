# X ポスト選択削除ツール（iPhone）

自分のXのポスト・返信・RTを一覧から選び、まとめて削除する。iPhoneの無料アプリ [Scriptable](https://apps.apple.com/app/id1405459188) 上で動き、サーバーは使わない。

- 本文検索、種類（ポスト / 返信 / RT）、期間、いいね数の上限で絞り込み、個別または一括で選択
- 15分50件のAPI制限に達すると待機し、解除時に通知。中断しても未処理分は次回起動時に選択済みで残る
- 認証情報はiOSキーチェーンにのみ保存（クライアントシークレットは不要）

## 1. X側の準備（初回のみ）

1. [console.x.com](https://console.x.com) に、削除したいアカウントでログインし、アプリを作成する
2. アプリの **User authentication settings** を次のように設定する
   - App permissions: **Read and write**
   - Type of App: **Native App**
   - Callback URI: `http://127.0.0.1/callback`（完全一致が必要）
   - Website URL: 自分のプロフィールURLなど
3. **OAuth 2.0 Client ID** をコピーする（API Key や App ID とは別物）
4. Billing でAPIクレジットを購入する

## 2. iPhone側の準備（初回のみ）

`x-tweet-deleter.js` を「ファイル」アプリの iCloud Drive → Scriptable フォルダに保存する。

## 3. 使い方

1. Scriptable で `x-tweet-deleter` を実行する。初回は Client ID を貼り付け、Xにログインして許可する
2. 読み込み元を選ぶ
   - **最新のポスト**: APIで100件ずつ読み込む。さかのぼれるのは直近の約3,200件まで
   - **Xのアーカイブ**: 全期間が対象で、一覧の読み込みにAPI料金がかからない。Xの設定からデータをダウンロードし、「ファイル」アプリでZIPを展開して `data/tweets.js` を選ぶ
3. 選択して「削除する」。確認画面の件数を見て実行する

削除中は画面を開いたままにする（設定 → 画面表示と明るさ → 自動ロックを一時的に「なし」にすると確実）。

**削除は元に戻せない。** 大量に消す前に、Xのアーカイブをダウンロードしておく。

## 料金と制限（2027年1月1日時点に確認した内容。最新は公式ページを参照）

| 操作 | 料金 | 制限 |
|---|---|---|
| 削除・RT解除 | $0.010 / 件 | それぞれ 50件 / 15分 |
| 自分のポストの読み込み | $0.001 / 件（条件を満たさない場合は $0.005） | 900回 / 15分 |
| アーカイブ内のRTの元ポスト確認 | $0.005 / 件 | |

出典: [X API pricing](https://docs.x.com/x-api/getting-started/pricing)、[Rate limits](https://docs.x.com/x-api/fundamentals/rate-limits)

制限内でも、短期間の大量削除はアカウント側で自動化・スパムと判定される可能性がある（[開発者フォーラム](https://devcommunity.x.com/t/what-is-the-correct-way-to-delete-thousands-tweets-without-getting-suspended/273600)）。数百件以上は日を分ける。

ブラウザ上のXを自動操作する方式は、[Xの自動化ルール](https://help.x.com/en/rules-and-policies/x-automation)で禁止され永久凍結の対象になりうるため採用していない。

## うまくいかないとき

| 症状 | 対処 |
|---|---|
| アプリ内画面でログインできない | 画面を閉じると、Safariで認可する手順が表示される |
| 認可画面で「問題が発生しました」 | Callback URI と Client ID を確認する |
| 削除だけが HTTP 403 になる | App permissions を Read and write にし、「連携を解除」から連携し直す |
| HTTP 402 | APIクレジットを追加する |
