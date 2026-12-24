# 計測方法・CI・既存の計測結果

最適化を確かめるための計測スクリプト、CI ワークフロー、既存資料の結果をまとめます。**数値はすべて過去の計測条件付きの記録であり、現在の性能保証ではありません。**

## 1. ページ内の計測フック

- `?perf=1` を付けると `web/perf-marks.js` の `perfMark` / `perfSpan` / `perfDuration` が有効になり、`performance.mark('rustwarp:<name>')` と `performance.measure` を記録します。`?perf=1` が無いページでは何もしません。
- `web/main.js` は `?perf=1` のとき起動マークと `console.table` の要約を出します。`?perf=1&split=1` はコンパイルとインスタンス化を分けて計測します。
- `web/blood/index.js` は `blood-tojson`、`blood-assets-map`、`blood-bwc-compile`、`blood-wasm-instantiate`、`blood-renderer-costumes`、`blood-load-data`、`blood-open-all` などのスパンを記録します。エンジンのコンパイラ自身の段階時間も `perfDuration` で載せます。
- `?pixeltest=1` は撮影ツール向けにスプラッシュや先読みを変えるフラグです。計測値を取るときは使いません。
- `tools/perf/startup-server.mjs` が `web/dist` を本番ヘッダ・圧縮付きでループバックに配信します。

## 2. Web 計測スクリプト（`tools/perf/`）

- **`startup.mjs`**: 1 ビルドの起動計測。8 回反復、2 秒 settle、1280×720、DPR 1、`en-US`、Chromium ヘッドレス＋SwiftShader WebGPU/Vulkan フラグ。コールド→ウォームの組ごとに新しいオンディスクプロファイルを使い、FCP・操作可能・`?perf=1` のフェーズ・転送量を集計します。
- **`startup-ab.mjs`**: 2 ビルド（base / head）を同じ回線・CPU 速度で交互（A B B A ...）に比較。既定 5 組、`home` / `player` シナリオ。追加レイテンシー 100 ms、下り 1.6 MB/s、上り 0.75 MB/s、CPU 4 倍が既定。first paint、最初のアプリフレーム、操作可能、BloodWarp セッションのアタッチ、プレイヤーの最初の動くフレーム、ウォーターフォールを中央値で報告します。起動コマンドはプレイヤーを操作可能になった時点で緑の旗を押します。
- **`project-load.mjs`**: プロジェクト読み込みの A/B 比較。`project-load-fixture.mjs` が実行時に合成プロジェクト（291 コスチューム、主に SVG、32 WAV、20,000 ブロックレコード）をメモリ内で作り、実作品 Appel v1.4（#60917032）と Paper Minecraft v11.7（#10128407）を Scratch から直接取得します。`/<id>`、`/<id>/editor`、`.sb3` ファイルを交互に開き、最初のステージ絵、操作可能、緑の旗からの開始、`?perf=1` の合計、JS ヒープ・Wasm メモリのピーク、必要なら V8 CPU プロファイルを出します。作品のバイト列はコミットもアップロードもされません。
- **`addons-page-speed.mjs`**: `/addons` ページの A/B 比較。空キャッシュと有効キャッシュの両方を、交互・同一スロットルで測ります。
- **`addons.mjs`**: アドオン設定ページでのベンチマーク。5 回、検索・トグル・スクロール、アイドル時の GPU submission / WebGL draw call 数を測ります。
- **`scroll.mjs`**: ライブラリ／コスチューム・サウンド一覧のスクロール計測。80 アセットの合成フィクスチャ、1280×720、60 fps 予算、ホイール 18 回（`wheelDelta=48`）。フレーム時間、ロングタスク、`?perf=1` スパンを記録します。ビューは extension / costume / sound / backdrop ライブラリと一覧。
- **`ui.mjs`**: エディター UI の A/B 比較。200 スプライト（1 体は 3003 ブロック、200 コスチューム、1001 グローバル変数、2 つの 500 要素リスト）の合成プロジェクト。`SCENE_ORDER` の各シーン（起動、読み込み、選択、ペイント、ブロックドラッグ、スクロールなど）で、requestAnimationFrame コールバック内の JS+Wasm 時間、Wasm リニアメモリ最大値、操作が起きたことの検証を記録します。CI ランナーはソフトウェア GPU なので、GPU 時間や fps は性能の主張として使いません（スクリプトのコメント）。アイドル時の描画回数も測ります。
- **`bench.mjs`**: ローカルの `.sb3` を読み込み、フレーム時間を測る手元用ベンチ。
- **`bench_load.mjs`**: 1 ビルド（または本番 URL）と参照 TurboWarp の FP / FCP / TTI / プロジェクト読み込みを冷温で比べる手元用ツール。`--runs`、`--json` など。
- **`paint-probe.mjs` / `paint-memory.rs`**: UI Speed の CI で、両リビジョンのペイント経路に計測マークを差し込み、専用テストプロセスで全体アロケータを数えて保持ヒープを測る補助（CI 専用。通常のデプロイ wasm には入りません）。

## 3. ネイティブとエンジンの計測（`tools/native-bench/`, `tools/native-parity/`, `engine/tools/`）

`tools/native-bench/`:

- `measure.mjs`: ScratchBench の `src/measure.ts` と同じ方法で 1 プロセスを測ります。`startup_ms` は spawn から最初の `[PROJECT]` 行まで、ピークメモリは Linux の `VmHWM`（Bun の `ru_maxrss` は exec をまたいで親のピークを含むため使わない）。`BENCH_MEMORY_LIMIT_MB` 既定 6144。
- `scratchbench.mjs`: ScratchBench の performance スイートを、TurboWarp、V8 版エンジン、FastWarp Native の各ランナーで交互に実行し、ScratchBench 自身の重み（`scoring.mjs`）で集計します。`--baseline` で回帰、`--min-lead` で他ランナーに対する最低倍率を強制。
- `projects.mjs`: ScratchBench の projects スイート（実作品の録画再生）。作品はリポジトリ外の一時ディレクトリにダウンロードし、終了時に削除します。
- `own-projects.mjs`: `engine/tests/projects/` の自前テスト作品を Native で実行し、TurboWarp から採取した `expected.json` と比較します。
- `parity.mjs`: Scratch Parity Test（2,740 チェック相当）を Native で実行。`--min` で合格数の下限を判定。
- `fuzz.mjs` / `fuzz-threads.mjs` / `fuzz-odd.mjs` / `fuzz-engines.mjs`: ランダム作品を Scratch のインタープリター・TurboWarp コンパイラ・Native（およびブラウザーのエンジン）で比較し、食い違いを縮小（`--shrink`）します。差の原因を native / engine / turbowarp に切り分けます。
- `thread-cases.mjs`: スクリプト順序のケース。
- `jsmath-check.mjs`: `Math.*` の再実装を V8 と最下位ビットまで比較。
- `corpus.mjs`: 実作品を固定フレーム・入力・乱数・時刻で比較し、スクリプト時間と最終状態を比べます（`--memory`、`--perf` など。作品の値は Actions に出しません）。
- `large.mjs`: 大きな手続き内の変数・レジスタ割り当てを試す合成プロジェクト生成器。
- `startup.mjs`: `fastwarp-run startup <project>` のプロセス起動からスクリプト開始までとピークメモリを、複数バイナリ交互で反復計測します（既定 20 回、中央値と 25–75%）。
- `suite.sh`: ScratchBench performance または Scratch Parity のプロジェクトを、`.sb3` と展開済み `project.json` + `assets/` としてリポジトリ外の出力先に用意します。
- `tools/native-parity/run_parity.mjs` と `ceilings.json`: 固定フィクスチャ（ビットマップ・ベクターコスチューム、3 回転スタイル、スケール・回転・重なり・7 効果・ghost・ペン・say/think 吹き出し・CJK テキスト、480×360 と 960×720）を TurboWarp の `scratch-render` と Native の `GpuStageRenderer` / CPU `StageRenderer::render_to_rgba8` で比べ、`>16/255` の割合にフィクスチャごとの上限（計測値 + 0.25 ポイント）を適用します。上限は `--write-ceilings` を明示しない限り緩めません。現在どのワークフローも自動実行していません（`docs/native.md`）。

`engine/tools/` 側:

- `engine/tools/conform/real.mjs` が `docs/speed/README.md` のエンジン速度計測を行います。`--gpu` 必須、150 フレーム（最長 10 秒）、最初の 30 フレームを除外、作品ごとに 3 回以上、実行順を入れ替え、中央値の比を取ります。待ち時間だけの作品は 1 ms あたりの反復回数で比べます。
- `engine/tools/conform/` にはほかに `micro.mjs`、`fonts.mjs`、`player.mjs`、`video.mjs`、`parity.mjs`、`scratchbench.mjs`、`ownbench.mjs`、`colab.sh` などがあります。
- `engine/compiler/test/{fuzz,fold,recursion}.mjs` と `divkinds.mjs` / `mathkinds.mjs` / `retkinds.mjs` がコンパイラの正しさを検証します。

## 4. CI ワークフロー（`.github/workflows/`）

| ワークフロー | 起動 | 内容 |
| --- | --- | --- |
| `build.yml` | push / PR | Web のリングビルド、エンジン Wasm の準備、`node --test`、Playwright スモーク、Wasm 25 MiB 制限、ビルド SHA 照合 |
| `engine.yml` | push/PR（`engine/**`） | ランタイム・ホスト・fuzz・畳み込み・再帰・適合・フォント・ビデオのテスト |
| `rust.yml` | push / PR | クレート別テスト、Clippy、`rw-app` の check、wasm32 check |
| `native.yml` | push/PR（`crates/rw-native-engine/**` ほか） | ネイティブビルド・テスト、`jsmath-check`、自前テスト作品、スレッド順序、fuzz、GC ストレス |
| `parity.yml` | PR（エンジン変更）／手動 | Scratch Parity Test（`--min 2729`） |
| `scratchbench.yml` | PR（エンジン変更）／手動 | ScratchBench スイートを 3 回、sb3c 版と比較 |
| `type-inference.yml` | PR（解析ファイル変更）／手動 | 型推論のテストと ScratchBench スイートでの確認 |
| `ownbench.yml` | push（対象パス）／手動 | 自作テスト作品を両エンジンで交互計測 |
| `verify.yml` | 手動 | ピクセル差分・機能検証のバッチ（`only=batches/extras/zoom-pixeldiff/crash`） |
| `speed.yml` | 手動 | 作品 ID を指定して TurboWarp とエンジン速度を計測（`reps`、`wasm_ref`、`runner`） |
| `startup-speed.yml` | 手動 | `startup-ab.mjs` で base / head の起動を比較 |
| `load-speed.yml` | 手動 | `project-load.mjs` でプロジェクト読み込みを比較（`profile` で V8 CPU プロファイル） |
| `ui-speed.yml` | 手動 | `ui.mjs`＋ペイント計測で UI を比較。変更ピクセル数の上限・グロー欠落の扱いを入力に持つ |
| `addons-page-speed.yml` | 手動 | `/addons` の A/B 比較 |

`startup-speed.yml` / `load-speed.yml` / `ui-speed.yml` / `addons-page-speed.yml` は base と head の 2 ビルドをそれぞれ作り、`perf-dist/base` と `perf-dist/head` に置いて同じランナーで交互に測ります。負荷やネットワークの条件は入力と環境変数で揃えます。

## 5. 既存の主な計測結果（過去の記録）

- **エンジン速度**（[docs/speed/README.md](../speed/README.md)、実行記録、コミット `28947f61`、Apple M1 (Virtual)、3 回ずつ、フレーム時間の中央値の比）:
  - 重い作品 15: 中央値 **2.30 倍**、2 倍以上 9、1 倍未満 1。
  - 軽い作品 93: 中央値 **1.85 倍**、2 倍以上 42、1 倍未満 9。
  - 待ち時間だけの作品 9: 中央値 **196.72 倍**（FastWarp がフレーム残り時間の無駄なループを途中でやめるためで、作品の進行が速くなったわけではない）。
  - 測っているのは 1 フレームを進める JS+Wasm 時間で、GPU の描き終わりは含みません。
- **Web 起動**（[docs/perf.md](../perf.md) の過去の CI 計測、現在の保証ではありません）:
  - スプラッシュを先に描く HTML シェル: コールド FCP 336.0 ms（比較 1378.0 ms）、ウォーム FCP 53.7 ms（比較 737.6 ms）。
  - 早期取得＋直接ストリーミング＋読み込み重ね合わせ: コールド 772.8 ms / ウォーム 311.0 ms。
  - SVG フォントの遅延チャンク化: `main` 圧縮後 1125.7 → 715.5 KiB、コールド転送 7184.3 → 6774.3 KiB。プレイヤーの緑の旗後の実行 6390.3 → 6117.4 ms。
  - アドオン設定ページ: 初回描画 292.9 → 112.0 ms、最初の設定切り替え 597.5 → 376.6 ms。
  - エンジン早期プリコンパイルを遅らせた実験は、開始が +3.1%、緑の旗→実行が +69% 悪化したため維持。

## 6. 再現手順の例

```sh
# Web のビルド（ローカルでは必要な範囲だけ）
sh web/build.sh --release

# 1 ビルドの起動計測（Playwright は tools/pixeldiff のもの）
node tools/perf/startup.mjs
# 2 ビルドの起動 A/B
STARTUP_SPEED_BASE=perf-dist/base STARTUP_SPEED_HEAD=perf-dist/head node tools/perf/startup-ab.mjs
# プロジェクト読み込み A/B
LOAD_SPEED_BASE=perf-dist/base LOAD_SPEED_HEAD=perf-dist/head node tools/perf/project-load.mjs

# エンジン速度（GPU のある手元、engine/ で）
sh build.sh
sh tools/ref/setup.sh && node tools/ref/build.mjs
node tools/corpus/fetch.mjs 1220329768
node tools/conform/real.mjs --gpu --frames 150 --skip 30 --limit 10000 --reps 3 1220329768

# ネイティブの ScratchBench と起動
cargo build --release --manifest-path crates/rw-native-engine/Cargo.toml
sh tools/native-bench/suite.sh /tmp/suite performance
node tools/native-bench/scratchbench.mjs /tmp/suite --runners tw,v8,native --reps 3
node tools/native-bench/startup.mjs /tmp/suite/project.json crates/rw-native-engine/target/release/fastwarp-run
```

GitHub 上では、フォークして Actions の該当ワークフローを手動実行するか、PR で自動実行されるもの（`build.yml`、`engine.yml`、`native.yml`、`parity.yml`、`scratchbench.yml`、`type-inference.yml`）に任せます。

## 7. 計測の限界と注意

- **数値は過去のもの**: `docs/perf.md` は「過去の設計判断の証拠であり現在の性能主張ではない」と明記しています。実行環境・コミット・ブラウザーが違えば結果は変わります。同じ実行内の比較（base 対 head、同じランナー）以外の値を比べないでください。
- **作品の偏り**: 速度計測の作品は無作為抽出ではなく、重い作品・Featured・有名作者・苦手そうな作品を意図的に集めたものです。Scratch 全体の平均ではありません（[docs/speed/README.md](../speed/README.md)）。
- **短い区間・操作なし**: 作品の最初の数秒だけ、入力なしで測ります。タイトル画面で止まるゲームはその画面の速さになります。
- **クラウド環境の揺れ**: 仮想マシンで測るため分散が大きく、最小と最大の差が大きい作品の倍率は参考になりません。GPU のない機械ではソフトウェア描画になり、描画の少ないエンジンが過大に有利になります。
- **ソフトウェア GPU の CI ランナー**: `ui.mjs` は GPU 時間や fps を性能の主張にしません。ループバック計測には WAN 遅延や CDN の圧縮時間が含まれません。
- **合成フィクスチャ**: 291 コスチューム・20,000 ブロックなどの合成プロジェクトは再現性のためのもので、実作品の分布を代表しません。実作品のバイト列はコミット・アップロードされず、計測スクリプトが一時的に取得します。
- **ネスト・スタックのスタートアップ計測**: `fastwarp-run startup` はプロセスの spawn からスクリプト開始までで、ウォームアップの実行を除きます。`measure.mjs` のピークメモリは Linux の `VmHWM` で、OS によって意味が異なります（macOS では別の手段）。
- **CI の有無**: `tools/native-parity` と `verify.yml` の全ピクセル一致は自動実行されません。手元または手動実行で確かめます。

## 関連ファイル

- `tools/perf/*.mjs`、`tools/perf/paint-memory.rs`、`tools/perf/startup-server.mjs`
- `tools/native-bench/*.mjs`、`tools/native-bench/suite.sh`
- `tools/native-parity/run_parity.mjs`、`tools/native-parity/ceilings.json`
- `.github/workflows/*.yml`
- `engine/tools/conform/`、`engine/tools/ref/`
- [docs/perf.md](../perf.md)、[docs/speed/README.md](../speed/README.md)、[docs/native.md](../native.md)
