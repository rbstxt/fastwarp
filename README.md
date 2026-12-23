<img src="assets/icon.svg" width="64" height="64" alt="">

# FastWarp

[TurboWarp](https://turbowarp.org/) に見た目が似た Scratch エディターです。作品の実行と描画には、専用のエンジン BloodWarp（[engine/](engine)）を使っています。

<https://fastwarp.1zworks.com/>

- UI（[crates/](crates)、旧 RustWarp）は、メニューバー、ブロックエディター、コスチューム・音エディター、スプライト一覧、ダイアログ、アドオンを Rust で描画しています。
- 緑の旗を押すと、BloodWarp が作品を WebAssembly にコンパイルし、ステージ上で実行・描画します。
- 編集中の作品の保持と保存、および BloodWarp で動かせない作品の実行は `scratch-vm` が担います。

## 速さ

TurboWarp を 1 としたときの、BloodWarp の速さです。TurboWarp で 1 フレームに 16.7 ミリ秒を超えてかかった重い作品 15 本のうち、9 本が 2 倍以上でした（中央値 2.3 倍）。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/speed/heavy-dark.svg">
  <img src="docs/speed/heavy-light.svg" alt="重い作品 15 本の倍率。15 本のうち 9 本が 2 倍以上、最高は 3.9 倍、最低は 0.84 倍" width="860">
</picture>

軽い作品 93 本も含めた 108 本の分布です。TurboWarp より遅い作品も 10 本あります。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/speed/all-dark.svg">
  <img src="docs/speed/all-light.svg" alt="速さの倍率ごとの作品数" width="860">
</picture>

- **10 倍以上は待ち時間だけの作品です。** 118 本のうち 9 本は 72～492 倍と出ましたが、TurboWarp が音や時刻を待つ間も回し続ける空のループを、BloodWarp が途中でやめるためです。CPU の使用は減りますが、作品の進みは速くならないので、図には入れていません。残る 1 本は測れませんでした。
- **測り方**: GPU で描画する同じ Mac の同じブラウザーで、2 つのエンジンを 1 つずつ、順番を入れ替えながら 3 回動かし、両方が到達したフレームだけを比べました。測ったのは 1 フレームの処理に JavaScript と WebAssembly が使った時間で、GPU が描き終わるまでの時間と読み込み時間は含みません。
- **限界**: 作品は重いものや有名なものを選んだので、Scratch 全体の平均ではありません。操作なしで最初の最大 10 秒だけを測っています。

負けた作品を含む全作品の結果、相手のバージョン、再現の手順は[速さの計測](docs/speed/README.md)にあります。

## 使い方

ブラウザで開くとそのまま使えます。URL の構成は TurboWarp に合わせてあります。

| URL | 開く画面 |
| --- | --- |
| `/` | トップページ（プレイヤー表示） |
| `/editor` | エディター |
| `/<作品ID>` | 指定した Scratch 作品のプレイヤー |
| `/<作品ID>/editor` | 指定した Scratch 作品をエディターで開く |

URL に `?engine=vm` を付けると、BloodWarp を使わずに `scratch-vm` で実行します。どちらのエンジンが動いているかと `scratch-vm` に切り替わった理由は、ブラウザの開発者コンソールで `vm.blood.status` を実行すると確認できます。BloodWarp 実行中は `'bloodwarp'`、待機中は `'idle'`、切り替え時はその理由の文字列が返ります。

## 2 つのエンジンの連携

```
ブラウザページ (web/)
├─ <canvas> scratch-render のステージ: 編集中
├─ <canvas> BloodWarp のステージ: 実行中 (web/blood)
├─ <canvas> egui アプリ: ステージ部分だけ透過
└─ scratch-vm (JS)  <->  window.rustwarpHost  <->  rw-bridge (Rust)
```

`web/blood/index.js` が `vm`、`vm.runtime`、`vm.renderer` に外側からフックして連携しています。

1. 作品の読み込み直後に BloodWarp が作品をコンパイルします。読み込み後に編集した場合は、次に緑の旗を押したときにコンパイルします。
2. 実行中は、入力、実行設定、モニター、質問欄、クラウド変数、スプライト一覧の値を BloodWarp 側とやり取りします。
3. 作品を編集したあと、動いているスクリプトがすべて止まると、座標、見た目、変数、リスト、ペンレイヤーを `scratch-vm` へ書き戻し、次の緑の旗まで `scratch-render` のステージを表示します。

次のいずれかに当てはまる場合は、自動で `scratch-vm` が作品を実行します。

- カスタム拡張など、BloodWarp 未対応のブロックを使っている
- カスタムフォント、またはデバッガーアドオンのブロックを使っている
- 詳細設定の「コンパイラを無効にする」が有効になっている、または URL に `?nocompile` が付いている
- URL に `?engine=vm` が付いている
- ステージ録画の開始中に緑の旗を押した、アセットが欠けている、WebGL コンテキストが失われたなど、BloodWarp 側で続行できない

既知の制限:

- 実行中にブロックを編集しても、変更が反映されるのは次に緑の旗を押したときです。
- 実行中に独立したブロックの塊をクリックすると動いている作品側の変数や見た目には作用しますが、その実行による吹き出しとペンの描画は表示されません。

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
| [crates/](crates) | 画面（Rust、egui）。旧 RustWarp | `rust.yml` |
| [engine/](engine) | 作品の実行と描画（Blood、JavaScript）。旧 BloodWarp | `engine.yml` |
| [web/](web) | 両者をつなぐページ。連携部分は `web/blood` | `build.yml` |
| [docs/](docs)、[tools/](tools) | 設計の文書と、検証・計測の道具 | |

BloodWarp 連携の動作確認テストを実行するには、あらかじめ `tools/pixeldiff` で Playwright と Chromium を入れておき、リポジトリルートから次を実行します。

```sh
bash .github/scripts/run-web-smoke.sh 5174 editor.html /tmp/http-blood.log web/tests/blood.mjs
```

`web/dist` を別途配信している場合は、`web/` から `node tests/blood.mjs` で単体実行できます。接続先は環境変数 `RUSTWARP_URL` で変更でき、既定は `http://127.0.0.1:5174/` です。

## 公開

CI（`.github/workflows/build.yml`）が `web/dist` をビルドし、アーティファクト `web-dist` として保存します。リポジトリルートから取得して Cloudflare Workers（`wrangler.jsonc`）にデプロイします。

```sh
gh run download --name web-dist --dir web/dist
npx wrangler deploy
```

## ライセンス

FastWarp のライセンスは GPL-3.0-only です（[LICENSE](LICENSE)）。`engine` にある BloodWarp は MPL-2.0 で、同梱フォントのライセンスと合わせて [engine/LICENSES](engine/LICENSES) に収録しています。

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
