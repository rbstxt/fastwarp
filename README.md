<img src="assets/icon.svg" width="64" height="64" alt="">

# FastWarp

速さを求めるScratcherのためのエディターです。

<https://fastwarp.org/>

> [!WARNING]
> FastWarp はまだプレリリースです。作品が正しく動かない、編集した内容が消える、ブラウザーが固まるなど、危険な動作をする可能性があります。大事な作品は、必ず元のファイルを別に残してから開いてください。

- UI（[crates/](crates)）は、メニューバー、ブロックエディター、コスチューム・音エディター、スプライト一覧、ダイアログ、アドオンを Rust で描画しています。
- 緑の旗を押すと、エンジンが作品を WebAssembly にコンパイルし、ステージ上で実行・描画します。
- 編集中の作品の保持と保存、およびエンジンで動かせない作品の実行は `scratch-vm` が担います。

## 速さ

### 実作品での比較（対 TurboWarp）

TurboWarp のベンチマーク（pianola）にある、人が実際に操作した録画付きの実作品 145 本を、同じ入力・同じ乱数・同じ仮想時計で再生しました。最後まで状態が一致した 128 本のスクリプト処理速度は、TurboWarp に対して幾何平均 8.2 倍（中央値 7.3 倍、最小 1.26 倍、最大 92.1 倍）でした。128 本のうち 123 本が 2 倍以上で、TurboWarp より遅い作品はありませんでした。

<img src="docs/speed/replay.svg" alt="実作品 128 本のスクリプト処理速度の分布。TurboWarp に対して幾何平均 8.2 倍、中央値 7.3 倍、1 倍未満は 0 本" width="860">

### ほかのランタイムとの比較（ScratchBench）

同じ機械（GitHub Actions の AMD EPYC 3 台）で、ScratchBench の Applications 5 種目を 6 つのランタイムで交互に 3 回ずつ測りました。計算結果は全ランタイムで一致しています。Chrome 上の TurboWarp を 1 倍とした幾何平均は、FastWarp Native が 3.7 倍、FastWarp が 2.9 倍でした。

<img src="docs/speed/compare.svg" alt="ScratchBench Applications 5 種目の比較。FastWarp Native 3.7 倍、FastWarp 2.9 倍、xyo-cpp 2.1 倍、sb3c 2.0 倍、oscratchl 1.8 倍、TurboWarp 1 倍" width="860">

- **グラフに描画時間は含みません。** 上の 2 つのグラフはどちらもスクリプトの計算時間だけを比べています。描画まで含めた 1 フレームの時間は、GPU（Tesla T4）で比べた 127 本で幾何平均 3.5 倍、描画だけなら 1.19 倍で、描画だけでは 43 本が TurboWarp より遅くなりました。
- **実作品で除外した 17 本があります。** 145 本のうち、11 本は途中で状態が一致せず、5 本は実行が打ち切りになり、1 本は比較対象がなかったため集計から外しています。
- **全分野で 1 位ではありません。** ScratchBench の文字列（39.8 倍）とリスト（5.6 倍）では xyo-cpp が上回ります。ループ・変数・数学の小種目は最適化で極端な倍率が出るため、図には使っていません。
- **TurboWarp の実行環境で差は変わります。** ScratchBench の基準は Chrome 上の TurboWarp です。Node.js 上で動かすと TurboWarp は 1.4 倍速くなり、FastWarp Native との差は約 2.6 倍になります。

除外した作品を含む全 145 本の結果、ScratchBench の分野別データ、比較対象のバージョン、再現手順は[速さの計測](docs/speed/README.md)にあります。

## 使い方

ブラウザーで開くとそのまま使えます。URL の構成は TurboWarp に合わせてあります。

| URL | 開く画面 |
| --- | --- |
| `/` | トップページ（プレイヤー表示） |
| `/editor` | エディター |
| `/<作品ID>` | 指定した Scratch 作品のプレイヤー |
| `/<作品ID>/editor` | 指定した Scratch 作品をエディターで開く |
| `/<作品ID>/embed` | 埋め込み用プレイヤー（詳しくは[埋め込み](docs/embedding.md)） |
| `/packager` | 作品を HTML などに変換する Packager |

URL に `?engine=vm` を付けると、FastWarp のエンジンを使わずに `scratch-vm` で実行します。どちらのエンジンが動いているかと `scratch-vm` に切り替わった理由は、ブラウザーの開発者コンソールで `vm.blood.status` を実行すると確認できます。待機中は `'idle'`、`scratch-vm` に切り替わったときは理由の文字列が返ります。

## 2 つのエンジンの連携

```
ブラウザーページ (web/)
├─ <canvas> scratch-render のステージ: 編集中
├─ <canvas> FastWarp のエンジンのステージ: 実行中 (web/blood)
├─ <canvas> egui アプリ: ステージ部分だけ透過
└─ scratch-vm (JS)  <->  JS の橋渡し (web/host.js)  <->  rw-bridge (Rust)
```

`web/blood/index.js` が `vm`、`vm.runtime`、`vm.renderer` に外側からフックして連携しています。

1. 作品の読み込み直後にエンジンが作品をコンパイルします。読み込み後に編集した場合は、次に緑の旗を押したときにコンパイルします。
2. 実行中は、入力、実行設定、モニター、質問欄、クラウド変数、スプライト一覧の値をエンジン側とやり取りします。
3. 作品を編集したあと、動いているスクリプトがすべて止まると、座標、見た目、変数、リスト、ペンレイヤーを `scratch-vm` へ書き戻し、次の緑の旗まで `scratch-render` のステージを表示します。

次のいずれかに当てはまる場合は、自動で `scratch-vm` が作品を実行します。

- カスタム拡張や「翻訳」など、エンジンが未対応のブロックを使っている
- デバッガーアドオンのブロックを使っている
- 詳細設定の「コンパイラを無効にする」が有効になっている、または URL に `?nocompile` が付いている
- URL に `?engine=vm` が付いている
- ステージの録画中に緑の旗を押した
- 画像や音のファイルが欠けているなど、エンジンが作品を読み込めない
- WebGL コンテキストが失われ、5 秒たっても戻らない（実行中の作品はその間も動き続け、コンテキストが戻れば描画も再開する。5 秒はページが表示されている間の時間で数える。戻らない場合はその時点で実行を止め、次に緑の旗を押したときから `scratch-vm` で実行する。コンテキストが戻れば、その次の緑の旗からまたエンジンで実行する）

既知の制限:

- 実行中にブロックを編集しても、すでに動いているスクリプトには反映されません。緑の旗を押し直すと反映されます。
- 実行中に独立したブロックの塊をクリックすると、動いている作品の変数や見た目に作用しますが、その実行による吹き出しとペンの描画は表示されません。リストの項目が作品全体で 2 万個を超えるときは、リストの変更も反映されません。

## ビルドと開発

```sh
cd web
npm ci
npm run build
```

ビルドには次が必要です。

- UI: Rust 1.100 の `wasm32-unknown-unknown` ターゲットと `wasm-bindgen` 0.2.130。リリースビルドの最適化には `wasm-opt` を使います（Cloudflare Workers の静的アセット上限である 25 MiB 以内に収めるため、CI では Binaryen 133 を使用しています）。
- エンジン: Blood 0.0.19、clang、lld。先に `sh engine/build.sh` を実行します。

成果物は `web/dist` に出力されます。重いビルドと検査は GitHub Actions に任せられます。

| 場所 | 中身 | 検査 |
| --- | --- | --- |
| [crates/](crates) | 画面（Rust、egui） | `rust.yml` |
| [engine/](engine) | 作品の実行と描画（Blood、JavaScript） | `engine.yml` |
| [web/](web) | 両者をつなぐページ。連携部分は `web/blood` | `build.yml` |
| [docs/](docs)、[tools/](tools) | 設計の文書と、検証・計測の道具 | |

エンジン連携の動作確認テストを実行するには、あらかじめ `tools/pixeldiff` で Playwright と Chromium を入れておき、リポジトリルートから次を実行します。

```sh
bash .github/scripts/run-web-smoke.sh 5174 editor.html /tmp/http-blood.log web/tests/blood.mjs
```

`web/dist` を別途配信している場合は、`web/` から `node tests/blood.mjs` で単体実行できます。接続先の既定は `http://127.0.0.1:5174/` です。

## 公開

CI（`.github/workflows/build.yml`）が `web/dist` をビルドし、アーティファクト `web-dist` として保存します。リポジトリルートから取得して Cloudflare Workers（`wrangler.jsonc`）にデプロイします。

```sh
gh run download --name web-dist --dir web/dist
npx wrangler deploy
```

## ライセンス

FastWarp のライセンスは GPL-3.0-only です（[LICENSE](LICENSE)）。`engine` にあるエンジンは MPL-2.0 で、同梱フォントのライセンスと合わせて [engine/LICENSES](engine/LICENSES) に収録しています。

FastWarp は TurboWarp、Scratch Foundation、Scratch Addons の GPL-3.0 コードおよびアセットを流用・移植しており、流用元の著作権表示を保持しています。

- [TurboWarp scratch-gui](https://github.com/TurboWarp/scratch-gui)（Scratch Foundation の scratch-gui の TurboWarp フォーク）、GPL-3.0
- [scratch-blocks](https://github.com/scratchfoundation/scratch-blocks)、Scratch Foundation、GPL-3.0（Apache-2.0 の Blockly 由来ファイルを含む）
- [scratch-paint](https://github.com/scratchfoundation/scratch-paint)、Scratch Foundation、GPL-3.0
- [Scratch Addons](https://github.com/ScratchAddons/ScratchAddons)、GPL-3.0

TurboWarp のランタイムパッケージ（`scratch-vm`、`scratch-render`、`scratch-audio`、`scratch-storage`、`scratch-svg-renderer`）は、それぞれのライセンスのもとで依存パッケージとして使用しています。

## 免責事項

FastWarp は非公式かつ独立したプロジェクトであり、TurboWarp、Scratch、Scratch Foundation、MIT Scratch Team のいずれとも提携しておらず、推奨やサポートも受けていません。「Scratch」はマサチューセッツ工科大学（MIT）の商標です。FastWarp は Scratch 作品との互換性を説明する目的でのみこの名称を使用しています。

FastWarp に関する不具合や問題は、TurboWarp や Scratch Team ではなく、[このリポジトリの Issue](https://github.com/rbstxt/fastwarp/issues) に報告してください。

## 貢献する

Issue と Pull Request の決まりは [CONTRIBUTING.md](CONTRIBUTING.md) にあります。
