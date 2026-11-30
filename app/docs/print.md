# 印刷（2026-11-30）

「運営」の中のタブ。委員全員が使える。印刷のための道具を 3 つ置く。

| 道具 | 何をするか | どこで動くか |
|---|---|---|
| 長いPDFを小分けに印刷 | 長い PDF を 10 ページほどのジョブに分け、1 つずつ印刷する。大きなジョブで止まるプリンター向け | このアプリの中（ブラウザ）。PDF はサーバーに送らない |
| 大判ポスターを分けて印刷（GATCHAN） | A0・A1 などのポスターを A4・A3 に分け、のりしろとカット線の付いた PDF を作る | このアプリが `/gatchan/` で配る（ログインした委員だけ）。新しいタブで開く。ファイルはブラウザの中だけで扱う |
| 封筒に宛名を印刷（封筒印刷ツール） | 長3窓付・角2 の封筒に宛名を直接印刷する、封筒の実寸の PDF を作る。一覧（CSV・Excel・スプレッドシートから貼り付け）からまとめて作れる | このアプリが `/envelope/` で配る（ログインした委員だけ）。新しいタブで開く。宛名はブラウザの中だけで扱う |

## 大判ポスターを分けて印刷（GATCHAN、2026-11-30）

- ビルド済みの GATCHAN v0.3.0 を `vendor/gatchan/` に入れ、ビルドで `dist/gatchan/` へ写し（`scripts/copy-gatchan.mjs`）、サーバーが `/gatchan/` で配る（`src/server/gatchan/routes.ts`。置き場所は `SMM_GATCHAN_DIR`、既定は `dist/gatchan`）。由来と照合は `vendor/gatchan.README.md`。
- 配る相手：ログインした委員だけ。掲示板と同じ規則で、臨時スタッフと Discord につながっていないアカウントは外す（2026-11-30 委員長了承）。ログインしていない人には、ファイルがあるかどうかも見せない。ログインしていなければ「ログインしてから印刷タブから開く」案内（401）、ログインしていても委員でなければ「このアカウントでは使えません」（403）。ほかのファイルも同じ状態コード。
- ログインの読み取り：Discord ログイン（運用）とアカウントのログインは、セッションを `/api/` とこの経路でだけ読む（`discord-auth/http.ts`・`account/http.ts` の `GATCHAN_PREFIX`）。trusted-proxy モードではページの要求に利用者が付かないため、配らない。
- 起動時にフォルダの中を読み、見つかったファイルだけを配る（要求のパスをディスクのパスにつながない）。知らないパスは 404。
- CSP：作者が決めたもの（`script-src 'self' 'wasm-unsafe-eval'`、`worker-src`・`img-src`・`connect-src` に `blob:`）に `form-action 'none'` を足し、`/gatchan/` の**全部の応答**に付ける。pdf.js のワーカーは自分のスクリプトの応答の CSP で動くので、アプリ本体の CSP が付くと wasm が止まる。
- キャッシュ：ログインの内側なので `private`。`assets/` の下（名前に中身のハッシュ）は 1 年、ほかは毎回確かめる（ETag）。
- 公開デモ（GitHub Pages）には載せない。印刷タブの「GATCHAN を開く」は、物品貸出の画面と同じく案内を出して止める。
- 確かめたこと：`tests/api/gatchan-http.test.ts`（デモのログインで、未ログイン・臨時スタッフ、型、CSP、キャッシュ、フォルダの外に出られないこと）、`tests/api/gatchan-discord.test.ts`（Discord ログインで、委員 200・臨時スタッフ 403・未ログインと無効なセッション 401）、`tests/unit/gatchan-vendor.test.ts`（全ファイルのバイト照合）、`tests/e2e/gatchan.spec.ts`（印刷タブから開き、A1 のポスターの PDF から A4 で 15 枚＋ガイドの PDF を保存。pdf.js のワーカーを読み込み、CSP 違反・失敗した要求・外への送信が無い）。JPEG2000・JBIG2 の画像を含む PDF（wasm の経路）は試していない。
- 中身を直すときは GATCHAN のソース側でビルドし、一式と `vendor/gatchan.sha256` を置き換える。

## 封筒に宛名を印刷（封筒印刷ツール、2026-11-30）

- 委員会のツール iyakusai-envelope（MIT）の `88d905b` から、動かすのに要るファイルを `vendor/envelope/` に入れ、ビルドで `dist/envelope/` へ写し（`scripts/copy-envelope.mjs`）、サーバーが `/envelope/` で配る（`src/server/envelope/routes.ts`。配り方の共通部分は `src/server/bundled-tool/routes.ts`。置き場所は `SMM_ENVELOPE_DIR`、既定は `dist/envelope`）。由来と照合は `vendor/envelope.README.md`。ツールの使い方（校正ページ・ズレの補正・差し込み）は iyakusai-envelope の README のとおりで、変えていない。
- 配る相手：GATCHAN と同じ。ログインした委員だけで、臨時スタッフと Discord につながっていないアカウントは外す（GATCHAN と同じ線引きにしたのは取り込んだときの選択。委員長の確認待ち）。ログインしていなければ「ログインしてから印刷タブから開く」案内（401）、委員でなければ「このアカウントでは使えません」（403）。ログインの読み取りは `discord-auth/http.ts`・`account/http.ts` の `ENVELOPE_PREFIX`。
- 起動時にフォルダの中を読み、見つかったファイルだけを配る。知らないパスは 404。キャッシュは `private`、毎回確かめる（ETag。ファイル名に中身のハッシュが無いため）。
- CSP（`/envelope/` の全部の応答）：`script-src 'self'`・`style-src 'self' 'unsafe-inline'`（ツールが要素の style 属性を使う）・`img-src 'self' data:`（下敷きのスキャン）・`connect-src 'self'`（フォントを fetch で読む）・`object-src 'none'`・`form-action 'none'`・`frame-ancestors 'none'`。外へは何も送らない。
- できなくなること：ツールの「URLから読む」（ウェブに公開したスプレッドシートを URL で読む）は、`connect-src 'self'` で止まる。押すと、ツールは「公開されていないか、ブラウザが他サイトの読み込みを止めています」と出す（ツールの文言のまま）。スプレッドシートからは、見出しの行ごとコピーして「貼り付けて読む」を使う（ツールの README でもこちらが確実な方法）。許すには `docs.google.com` と転送先の `*.googleusercontent.com` を `connect-src` に足す必要があり、既定では閉じている。
- 残るもの：配置とズレの補正はブラウザの `localStorage`（キー `iyakusai-envelope/v1`。アプリ本体のキーとはぶつからない）。宛名の一覧は残さない（開き直したら読み直す）。github.io のツール（<https://mastermk2.github.io/iyakusai-envelope/>）で保存した配置・補正はオリジンが違うので引き継がれない。移すときは、github.io 側で「配置を保存」（JSON）→ このアプリの側で「配置を読込」。ズレの補正の値は書き写す。
- 公開デモ（GitHub Pages）には載せない。印刷タブの「封筒印刷ツールを開く」は、GATCHAN と同じく案内を出して止める。
- 確かめたこと：`tests/api/envelope-http.test.ts`（デモのログインで、未ログイン・臨時スタッフ、型、CSP、キャッシュ、フォルダの外に出られないこと、ツールが無いサーバー）、`tests/api/envelope-discord.test.ts`（Discord ログインで、委員 200・臨時スタッフ 403・未ログインと無効なセッション 401）、`tests/unit/envelope-vendor.test.ts`（全ファイルのバイト照合・ライセンス・相対パス）、`tests/e2e/envelope.spec.ts`（印刷タブから開き、合成の CSV 3 件から長3窓付の実寸 235 × 120 mm の PDF 3 ページを保存、Excel 2 件の読み込み、角2・縦書き・下敷き、「印刷用に開く」のタブに PDF が届くこと。CSP 違反・失敗した要求・外への送信・宛名の保存が無い）。PDF ビューアーのある Chromium（フル版の新しいヘッドレス）で、同じ CSP の下で「印刷用に開く」のタブに PDF ビューアーが開き、宛名のページが表示されることを撮影で別に確かめた（e2e の既定のヘッドレスは PDF を保存に回すため、e2e はどちらでも通るようにしてある）。
- 人の手で確かめること：実物の封筒とプリンターでの位置（初めての封筒・プリンターでは、ツールの「校正ページ」を 1 枚刷る）。Firefox・Safari・スマホのブラウザは対象にしていない。
- 中身を直すときは iyakusai-envelope 側で直し、`vendor/envelope/` と `vendor/envelope.sha256` を置き換える（`vendor/envelope.README.md`）。

## 長いPDFを小分けに印刷

Windows のアプリ「こま切れ印刷（Komagire）」v0.1.1 の分け方を、そのままブラウザに移した（`src/client/components/print/plan.ts`。試験はアプリ側の試験と README の数字をそのまま使う：`tests/unit/print-plan.test.ts`）。

- 分け方：部数、1 ジョブのページ数、片面／両面（長辺とじ・短辺とじ）、順番（1 部ずつ／区間ごと）、範囲。両面では 1 ジョブのページ数を偶数に下げ（9 → 8）、各部の最後が奇数ページなら空白の裏面を 1 枚足す。どの部も新しい用紙の表から始まる。
- 印刷：ジョブの PDF を端末の中で作り（pdf-lib。開いたときだけ読み込む）、画面の外の枠でブラウザの PDF ビューアーに開いて、印刷画面を出す。部数・両面・用紙に合わせる、は印刷画面で人が選ぶ。画面にその指定を出す。
- 進み具合：同じ PDF（名前・大きさ・ページ数）と同じ設定なら、端末の `localStorage`（`iy-print-progress`・`iy-print-settings`。直近 5 件）に覚えた次のジョブから続ける。PDF の中身は保存しない。設定を変えるとジョブの番号が変わるので、最初からになる。
- 保存：ジョブごとの PDF を保存できる（仮想プリンターや USB で印刷するとき）。同じ区間は部が違っても同じファイル。

### Windows のアプリとの違い

ブラウザからはプリンターへ直接送れない。次のことはできないので、画面にも作っていない。

- プリンターへ順に自動で送ること、印刷のキューが空くのを待つこと、一時停止・中止。ジョブごとに印刷画面が出て、人が「印刷」を押す。アプリには押したかどうかが分からないので、「印刷画面を出した」とだけ記録する。
- プリンター・用紙・向き・色の指定、両面に対応しているかの確認。印刷画面で選ぶ。
- ページを画像にして送ること。ページはそのまま（文字や線はくっきり）写し、用紙への合わせ方は印刷画面に任せる。

自動で順に流したいときは、Windows 版（<https://freedomflight.jp/komagire/>）を使う。画面にもリンクがある。

### 動くブラウザ

PC の Chrome と Edge（PDF ビューアーが入っているもの）。確かめたこと：

- Chrome・Edge で、枠に PDF ビューアーが読み込まれ、枠の `print()` を呼べる（CSP の実測）。
- e2e（`tests/e2e/print.spec.ts`、Chromium の PDF ビューアー）：ジョブの PDF が枠に読み込まれて `print()` が呼ばれ、次のジョブへ進む。押したボタンにフォーカスが残り、Enter で次のジョブを続けて印刷できる。ヘッドレスのブラウザには印刷画面が無く、PDF ビューアーの `print()` で少し後にページが落ちるため、e2e では枠の中の `print()` を数えるだけの代わりに差し替えている。
- PDF ビューアーが無いブラウザ（ブラウザが PDF を表示せずに保存する設定のときも同じ）では枠が読み込まれず、15 秒で「印刷画面が出ませんでした」と出して「保存」を案内する（`tests/e2e/print-no-viewer.spec.ts`）。

人の手で確かめること：印刷画面に PDF の全ページが出るか（送り先「PDF に保存」なら紙は要らない）、実機のプリンターでの紙の出方。スマホのブラウザ・Firefox・Safari は対象にしていない。

### CSP

枠に、ページ自身がメモリ上で作った PDF（`blob:`）を開くため、アプリ全体の CSP を `frame-src 'self' blob:` にした（`src/server/http/app.ts` の `APP_CSP`）。`blob:` の URL は同じページのスクリプトしか作れない。`frame-ancestors 'none'`（ほかのサイトがこのアプリを枠に入れること）と `object-src 'none'` は変えていない。
