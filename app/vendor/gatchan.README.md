# GATCHAN（ビルド済み一式）

大判ポスターを A4・A3 などに分け、のりしろとカット線の付いた印刷用 PDF を作るブラウザのアプリ。印刷タブから開き、このアプリが `/gatchan/` でログインした委員だけに配る（`src/server/gatchan/routes.ts`、`docs/print.md`）。

## 何が入っているか

- `gatchan/`：GATCHAN v0.3.0 のビルド済みファイル 203 個（約 5.9 MB）。React・pdf-lib・pdf.js（ワーカー、文字コード表、標準フォント、wasm）を含む。
- `gatchan.sha256`：全ファイルの SHA-256。`tests/unit/gatchan-vendor.test.ts` がバイト単位で照合する。
- ライセンス：依存の表示は `gatchan/THIRD_PARTY_NOTICES.txt`、pdf.js の資源のライセンスは `gatchan/pdfjs/**/LICENSE*`。GATCHAN 本体のコードにこのリポジトリの MIT ライセンスを及ぼすかどうかは**未定**（2026-11-30 時点で委員長に確認中）。決まるまで、本体のコードを MIT で配っているとは扱わない。

## 由来

- 2026-11-30 に、公開中の <https://freedomflight.jp/gatchan/> と同じ版を取り込んだ。203 ファイルすべてで、そこで配られている中身と SHA-256 が一致することを確かめた。
- このリポジトリに入れることは、2026-11-30 に委員長の了解を得た。
- ソースは別に管理していて、このリポジトリには無い。中身を直すときは、ソース側でビルドし直した一式でこのフォルダと `gatchan.sha256` を丸ごと置き換える。ファイルを手で直さない。
- 改行を変えないよう、`.gitattributes` で `vendor/gatchan/** -text` にしてある。

## 残る制約

- 中の pdf.js（5.7.284）などは、ソース側でビルドし直さないと更新できない。
- 作者の決めた CSP（`'wasm-unsafe-eval'`、`blob:` のワーカーと画像）を `/gatchan/` の全応答に付ける。アプリ本体の CSP とは別。
