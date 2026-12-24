# 未実装の提案と実装済み最適化の区別

このディレクトリで扱う最適化のうち、リポジトリにある提案文書は**まだ実装されていない**ものです。実装済みの仕組みと混同しないよう、ここで分けてまとめます。両文書とも冒頭に `Status: proposal, nothing here is implemented.` と明記されています。

## 1. コンパイラを解析と出力に分ける提案

- 文書: [docs/compiler-split.md](../compiler-split.md)（対象は `main` の `9ca9dbf9` 時点の行番号。2026-12-23 時点のオープン PR に言及）
- 状態: **未実装の提案**。現在は `engine/compiler/root.blood` の `bwc_parse` が解析から出力までを 1 度に実行し、`bwc_emit` は記録済みの場所へベースアドレスを足すだけです（[compiler.md](compiler.md)）。
- 提案の内容:
  - IR（式 `N`、文 `S`、変数 `V`、手続き `P`）はすでに存在するが、解析と出力が絡み合っている点を列挙しています。例: 整数範囲が出力中のローカル表にしか存在しない、出力が IR を書き換える、出力ファイル側の関数に解析が依存する、効果計算を出力中に何度も走らせる、カウンタ証明と出力が同じ関数、フレームサイズなどが出力後に解析表へ戻る、同じノードが複数の意味で書かれる。
  - 提案する構造は、`front → tree IR → facts（ノード・変数・手続きごとの事実） → plan（命令列） → wasm printer／必要なら第二の printer`。
  - 短期には、現在の Wasm から Cranelift が使える事実（まれにしか通らない分岐）を標準カスタムセクション `metadata.code.branch_hint` として送ることを勧めています。第二の出力（LLVM など）は、Wasm では表せない利得が計測で示されてから判断するとしています。
- **現状との関係**: 提案のうち「分岐ヒントをカスタムセクションで送る」部分は、FastWarp Native 側で現在実装されています。`crates/rw-native-engine/src/hints.rs` が `metadata.code.branch_hint` を読み、`engine.rs` で `wasm_branch_hinting` を有効にしています（[native-engine.md](native-engine.md)）。解析と出力の分離や第二の出力そのものは未実装です。
- 提案内の比較実験 `tools/native-bench/wasm2c`（Wasm → C → clang + LTO）は計測手段であり、製品の出力経路ではありません。

## 2. デスクトップアプリでエンジンを実行する提案

- 文書: [docs/native-app-engine.md](../native-app-engine.md)（対象は `native/wasm-aot-proto` の `cece2586` 時点）
- 状態: **未実装の提案**。現在のデスクトップアプリ `rw-app` は TurboWarp の `scratch-vm` を埋め込み V8 で動かし、ステージは `rw-stage-render`、音声は `rw-native-audio` です（[docs/native.md](../native.md)）。Web のように緑の旗以降を `rw-native-engine` に任せる仕組みはまだありません。
- 提案の内容:
  - `scratch-vm` を編集対象プロジェクトの所有者として残し、実行と描画だけを緑の旗からエンジンに任せます。Web の `web/blood/index.js` の受け渡し規則（緑の旗、実行中の編集、`detach` での書き戻し、`precompile`、設定追従、グロー、単一ブロックの扱い）を移植する方針です。
  - セッションの状態、エンジンを使わずに VM へ戻る条件（ユーザー設定、コンパイル失敗・未対応ブロック、コンパイラが知らない hat、アセット欠落など）、`EngineSession::prepare`、`engine = "auto" | "vm"` の切り替えを記述しています。
  - 描画は二段階で、まず既存の `StageRenderer` を `Renderer` trait の裏に別実装し、その後に GPU ペンへ移す構想です。
  - 実装手順・リスク・未決事項も挙げています。
- **現状との関係**: 提案文書の「What runs today」は当時のプロトタイプを説明しており、「`rw-native-engine` にはスケジューラ・クローン・入力・音・描画・ルート登録が無い」としています。現在の `crates/rw-native-engine/src/` には `scheduler.rs`、`watch.rs`、`tick.rs`、`gc.rs`、`render_cpu/` などがあり、ネイティブ側の部品は進んでいます（[native-engine.md](native-engine.md)）。ただしアプリとの接続、`scratch-vm` からエンジンへのセッション切り替え、デスクトップでの既定実行はまだ実装されていません。具体的な不足は提案文書の時点の記述であり、現在の実装状況は `crates/rw-native-engine` のソースと CI で確認してください。

## 3. 関連するが提案ではないもの

- `crates/rw-native-engine` 自体は実装済みです。独立したバイナリ `fastwarp-run` でプロジェクトを実行し、テストと CI（`native.yml`）があります。
- Web のエンジン実行（緑の旗で `web/blood/index.js` がコンパイルして別 canvas に描画し、scratch-vm へ書き戻す仕組み）は実装済みです（[host.md](host.md)）。
- `docs/perf.md` と `docs/speed/README.md` は設計判断と過去の計測を記録した資料で、提案ではありません。

## 関連ファイル

- [docs/compiler-split.md](../compiler-split.md)
- [docs/native-app-engine.md](../native-app-engine.md)
- [docs/native.md](../native.md)
- [compiler.md](compiler.md)、[native-engine.md](native-engine.md)、[host.md](host.md)
