# FastWarp 最適化調査

FastWarp に実装されている性能・サイズ・メモリ・起動時間の最適化を、コードと既存ドキュメントの根拠付きで分野別にまとめた索引です。対象は Web ページの起動と読み込み、エンジンのコンパイラ・ランタイム・ホスト・レンダラー、FastWarp Native、エディター UI とメモリ、描画、ビルド設定、計測方法まで含みます。

> [!NOTE]
> このディレクトリの数値は、各資料に書かれた**過去の計測結果**です。計測環境・条件・コミットが異なれば値は変わります。現在の性能を保証するものではありません。特に `docs/perf.md` の方針に従い、数値には必ず出典と条件を添えています。

## ドキュメント一覧

| ファイル | 内容 |
| --- | --- |
| [web-startup.md](web-startup.md) | HTML シェル、Wasm の早期取得・ストリーミング、Service Worker、プロジェクト読み込み、フォント・ロケールの遅延読み込み、エディター起動時の最適化 |
| [compiler.md](compiler.md) | エンジンコンパイラ（`engine/compiler`）。型・範囲解析、定数畳み込み、NaN 検査の集約、変数キャッシュ、ループ・文字列・リスト最適化、Wasm 出力 |
| [runtime.md](runtime.md) | エンジンランタイム（`engine/rt`）。NaN ボックス値、文字列・リスト表現、数値演算、GC、ペンコマンドバッファ、スケジューラ支援、メモリ配置 |
| [renderer.md](renderer.md) | エンジンの WebGL2 レンダラー（`engine/web/render`）。カバー矩形、テクスチャアトラス、インスタンシング、シェーダー特化、深度先行描画、ペン、変更スキップ |
| [host.md](host.md) | エンジンのブラウザーホスト（`engine/web/host`）と `web/blood/` の引き渡し。ネットワーク、スケジューラ、値の読み書き、音声、モニター、プレイヤー |
| [native-engine.md](native-engine.md) | FastWarp Native（`crates/rw-native-engine`）。Cranelift 設定、分割コンパイル、分岐ヒント、直接呼び出し、SIMD、実行中 GC、GPU なし CPU レンダラー |
| [editor.md](editor.md) | エディター UI とメモリ（`crates/`、`web/`）。ステージ更新のバッチ化、ブロック配置・テキスト・ペイントのキャッシュと再利用、表示行だけのレイアウト |
| [build.md](build.md) | Rust・Wasm・Webpack・ネイティブのビルド設定とサイズ最適化 |
| [measurement.md](measurement.md) | 計測スクリプト、CI ワークフロー、既存の計測結果、再現手順、計測の限界 |
| [proposals.md](proposals.md) | **未実装**の提案（コンパイラ分割、デスクトップでのエンジン実行）と、実装済み最適化との区別 |

## 全体像

```
ブラウザーページ (web/)
├─ HTML シェル / スプラッシュ / Wasm 先行 fetch
├─ early-preload.js        プロジェクト・アセットの先行取得
├─ main.js                 エディター Wasm の起動、遅延フォント・ロケール
├─ sw.js                   Service Worker（HTML シェルとハッシュ付き資産のキャッシュ）
└─ web/blood/              scratch-vm ↔ エンジンの引き渡し
        │
        ├─ エンジン（通常の実行）
        │    engine/compiler/  Blood → bwc.wasm（project.json → project.wasm）
        │    engine/rt/        Blood → rt.wasm（値・文字列・リスト・GC・ペン）
        │    engine/web/host/  JS ホスト（スケジューラ、読み込み、音声、入力）
        │    engine/web/render/ JS + WebGL2 レンダラー
        │
        ├─ FastWarp Native（Rust）
        │    rw-native-engine  rt.wasm / bwc.wasm / 作品の Wasm を Cranelift で機械語へ
        │                     分割コンパイル、分岐ヒント、直接呼び出し、実行中 GC、CPU レンダラー
        │
        └─ エディター UI（egui + wgpu、wasm32 / ネイティブ共通）
             rw-app, rw-gui, rw-blocks, rw-paint, rw-sound, rw-stage-render ほか
```

## 最適化の大きな方針

コードとドキュメントから読み取れる、FastWarp 全体で繰り返される方針です。

1. **TurboWarp と同じ結果を保つ。** コンパイラの高速経路・数値丸め・文字列比較は TurboWarp / Scratch の挙動に合わせ、NaN や型の違いがあれば厳密経路へ戻します（`engine/docs/architecture.md`、`engine/compiler`、`engine/rt`）。
2. **解析で分かったことをコード生成に使う。** 型・整数範囲・「NaN にならない」「一度しか評価しない」などを解析し、チェックや i32 演算、変数ローカル化、定数畳み込みに利用します（[compiler.md](compiler.md)）。
3. **遅延させる。** ページ、プロジェクト、コスチューム、音、フォント、ロケール、エンジンのコンパイル（FastWarp Native の分割コンパイル）、ペン描画などを、実際に必要になるまで行いません（[web-startup.md](web-startup.md), [host.md](host.md), [native-engine.md](native-engine.md)）。
4. **まとめて処理する。** 1 フレーム分のステージ更新を 1 回のバッチ呼び出し・フラットな配列にまとめ（`apply_batch` / `flat_op`）、スプライトとスタンプをインスタンス描画にまとめ、プロジェクトの ZIP と JSON を 1 回だけ読むなど、JS↔Rust・JS↔Wasm・GPU 呼び出しの回数を減らします（[editor.md](editor.md), [renderer.md](renderer.md), [web-startup.md](web-startup.md)）。
5. **変わらないものを飛ばす・使い回す。** 同じ絵なら描かず、同じペン内容なら塗り直さず、未変更のペイントシーンやブロック形状を共有し、表示中の行だけをレイアウト・デコードします（[renderer.md](renderer.md), [editor.md](editor.md)）。
6. **メモリを有界にする。** キャッシュや履歴は上限・LRU・弱参照・ビット表現で抑え、ペースト形状やデコード画像、テクスチャの予算を明示します（[editor.md](editor.md), [renderer.md](renderer.md), [native-engine.md](native-engine.md)）。
7. **正しさを計測で守る。** 速度比較、ロード時間比較、ピクセル一致、TurboWarp との fuzz 比較、ScratchBench の回帰チェックを CI で行います（[measurement.md](measurement.md)）。

## 特に大きな既存の実測値

詳細と条件は各ドキュメントおよび出典を参照してください。

- **エンジン速度（`docs/speed/README.md` の結果、コミット `28947f61`、Apple M1 仮想マシン、3 回ずつ）**
  - 重い作品 15 作品: 中央値 **2.30 倍**（2 倍以上 9、1 倍未満 1）
  - 軽い作品 93 作品: 中央値 **1.85 倍**（2 倍以上 42、1 倍未満 9）
  - 待ち時間だけの作品 9 作品: 中央値 **196.72 倍**（TurboWarp がフレームの残り時間を無駄に回すのを FastWarp が途中でやめるため。作品の進行が速くなったわけではない）
- **Web 起動（`docs/perf.md` の過去の CI 計測、条件付き）**
  - スプラッシュを先に描く HTML シェルで、冷たい FCP 336.0 ms（比較 1378.0 ms）、温かい FCP 53.7 ms（比較 737.6 ms）
  - Wasm の直接ストリーミング＋早期取得で、コールド 772.8 ms / ウォーム 311.0 ms
  - 組み込み SVG フォント 7 書体（556 KB の base64）を遅延チャンク化し、`main` 圧縮後 1125.7 → 715.5 KiB
  - アドオン設定ページの初回描画 292.9 → 112.0 ms、最初の設定切り替え 597.5 → 376.6 ms

## 実装状況の注意

- `docs/compiler-split.md` と `docs/native-app-engine.md` は冒頭に「Status: proposal, nothing here is implemented」とある**未実装の提案**です。実装済みの最適化と混同しないよう [proposals.md](proposals.md) に分けてまとめています。
- `crates/rw-native-engine` は実装済みで、`engine/docs/architecture.md` の契約に沿ってエンジンの Wasm を Cranelift で機械語にして実行します。デスクトップアプリ（`rw-app`）が既定でこれを使うわけではなく、現状のデスクトップ実行は V8 + `scratch-vm` です（[native.md](../native.md)）。
- ネイティブのステージ描画は `crates/rw-stage-render` にあり、Web の編集用ステージは既定で TurboWarp の `scratch-render`、`?renderer=rust` で Rust 版を選べます（[architecture.md](../architecture.md)）。

## 関連する既存資料

- [docs/perf.md](../perf.md) — Web 起動・読み込みの設計判断と過去の計測値
- [docs/speed/README.md](../speed/README.md) — エンジン速度の計測方法と結果（日本語）
- [engine/docs/architecture.md](../../engine/docs/architecture.md) — エンジンの契約（値、ターゲット構造体、ペンコマンド、コンパイラ、ホスト、レンダラー、ビルド）
- [docs/architecture.md](../architecture.md) — FastWarp 全体の構成とクレート対応
- [docs/native.md](../native.md) — デスクトップアプリの現状
- [crates/rw-native-engine/README.md](../../crates/rw-native-engine/README.md) — FastWarp Native の使い方とファイル対応
- [docs/compiler-split.md](../compiler-split.md), [docs/native-app-engine.md](../native-app-engine.md) — 未実装の提案
