# エンジンコンパイラの最適化

`engine/compiler/*.blood` が `project.json` を 1 つの WebAssembly モジュールに変換するまでに行う解析と最適化です。契約は [engine/docs/architecture.md](../../engine/docs/architecture.md) の「Compiler: bwc.wasm」、実装は `engine/compiler/` 以下を根拠にしています。数値・定数はすべてコードから転記しており、計測値ではありません。

## 全体の流れ

- 入口は `bwc_parse`（`engine/compiler/root.blood`）で、解析・変換・コード生成までを一度に行い、`bwc_emit` は記録済みの場所へベースアドレスを足すだけです。
- `engine/compiler/analyze.blood` の `analyze()` は次の順でパスを実行します（要約）: `known_of` → `clones` → 衝突時の `taint` → `observe` → `plain_constants` → `fold_pass` → `layout` → `return_shapes` → `kinds`（反復）→ `endless` → `yields` / `logs`（反復）→ `index_types`。
- 出力は `engine/compiler/wasm.blood` の `module()` がメモリ・テーブル・グローバル・エクスポート（`run`、`threads`、必要なら `start`）を作り、`names()` が `start`, `run`, `mod`, `stuck`, `more`, `num`, `eq`, `canon`, `digit`, `lt`, `gt`, `threads`, `skip`, `settle`, `text`, `sin`, `cos`, `append`, `send`, `busy` と各スクリプト・手続き名を付ける。
- 生成する Wasm は手書きの LEB エンコーダを使い、相対番地を後で底上げするため 5 バイト固定の LEB（`leb5` / `patch5`）で記録します（`wasm.blood`）。
- 生成コードは実行時に `rt_*` ホスト関数（`engine/rt/rt.blood`）を呼びます。型・範囲・NaN 検査の情報は `hints` 用のメタデータ生成（ネイティブの `hints.rs`）にも使われます（[native-engine.md](native-engine.md)）。

## 値の型・範囲・NaN 解析（`analyze.blood`）

- **`known_of` / `kinds` / `flags` / `index_types`**: 変数・手続き戻り値・式の値の型（数値・文字列・真偽値など）と、NaN になりうるかを推論します。`kinds` は収束するまで反復します。
- **`counters`**: 整数カウンタ（i32 演算で回せる変数）を検出します。範囲検査は `±2147483647`、正の整数剰余漸化式も対象です。
- **`guess_integers`**: 数値リテラルを整数として扱えるかを判定します。条件は `c.plain_size<=24`、候補最大 4、`NEAR=536870912`、`FEW=4`、`MANY=1048576`。
- **`observe`**: 文字列として保持する必要がある用途を観察します。リストの文字列化・音名・吹き出し経路だけは文字列のまま残します。
- **`plain_constants`**: 数値としてしか使われない文字列定数を数値へ変換します（`Infinity` は残す）。
- **`procedure_shapes` / `return_shapes`**: 手続きと戻り値の形を解析します。
- **`endless` / `mark_endless` / `unmoved` / `leaves`**: 必ず終わらないワープループに印を付け、スケジューラが抜けられないようにします。
- **`yields` / `logs`**: 中断しうるか、ログやホスト呼び出しを含むかを反復して判定します。

## 定数畳み込みと数値の高速経路（`fold.blood`）

- `fold_pass` は `warp`（画面を更新しない手続き）の中だけを畳み込みます。予算は `FOLD_WORK=500000`、`FOLD_TOTAL=2000000`。
- `ftry_closed` は `repeat n { x = x +/- d }` を検査付きの `x + n*d` に変換します。条件は `n` が 1 以上 2^25 未満、`d` の絶対値が 2^25 未満、`x` の絶対値が 2^51 未満、途中の値が 2^53 以内の厳密整数であること。全部が既知なら検査を省略します。
- `ftry_fold` は純粋な文を試行評価し、不変の代入を除去します。
- `fmod` / `fround` は `rt.blood` と同じ順序で計算し、Scratch / TurboWarp の結果と一致させます。

## 変数・リスト・文字列のキャッシュ（`cache.blood`）

- 変数値・リスト長・リスト data 番地・未書き込み・1 文字 glyph を `have` のビットで追跡し、ローカルに保持できます。
  - ビット `1`: 変数値またはリスト長をローカルに保持
  - `2`: リスト data 番地
  - `4`: 未書き込み
  - `16`: 1 文字 glyph
- 支援関数は `flush`、`flush_kept`、`split`、`settle`、`before_call`、`meet`。制御フローの合流点ではキャッシュを保守的に無効化します。
- `SMALL`（文側）は 40。途中キャッシュは 300 件の `els` 上限を持ち、超えると `item_at` で `NONE` を返します。
- `enter_loop` の予算は `budget=64`。`steady_tests` は最大 8 件のループ不変文字列比較をローカルにメモ化し、`remember_tests` / `forget_tests` で管理します。
- `list_flags`: `(m[v]&62)==8` の非 clonable・非固定リストだけは、ループ前に `ALLNUM`（全要素が数値）を読んでおきます。
- `own_texts`: 文字列を in-place で伸ばせるか（所有しているか）を判定します。
- `write_back` は `watch` 対象の変数を書き戻すとき、大域変数 2 にビット通知を出します。

## バッチ計算と NaN 検査の集約（`batch.blood`）

- `pure_stmt`: 数値だけの文列（合計上限 160、`if` は 90 超で停止、`gain>=3`）を影のローカルで計算し、結果を `acc` に足し込みます。NaN 検査は `acc` に対して 1 回だけ行い、NaN なら影を捨てて厳密経路を最初から実行します。
- 書き込む変数が 2 個以下の `if` は両方の枝を計算して `select` で選びます（`wide>2` なら分岐）。
- `batch_cond` は条件式だけを対象にし、手間が 40 以下かつ検査が 2 つ以上の場合にまとめます。

## 式レベルの高速経路（`expr.blood`）

- **NaN の二経路**: 式ごとに `nf`（高速経路・浮動小数）と `ns`（厳密経路）を持ち、根で 1 回だけ NaN を検査して選びます。高速経路の結果が NaN でなければそのまま、NaN なら厳密経路へ戻します。
- **整数除算・剰余**: `integer()` は `int_bounds` の範囲で i32 化します。`small_modulus` は正の整数による除算を逆数乗算にします。2 の累乗は 2^52（`4503599627370496`）まで、それ以外（`modulo` / `divided`）は 2^21（`2097152`）以下が対象。0 以上 2^31 未満の近道を持ち、負の端数は `rt_mod` に任せます。2 の累乗除算は `halves` でも扱います。
- **三角関数**: 度単位の `sin` / `cos` は 90 度の倍数を引いて ±45 度に収め、fdlibm の係数多項式で計算します。境界や絶対値の大きい値、NaN / Infinity はブラウザーの `Math.*`（`FSIN` / `FCOS`）に任せます。
- **10 桁丸め**: `fix10` は高速な 10 桁丸めで、条件は `0.49999` と `0.5 - |y|*1e-15`。境目だけ `rt_fix10` を呼びます。`round` は JavaScript 準拠です。
- **1 文字操作**: `one_char` / `letter_compare` / `has_letter` / `letter` は、1 文字比較・検索・抽出を文字コードや共有 1 文字文字列 `ONES`（1112 個）で行います。ランタイム側の `rt_letter_is` / `rt_letter_cmp` / `rt_has_letter` / `rt_letter` / `rt_letter_32` を利用します。`letter_operands` / `letter_unit` は拡張文字列フラグを確認します。
- **join の展開**: `joined_parts` は `join` を最大 4 部品に展開し、`letter` / `StrLen` を部品の読み取りへ置き換えます。
- **その他**: 共有 index ローカル、NaN 箱なら `rt_num` 呼び出しを省く `to_num` 系、副作用のない式を判定する `effect_free` など。

## 文レベルの最適化（`stmt.blood`）

- **小さい手続きのインライン展開**: `inline_small` は `SMALL=40`（文・式の数）以下で中断もループもない手続きを呼び出し地点に展開します。`in_place` の条件は `c.small && p!=c.p && fits[p]<=SMALL && carried[p].len()==0`。
- **文字列の連結**: `append` は `rt_join_own` を前提に、前の周で得た見出しを再利用し、1〜4 文字の定数は 1 語書き込み＋長さ更新で済ませます。定数 `OWN_TEXT=1164`、拡張フラグ `0x100`、タグ `TAG_STR`。
- **隣接リスト編集**: 隣り合う insert / delete を `rt_list_insert_delete` / `rt_list_delete_insert` に統合します（`edit_pair`）。
- **待機スレッド**: `threads` / `skip` / `settle_wait` は watch 変数ビット（`unwritten`）で待機中のスレッドをスキップします。`wait_slot` / `spin` / `idle` は同じ場所での yield を 3 回まで判定します。
- **文字列比較のヘルパー**: `text_helper` は数値に読めない文字列 2 つの ASCII 小文字比較を 64 ビット語で行います（`0x400` フラグ確認）。予算定数は `S_BUDGET=416`（IO_BUDGET）、`S_LEFT=384`、`S_GAP=388`、`S_FROM=392`、`S_LAST=400`、`S_SAME=408`、`S_STILL=412`。
- **ホスト呼び出しの優先**: `host_or` は `rt_send` / `rt_busy` を優先して呼びます。
- **関数番号**: `FSTART..FIRST`（20 個）と import 一覧を管理します。ループ終端は `loop_end`、スクリプト終端は `finish_script`、解放は `release`。

## 再帰・リスト読みの最適化（`unroll.blood`, `share.blood`）

- `unroll.blood`: 自己再帰する手続きを呼び出し地点へ展開します。上限は `MOST_BYTES=1500` バイト、`MOST_LEVELS=3` 段。
- `share.blood`: 文列内で同じリスト読み（`Op.Get`）を最大 `MOST_KEPT=12` 件ローカルに共有します。先読みは最大 `FAR=16`。中断しうる手続きでは使用しません。

## ネイティブエンジンとの接続

- コンパイラが生成した Wasm の関数形や `x != x`・片側だけがランタイムを呼ぶ分岐などは、FastWarp Native の `crates/rw-native-engine/src/hints.rs` が `metadata.code.branch_hint` セクションとして読み替えます（[native-engine.md](native-engine.md)）。コンパイラ側の変更は不要で、コードの動作は変わりません。
- [docs/compiler-split.md](../compiler-split.md) は解析と出力を分ける**未実装の提案**です（[proposals.md](proposals.md)）。

## 関連ファイル

- `engine/compiler/analyze.blood`, `fold.blood`, `cache.blood`, `batch.blood`, `expr.blood`, `stmt.blood`, `unroll.blood`, `share.blood`, `wasm.blood`, `root.blood`
- `engine/rt/rt.blood`（[runtime.md](runtime.md)）
- `engine/compiler/test/fuzz.mjs`, `fold.mjs`, `recursion.mjs`（CI の `engine.yml` が実行）
- `engine/docs/architecture.md`
