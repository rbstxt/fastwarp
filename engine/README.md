# FastWarpのエンジン

FastWarpで作品を実行し、描画する部分です。作品をその場でWebAssemblyに変換し、WebGL2で描きます。変換器と実行時の部品は[Blood](https://github.com/anomalyco/blood)で書いています。

| 場所 | 中身 |
| --- | --- |
| `compiler/` | `project.json`をWebAssemblyに変換する（Blood） |
| `rt/` | 値、文字列、リスト、ペン命令など実行時の部品（Blood） |
| `web/host/` | 読み込み、スケジューラー、入力、音 |
| `web/render/` | WebGL2の描画 |
| `tests/`、`tools/conform/` | TurboWarpとの比較と速度の計測 |

エディターとのつなぎは[`web/blood`](../web/blood)、内部の約束は[docs/architecture.md](docs/architecture.md)にあります。

## 手元で動かす

Blood 0.0.19、clang、lld、Node.js 24以降が必要です。このフォルダーで実行します。

```sh
sh build.sh              # compiler/ と rt/ を dist/*.wasm にする
node tools/serve.mjs     # 検査用のプレイヤー http://127.0.0.1:8620/
```

## 検査

`engine/`を変えると、GitHub Actions（`engine.yml`）が次を実行します。

- 実行時の部品の検査（`tests/rt`、`tests/host`）
- ランダムに作った作品をTurboWarpと両方で動かし、結果を比べる（`compiler/test/fuzz.mjs`）
- 小さな作品をブラウザで動かし、TurboWarpの結果と比べる（`tools/conform/micro.mjs`）
- カスタムフォントを使う合成作品の描画をTurboWarpと画素比較する（`tools/conform/fonts.mjs`）
- プレイヤーの画面操作（`tools/conform/player.mjs`）
- ビデオモーションセンサーの計算と、偽カメラを使ったプレビュー・権限・停止の確認（`tests/host/video-motion.mjs`、`tools/conform/video.mjs`）

実際の作品での比較は「Projects」、速度の計測は「Speed」を手で起動します。作品はその都度Scratchから取り、保存や公開はしません。

## ライセンス

TurboWarpとScratchから移植したファイルはMPL-2.0です。該当するファイルの先頭に書いてあります。`web/render/matrix/`はMIT、`rt/numbers.c`の2つの計算の手順はBSL-1.0、フォントはSIL OFLなどです。全文は[LICENSES](LICENSES)と`web/render/matrix/LICENSE`にあります。
