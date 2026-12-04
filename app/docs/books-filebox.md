# 証憑（ファイルボックス）

領収書・請求書の写真や PDF を先に入れておき、あとで帳簿に添付する機能です（2026-12-04）。freee会計 の「ファイルボックス」に流れと見た目を寄せました。会計の全体は [books.md](books.md)、画面の決まりは `docs/ui-guidelines.md` §11。

機能の切り替え `filebox`（会計 → 科目と設定 → 機能の切り替え）で使い始めます。既定は「使わない」で、そのあいだは画面にも API にも出ません（404）。

## 1. 誰が何をできるか

入れるのは、会計の権限の 3 つ目「**証憑を入れる**」（`accounting.filebox`）です（2026-12-04 委員長の決定「別権限にしよう」）。「会計を見る」「請求と入金の確定」とは別に、設定 → 会計の権限で付けます（確定を持っていても、入れるにはこの権限が要ります）。

| 操作 | できる人 |
|---|---|
| 入れる（写真か PDF、1 枚ずつ。複数を選ぶと順に送る） | 証憑を入れる |
| 見る・開く | 会計を見る（全部）。証憑を入れる だけの人は、自分が入れた分だけ（帳簿に添付したあとのファイルは開けず、一覧の小さい画像と添付先だけが見える） |
| 内容（種類・日付・金額・取引先・メモ）を直す | 入れた本人（添付する前）、会計の確定 |
| 対象外にする・未処理に戻す | 入れた本人、会計の確定 |
| 帳簿に添付する（記帳して添付・既存に添付）・添付を外す | 会計の確定 |

区画「証憑」は、会計を見るか証憑を入れるを持つ人に出ます。

## 2. 状態

- **未処理**：箱にある。
- **添付済み**：仕訳（版 `'1'`）か取引（版 `'2'`）に付いている。
- **対象外**：帳簿に付けない（重複・控えなど）。消さずに残る。前の版のアプリで、帳簿の画面から「外す」を押された証憑もここに出る（「帳簿から外された」）。

状態は領収書の持ち主から読みます（`filebox_items` に添付先を写さない）。単式への切り替えで仕訳が取引に変わっても、領収書と一緒に動くためです。

## 3. 保存

- ファイルは今の領収書の仕組み（`receipts` と `books-receipts/`）のまま、持ち主 `box` で置きます。`filebox_items` には番号（No.）と、人が書いた内容と、一覧用の小さい画像を持ちます。
- 一覧用の小さい画像：写真を入れるとき、画面が端末の上で長い辺 480px の JPEG（1 枚 約 25 KB）を作って一緒に送ります（`thumb`、256 KB まで）。一覧はそれを出し、開いたときだけ元のファイルを読みます。作れないとき（PDF・ブラウザが読めない画像）は一覧も元のファイルを出します。
  - 測った値（2026-12-04・デモ・幅 375px・2.8 MB の写真 12 枚）：小さい画像なしでは、最初の画面まで 10 Mbps で 14 秒（17 MB）・3 Mbps で 47 秒、全部で 33.5 MB。小さい画像ありでは 0.3 秒・0.6 秒、全部で 0.3 MB。
  - API の応答はアプリ全体で `no-store` のまま（`http/app.ts`）。一覧に戻ったときは、ブラウザがページの中で持っている画像を使うので読み直さない（測った値で 0.01 MB）。
- 開いた PDF（2026-12-05）：写真と同じく左に出します。画面がファイルを読み、その場で作った `blob:` のアドレス（型は応答によらず `application/pdf` に固定）をブラウザの PDF ビューアの枠に入れます（`filebox/PdfPreview.tsx`。印刷タブの `PrintView.tsx` と同じやり方）。ファイルのアドレスそのものは `X-Frame-Options: DENY` と `sandbox` のまま枠に入れません。ブラウザがページの中で PDF を出せないとき（`navigator.pdfViewerEnabled` が false＝Android の Chrome、PDF を保存する設定）と、読み込めなかったときは、今までどおり PDF の印と「新しいタブで開く」に、理由を一行添えて出します。一覧は今までどおり PDF の印です。
- 添付すると、領収書の持ち主を仕訳（`journal`）か取引（`tx`）に付け替えます。添付先の領収書の上限（5 枚）は今と同じです。
- 帳簿の画面で、箱から来た領収書を「外す」と、外した扱いにせず箱（未処理）に戻ります。仕訳に直接付けた領収書は今までどおり「外した」になります。
- 箱にある領収書は、領収書の経路（`/api/books/receipts/:id/remove`）では外せません（422。対象外は証憑の画面で）。
- 何も消しません。履歴は `history` の `box`（証憑の側）と、添付先の仕訳・取引の側の両方に残ります。

## 4. API（`/api/books/filebox`）

| 経路 | 中身 |
|---|---|
| `GET /api/books/filebox?state=open\|attached\|ignored\|all&page=` | 一覧（新しい順・24 件ずつ）・状態ごとの件数・帳簿の版 |
| `POST /api/books/filebox`（multipart、`file` 1 つと、あれば `thumb`） | 入れる |
| `GET /api/books/filebox/:id/thumb` | 一覧用の小さい画像（無ければ 404） |
| `GET /api/books/filebox/:id?state=` | 1 件・前後（‹ ›）・履歴 |
| `PUT /api/books/filebox/:id` `{ expectedVersion, fields }` | 内容を直す |
| `POST /api/books/filebox/:id/ignore`・`/restore` `{ expectedVersion }` | 対象外にする・未処理に戻す |
| `GET /api/books/filebox/:id/candidates?q=` | 添付する先の候補（同じ金額 → 検索 → 日付の近い順。20 件） |
| `POST /api/books/filebox/:id/attach` `{ expectedVersion, target: { kind, id } }` | 添付する。同じ添付をもう一度送っても変わらない |
| `POST /api/books/filebox/:id/detach` `{ expectedVersion }` | 外して未処理に戻す |

「記帳して添付」は、画面が仕訳を作る（`POST /api/books/journals`）→ 添付する、の 2 回の要求です。添付に失敗したときは、作った仕訳に添付し直すボタンを出します（仕訳を 2 回作らない）。版 `'2'` には記帳のフォームがまだ無いので、既存の取引に添付だけを出します。

## 5. 表

- `filebox_items`（頭 `filebox_`）：`id`・`no`（通し番号）・`receipt_id`・`kind`・`doc_date`・`amount_yen`・`partner`・`memo`・`thumb`・`thumb_type`・`ignored_at`・`ignored_by`・`version`・作った／直した人と時刻。
- バックアップの件数に `books.filebox_items` が増えます。`books.sqlite3` の版（`'1'`）は上げません。
- 前の版に戻したとき（2026-12-04 に確かめた範囲）：変更前の main（4dd720d）のコードで、証憑の入ったデモのデータを開いた。会計の `me`・`summary`・仕訳の一覧と詳細・領収書の取得（箱にある分も）・予算・立替精算・マスターシートの状態はどれも 200 で、添付した PDF は仕訳の領収書として出た。`/api/books/filebox` は 404（その版には無い）。箱にある領収書は持ち主 `box` のまま残り、その版の画面には出ない。その版で添付済みの領収書を「外す」と「外した」になり、この版に戻すと証憑の「対象外（帳簿から外された）」に出る（試験あり）。**本番の今の戻し先（a7c7264・差し込み口より前の作り）では試していない。**
- 件数は会計の区画の切り替えに「証憑 n」（未処理の数）で出ます。

## 6. 試したこと

- `app/tests/contacts/books-filebox.test.ts`（デモの合成データ・15 本）：切り替え・権限（証憑を入れるだけの人は自分の分だけ・添付後は開けない・外すと見えない）・入れる・一覧用の小さい画像（前の作りの表に列を足すことも）・直す・409・対象外と戻す・候補（同じ金額・検索・近い日付）・添付と同じ要求の繰り返し・ほかの先への添付の拒否・帳簿の画面の「外す」で箱に戻る・直接の領収書は今までどおり・5 枚の上限・前の版の「外す」の扱い・版 `'2'` の取引への添付。
- `app/tests/e2e/books-filebox.spec.ts`：写真を入れる → 内容を書く → 記帳して添付 → 同じ金額の 2 枚目を既存の仕訳に添付、対象外 → 未処理に戻す。

## 7. 取り込み API（鍵で呼ぶ入口、2026-12-04）

ブラウザのログインを使わずに、本番の中のプログラム（Bot・サーバーの上のスクリプト）が証憑を入れて、帳簿に添付するための入口です。委員長の決定：「C で」（自動処理用の API を足す）、「① で」（鍵ごとに誰として記録するかを決める）、「設定で分ける」（入れるだけ／添付も）。

### 設定 `books-filebox-ingest.json`（メールの設定の隣）

```json
{ "version": 1, "keys": [
  { "id": "bot", "keyFile": "/secrets/filebox-ingest-bot.key", "as": null, "attach": false },
  { "id": "chair-import", "keyFile": "/secrets/filebox-ingest-chair.key", "as": "<委員の利用者 ID>", "attach": true }
] }
```

- `as: null` の鍵は「自動取り込み（<id>）」として記録します。委員の利用者 ID を書いた鍵は、その委員として記録し、その委員の権限のまま動きます（入れるには「証憑を入れる」、添付には「請求と入金の確定」）。
- `attach: false` の鍵は、入れることと、自分が入れた証憑の内容を直すことだけができます。`attach: true` で、候補を見て帳簿に添付できます。
- 鍵は 32 バイト以上のランダム値、所有者だけが読める権限（600）、鍵どうしもメールの設定のほかの鍵とも別にします。ログや記録に出しません。
- 鍵が示すのは「その鍵を持っている人」です。委員に結んだ鍵は、その委員の実行でだけ読める場所に置きます（VPS に入れる保守の人は読めるので、人数を絞る）。
- ファイルが無いか読めないときは、入口が無いだけで、アプリはふつうに起動します。

### 経路（どれも POST・JSON）

| 経路 | 中身 |
|---|---|
| `/internal/books/filebox/items` | 入れる：`{ ref, name, data（base64）, thumb?（base64・一覧用の小さい画像）, fields? }`。同じ `ref`（取り込み元の印。例 `drive:sha256:<16進>`・`discord:<メッセージ ID>:<番号>`）は 2 回目から `duplicate` で何もしない |
| `/internal/books/filebox/list` | 一覧：`{ state?, page?, ref? }` |
| `/internal/books/filebox/update` | 内容を直す：`{ id, expectedVersion, fields }` |
| `/internal/books/filebox/candidates` | 添付する先の候補：`{ id, q? }`（`attach` の鍵だけ） |
| `/internal/books/filebox/attach` | 添付：`{ id, expectedVersion, target: { kind, id } }`（`attach` の鍵だけ） |

- 署名は svc-auth/v1（`app/src/server/tasks/signing.ts`）。client は `filebox-ingest:<鍵の id>`、actor は空、時刻は 30 秒以内、ノンスは 1 回だけ、パスと本文のバイト列に掛けます。
- インターネット経由（信頼するプロキシ＝Caddy から来た要求）は、鍵に関係なく 404。ログインの Cookie だけでは通りません（401）。
- 証憑の切り替えが「使わない」のあいだは 404。

### 道具 `app/scripts/filebox-ingest.py`（Python 3・標準ライブラリだけ）

```bash
python3 filebox-ingest.py --base http://<アプリの内部の宛先>:5178 --key-id bot --key-file <鍵> list --state open
python3 filebox-ingest.py ... put <ファイル> --ref drive:sha256:<16進> [--thumb <小さい JPEG>] [--fields '<JSON>']
python3 filebox-ingest.py ... candidates <fb_…> [--q 言葉]
python3 filebox-ingest.py ... attach <fb_…> --version <n> --journal <jn_…>
python3 filebox-ingest.py ... batch <manifest.jsonl>   # 1 行 1 件：{"file","ref","thumb"?,"fields"?,"attach"?}
```

本番では VPS の上から、アプリのコンテナの内部の宛先へ直接呼びます（Caddy を通らない道）。2026-12-04 に、ホストから内部の経路へ届くこと（鍵なしで 401）を読むだけで確かめました。

### 試したこと

- `app/tests/mailbox/books-filebox-ingest.test.ts`（Discord ログインの形・本番と同じ門・7 本）：プロキシ経由・鍵の設定なし・切り替えが使わないは 404、署名なし・知らない鍵・本文の差し替え・時刻ずれ・ノンスの使い回し・actor 付き・ログインの Cookie だけは 401、重複、入れるだけの鍵は自分の分だけ直せて添付は 403、委員に結んだ鍵はその委員の権限（証憑を入れるが無いと 403・確定が無いと添付は 403）で記録もその委員、委員でない ID の鍵は 403、設定ファイルの検査。
- Python の道具は、手元で立てたサーバーに対して put・重複・list・candidates・batch（入れて添付）を通した（使い捨ての試験・リポジトリには入れていない）。
