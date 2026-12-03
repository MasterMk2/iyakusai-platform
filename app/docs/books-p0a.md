# 会計の機能の足し方（差し込み口）

会計に新しい機能（現金出納帳・明細から記帳・書類の発行・購入申請など）を、ほかの機能と同じファイルを触らずに足すための決まりです（2026-12-03 から）。会計の全体は [books.md](books.md)。

この変更で、今ある画面と API の見た目・動きは変えていません。立替精算の処理を置き場所だけ移しました。

## 1. 置き場所

機能ごとに自分のフォルダを持ちます。

- サーバー：`app/src/server/books/<機能>/`（経路・保存・画面に返す形・デモの合成データ）
- 画面：`app/src/client/components/books/<機能>/`
- 型：`app/src/shared/books-<機能>.ts`
- 試験：`app/tests/contacts/books-<担当>-*.test.ts`、画面の試験は `app/tests/e2e/books-<担当>.spec.ts`
- 説明：`app/docs/books-<担当>.md`（`books.md` には目次の 1 行だけ）

立替精算は `app/src/server/books/claims/` に移しました（`store.ts`＝表の読み書き、`routes.ts`＝`/api/books/claims`、`views.ts`＝画面に返す形と仕訳、`schema.ts`＝表、`demo.ts`＝デモの申請）。表・SQL・応答・権限・文言は前と同じです。画面（`ClaimsSection.tsx`）は前のままです。

## 2. 登録する場所（どれも 1 行ずつ足す）

| 足すもの | ファイル | 一覧の名前 |
|---|---|---|
| 経路 | `app/src/server/books/routes.ts` | `BOOKS_ROUTE_MODULES` に `register<機能>Routes` |
| 画面の区画 | `app/src/client/components/books/BooksView.tsx` | `BOOKS_SECTIONS` |
| 機能の切り替え | `app/src/shared/books-features.ts` | `BOOKS_FEATURES` |
| 表 | `app/src/server/books/tables.ts` | `BOOKS_MODULE_SCHEMAS` |
| バックアップの件数 | `app/src/server/books/tables.ts` | `BOOKS_BACKUP_TABLES` |
| デモの合成データ | `app/src/server/books/demo.ts` | `BOOKS_DEMO_SEEDS` |
| マスターシートのタブ | `app/src/server/books/sheet-tab-modules.ts` | `BOOKS_SHEET_TAB_MODULES`（2026-12-03 P0b-3。[books-p0b.md](books-p0b.md) §3） |

公開デモ（GitHub Pages）で新しい区画を巡回させるときは、`app/scripts/pages-demo/record.mjs` の `BOOKS_SECTIONS` にも足します。機能の切り替えが「使わない」のあいだは、デモにも出ません。

## 3. 経路（`register<機能>Routes(app, ctx)`）

`registerBooksRoutes` が帳簿を開いたあと、一覧の順に呼びます。`ctx`（`app/src/server/books/context.ts`）で使えるもの：

- 誰か：`ctx.member(request)`（委員。臨時スタッフは 403）、`ctx.viewer(request)`（会計を見る）、`ctx.editor(request)`（会計の確定）、`ctx.can(user, 権限)`
- 書き込み：`ctx.checked(() => …)`（入力の誤りと断られた書き込みを 422・409 にする）、`ctx.changed()`（マスターシートを書き直す合図。書いたら必ず呼ぶ）
- 年度と日付：`ctx.today()`・`ctx.thisYear()`・`ctx.yearOf(日付)`
- 名前・部局・科目：`ctx.nameOf(id)`・`ctx.departmentsOf(user)`・`ctx.books()`・`ctx.accountViews()`
- 履歴：`ctx.historyView(行)`、自分の履歴の文言は `ctx.addHistoryText((h) => 文言 | null)`
- 切り替え：`ctx.featureOn(キー)`、`ctx.requireFeature(キー)`（「使わない」のあいだは 404）。**新しい機能の経路は、はじめに `ctx.requireFeature` を呼ぶ**
- 件数：`ctx.addSummaryCount(区画のキー, (年度) => 件数)`（`/api/books/summary` の `sectionCounts` に入り、区画の切り替えのボタンに出る）
- 保存：`ctx.store`（`books.sqlite3`）。自分の表は自分のフォルダの保存のクラスから読み書きし、`ctx.store.tx(...)` で同じトランザクションに入れる

取引（お金の動き）を書くときは、P0b の書き込み口だけを使います（要件 §3-2）。`journals`・`lines` に直接書きません。

## 4. 画面の区画（`BOOKS_SECTIONS`）

```tsx
{ key: 'cash', label: '現金出納帳', feature: 'cash', visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '確認待ち', render: (p) => <CashSection {...p} /> },
```

- `key` は URL（`#/books/<key>`）と試験の目印（`books-section-<key>`）になります。
- `visible` は画面で隠すだけです。サーバーでも必ず権限を確かめます。
- `feature` を付けると、切り替えが「使う」のときだけ出ます。新しい機能には必ず付けます。
- `render` が受け取るもの：`me`・`year`・`onYear`・`summary`・`onChanged`・`payments`。

## 5. 機能の切り替え（`BOOKS_FEATURES`）

```ts
{ key: 'cash', label: '現金出納帳・金庫', owner: 'B' },
```

- 既定は「使わない」です。main に入った未完成の機能が、ほかの人の反映で本番に出ても、画面にも API にも出ません。
- 「使う」にできるのは会計の確定の人だけです（会計 → 科目と設定 → 機能の切り替え）。会計を見る人は状態を見られます。切り替えは履歴に残り、版番号で守ります（409）。
- 保存は `books.sqlite3` の `settings` の `features`・`featuresVersion` です。前の版のイメージはこの 2 つを読まないので、戻しても会計は開きます。
- 一覧が空のあいだは、設定の画面に何も出ません。

## 6. 表（`BOOKS_MODULE_SCHEMAS`）

- `books.sqlite3` を開くたびに、`CREATE TABLE IF NOT EXISTS`・`CREATE INDEX IF NOT EXISTS` だけを流します。
- 表の名前の頭は機能ごとに分けます（`cash_`・`stmt_`・`doc_`・`purchase_`・`sub_`）。
- 列を足すときは、無いときだけ `ALTER TABLE … ADD COLUMN` にします（自分の保存のクラスで）。
- `books.sqlite3` の版（`meta` の `schema` = `'1'`）は上げません。上げるのは単式への切り替えのときだけです（要件 §3-3）。
- `journals`・`lines` は変えません。

## 7. 本人以外の確認（`app/src/server/books/not-self.ts`）

自分の申請・自分への支払いを、自分で承認・確認できないようにする共通の関数です（2026-12-03 委員長の決定。立替精算の #110 から移しました）。

- `requireNotSelf(操作する人の id, 持ち主の id, 断る文言)`：本人なら 403。
- `ownedBySelf(操作する人の id, 一覧, 持ち主を返す関数)`：まとめて処理するときに、本人の分を拾って 1 つの文言で断る。
- `isSelf(…)`：判定だけ。

購入申請の承認、現金の 2 人目の確認、本人への支払いの確認などで使います。文言は機能ごとに書きます。

## 8. 試したこと

- `app/tests/contacts/books-p0a-plugins.test.ts`（合成データ）：
  - 本人以外の確認の判定と 403。
  - 新しいファイルの表・列・索引・版が移す前と同じこと。前の版が書いたファイルを開いて、立替精算が前と同じに読めること。
  - 機能の切り替え：既定は「使わない」、会計の確定だけが切り替えられる、古い版は 409、一覧に無い機能は 422（試しの機能で確かめる。本物の一覧は空）。
  - デモの申請、履歴の文言、承認と集計（`sectionCounts`）。
  - バックアップの件数は、ファイルにある表だけを数えること。
- 今ある試験（`books-http.test.ts`・`books-files.test.ts`・e2e `books-ux.spec.ts`）は変えずに通ることを確かめた。
