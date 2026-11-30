# 封筒印刷ツール（iyakusai-envelope の配信用の一式）

長3窓付・角2 の封筒に宛名を直接印刷するための、封筒の実寸の PDF を作るブラウザのアプリ。委員会のツール（リポジトリ `MasterMk2/iyakusai-envelope`、MIT）。印刷タブから開き、このアプリが `/envelope/` でログインした委員だけに配る（`src/server/envelope/routes.ts`、`docs/print.md`）。

## 何が入っているか

- `envelope/`：iyakusai-envelope のコミット `88d905b`（2026-09-16、「速達の赤線を規定どおりの長さ・太さに直した」）のうち、動かすのに要る 25 ファイル（約 6.8 MB）と、この取り込みで足した `THIRD_PARTY_NOTICES.txt` 1 つ。
  - 画面（`index.html`・`css/`・`js/`）、封筒の実測値（`data/envelopes/`）、最初の配置（`data/templates/`）、フォント Zen Kaku Gothic New の 2 書体（`fonts/*.ttf`）、同梱の部品（`vendor/`：pdf-lib 1.17.1、@pdf-lib/fontkit 1.1.1、SheetJS 0.20.3）、`LICENSE`・`fonts/OFL.txt`。
  - 入れていないもの：`*.ttf.b64.js`（`index.html` をディスクから直接開くときだけ使う。各 3 MB）、`tests/`・`tools/`・`docs/`・`README.md`・`.claude/`、`data/sample/`（架空の宛名。公開デモの合成データの検査に当たらないよう、試験は自前の合成データを使う）。
- `envelope.sha256`：上の 26 ファイルの SHA-256。`tests/unit/envelope-vendor.test.ts` がバイト単位で照合する。

## 由来

- 2026-11-30 に、iyakusai-envelope の `88d905b`（その日の main）から `git archive` で、改行を変えずに（LF のまま）取り出した。25 ファイルとも、公開中の <https://mastermk2.github.io/iyakusai-envelope/> で配られている中身と SHA-256 が一致することを確かめた。
- `vendor/` の 3 つは、npm・SheetJS の配布物と SHA-256 が一致する（pdf-lib 1.17.1 の `dist/pdf-lib.min.js`、@pdf-lib/fontkit 1.1.1 の `dist/fontkit.umd.min.js`、SheetJS 0.20.3 の `dist/xlsx.full.min.js`）。
- 正本は iyakusai-envelope のまま（取り込んだときの選択。委員長の確認待ち）。中身を直すときは iyakusai-envelope 側で直し、そのコミットから同じ 25 ファイルを取り出して、このフォルダと `envelope.sha256` を置き換える。ファイルを手で直さない。Windows で取り出すときは `git -c core.autocrlf=false archive` にする（既定のままだと改行が CRLF になり、照合が合わない）。
- 改行を変えないよう、`.gitattributes` で `vendor/envelope/** -text` にしてある。
- `app/.gitignore` の `data/`（運用データの置き場）が `envelope/data/`（封筒の実測値と最初の配置）にも当たるので、`!vendor/envelope/data/` で打ち消してある。置き換えたあとは `git ls-files vendor/envelope | wc -l` が `envelope.sha256` の行数と同じかを確かめる。

## ライセンス

- ツール本体：MIT（`envelope/LICENSE`）。フォント：SIL Open Font License 1.1（`envelope/fonts/OFL.txt`）。
- 同梱の部品とその中に含まれる部品：`envelope/THIRD_PARTY_NOTICES.txt`（pdf-lib と、それが含む @pdf-lib/standard-fonts・@pdf-lib/upng・pako・tslib、@pdf-lib/fontkit、SheetJS）。元のリポジトリには部品の表示が無かったので、この取り込みで足した。

## 残る制約

- 「URLから読む」（ウェブに公開したスプレッドシートの読み込み）は、`/envelope/` の CSP（`connect-src 'self'`）で止まる。押すと、ツールは「公開されていないか、ブラウザが他サイトの読み込みを止めています」と出す（理由の書き方はツールのまま）。スプレッドシートからは「貼り付けて読む」を使う。
- 配置とズレの補正はブラウザの `localStorage`（キー `iyakusai-envelope/v1`）に残る。github.io のツールで保存したものは、オリジンが違うので引き継がれない（`docs/print.md`）。
