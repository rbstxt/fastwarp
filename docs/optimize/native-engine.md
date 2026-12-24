# FastWarp Native（ネイティブエンジン）の最適化

`crates/rw-native-engine` は、エンジンの Wasm（`rt.wasm`、`bwc.wasm`、作品から生成された Wasm）を Cranelift で機械語にして実行するネイティブ版です。ブラウザーの `engine/web/host` に当たる部分を Rust で実装し、GPU なしでも動く CPU レンダラーを持ちます。契約は [engine/docs/architecture.md](../../engine/docs/architecture.md)、実装は `crates/rw-native-engine/src/`、説明は [README](../../crates/rw-native-engine/README.md) が根拠です。

> [!NOTE]
> `crates/rw-native-engine` は実装済みですが、デスクトップアプリ `rw-app` が既定で使うわけではありません。現状のデスクトップ実行は V8 + `scratch-vm` です（[docs/native.md](../native.md)）。また、デスクトップでエンジンを使う提案（[docs/native-app-engine.md](../native-app-engine.md)）は未実装です（[proposals.md](proposals.md)）。

## Wasmtime / Cranelift の設定（`engine.rs`）

- スタック: `WASM_STACK=64<<20`、wasmtime の `async_stack_size(WASM_STACK+1MiB)`。
- 最適化: `cranelift_opt_level(OptLevel::Speed)`。`wasm_exceptions`、`wasm_threads`、`wasm_branch_hinting` を有効にし、`generate_address_map(false)`、`wasm_backtrace_max_frames(None)`、`native_unwind_info(cfg!(windows))`、`concurrency_support(false)`、`memory_may_move(false)`、`parallel_compilation(true)`。
- `cranelift_flag_set("log2_min_function_alignment", "6")`。
- x86_64 の ISA フラグ: `cmpxchg16b`, `sse3`, `ssse3`, `sse41`, `sse42`, `popcnt`, `avx`, `avx2`, `bmi1`, `bmi2`, `fma`, `lzcnt`。`TARGET` ごとにコードを埋め込みます。

## 事前コンパイルとキャッシュ

- `engine/tools` 側の `fastwarp-run precompile` が `rt.wasm` / `bwc.wasm` を機械語（`rt.cwasm` / `bwc.cwasm`）にします。`crates/rw-native-engine/build.rs` は `engine/dist/native/<target>/` の 4 ファイルを見つけると `cfg(precompiled)` を立て、`FASTWARP_PRECOMPILED_DIR` / `FASTWARP_PRECOMPILED_HASH` を渡します。
- 埋め込みは `engine.rs` の `in-place` で、リンカセクションの `__TEXT` / `.fastwarp_code` にページ境界で `incbin` し、`Module::deserialize_raw` で読みます。CPU が一致しなければ再コンパイルします。実行時にコンパイルする場合は初期化で `precompile` / `modules` を行います（README では約 0.5 秒かかるとされています）。
- 作品ごとの機械語 `.fwcode` キャッシュ: `engine.precompile_compatibility_hash()` と Wasm を `DefaultHasher` でハッシュし、`<hash>.fwcode` に 8 バイトのチェックサム、8 バイトの Wasm 長、Wasm、`Module::serialize` の結果を保存します。一時ファイル `.part` に書いて rename し、LRU 64 件。`set_code_cache` / `cached_project` で使います。
- コンパイル後の解放: 完了の 100 ms 後に `trim_later()` が glibc の `malloc_trim(0)` と、Linux では自前コードの `madvise(MADV_DONTNEED)` を呼びます。`release_compiler` は `bwc` のページを Linux で `madvise` により解放します。
- 分析用: `FASTWARP_PERF_MAP` を設定すると `/tmp/perf-<pid>.wasm`、`/tmp/perf-<pid>.<label>.*.map` と機械語を書き、`perf` 用の関数範囲を出力します。

## コンパイルの並列化と関数順序

- コンパイルスレッド網は `(1 + size/0x1000).min(cores).min(8)`。`spread` が 1<<18 を超えるときだけ rayon を使います。
- `compile_parts` は下書き（`OptLevel::None` + `RegallocAlgorithm::SinglePass` の別 Engine）で precompile して deserialize し、本体は最適化コンパイルを並列に進めます。
- `order.rs` は Wasmtime が関数を位置で分割する性質に合わせ、`PIECES=16` のピースそれぞれの先頭に大きな関数を、末尾に小さな関数を置く順序へ並べ替え、コンパイル終了時のスレッドの偏りを減らします。

## 分割コンパイル（`lazy.rs`）

- プロジェクトの Wasm を部分モジュールに分け、最初の部分に `run` / `pass` と緑の旗が呼ぶ関数・ループを入れます。未コンパイルの関数は共有の `lazy.table` の空エントリを呼び、`need` が起動時にコンパイルして呼びます。実行中スレッドの `LEAF_FUNC` も GC のルートとして扱います。
- 定数: `LEAST=12 KiB`（これ未満の作品は一括コンパイル）、`SMALL=300` バイト以下の関数は呼び出し元と同じ部分へ。最初の部分が全体の 3/4 を超えるなら一括。追加で全体の 1/8 を超えるか `Wait` のときは背景全体の完了を待ちます。
- ループは分割部分でも最適化コンパイルし、一度だけ呼ばれる関数だけを下書きにします。背景の `compile_whole` が `compile_project` を低優先度スレッドで実行し、フレーム間で `settle`、フレーム中でも `arrive` で全体モジュールに切り替えます。
- 環境変数 `FASTWARP_LAZY=off|never|wait|<frame>` で挙動を変えられます（テスト用）。

## 分岐ヒント（`hints.rs`）

- 標準セクション `metadata.code.branch_hint` を付け、コンパイラの高速経路と遅い厳密経路を分けます。Cranelift に `x != x` の NaN 判定、片側だけがランタイムを呼ぶ `if`、添字外れ、`ALLNUM` リストの検査などを「ほとんど通らない枝」として伝え、遅い枝のレジスタ退避を減らします。
- ヒントだけでなく、Cranelift が苦手な形を書き換えます: `x == x ? x : 0` を seldom-taken の `if` に、複数の NaN 判定を和の 1 回に、2 の累乗の剰余を 1 テストに、NaN 判定を `x >= x` に、比較結果がローカル経由で `if` に渡る形を直接分岐に、`x == c` をビット比較に、リスト番地の 1 始まり補正を 1 命令に、定数除算の 32 ビット剰余を 64 ビットにまとめる、など。動作は変わりません。
- 書き換えた関数は `order.rs` の順序に従って並び替えます。

## 直接呼び出し・数学・文字検索

- **直接呼び出し** (`direct.rs`): Wasmtime 通常の 2 つの trampoline を省き、ホスト関数をコンパイル済みコードから直接呼びます。`VMFuncRef` の 4 ワードのうち `wasm_call` を差し替え、Cranelift の `tail` ABI（x86-64 は System V `extern "sysv64"`、AArch64 は先頭整数引数が x2 から）に合わせます。`KNOWN=cfg!(x86_64|aarch64)`、`FASTWARP_DIRECT=off` で無効化。`leaf` / `replace` / `with_context` を持ち、`records` を store の寿命まで保持します。
- **数学** (`jsmath.rs`): ブラウザーの `Math.*` を fdlibm / Scratch 互換、pxfm を用いて再実装し、直接呼び出しにします。`tools/native-bench/jsmath-check.mjs` が V8 と最下位ビットまで比較します。
- **文字検索** (`text.rs`): `rt_contains` を AVX2 / NEON のベクター実装（16 ユニット、256 ユニット以下、ASCII / CJK 折り畳み対応）に差し替えます。条件外は元の `rt_contains` へ尾呼び出しします。

## 実行中 GC（`gc.rs`）

- ブラウザーのホストがフレーム間で回す GC と違い、スタックから直接回収する実行中 GC です。`rt.wasm` のスタック下端 `STACK=(8192, 1<<20)` を走査し、文字列ポインタ・リスト・変数をルートにします。
- wasmtime の `ResourceLimiter` の `memory_growing` で `ALLOCATED` / `THRESHOLD` を見て発動します。初期は保守的なスタックワード、2 回目以降は mostly-copying（生きた文字列だけ移動）。
- `SMALL=128`、stress 時はチャンクを 64 KiB ページにします（`FASTWARP_GC=stress`）。`ALL_NUMBERS`（`ALLNUM`）リストはたどりません。`attach` が `rt.blood` のレイアウト（`MAGIC=0x51AC_1234` ほか）を検査し、不一致なら GC を無効化します。

## スケジューラ・待機・時計

- **注入** (`inject.rs`): 作品モジュールへ `pass`（`Sequencer.stepThreads` 相当）、送受信、待機、時計読み込み、`throw` の単純 return、`enter` の最内フレーム再開を注入します。スレッド表・受信者計画・待機 watch を Wasm メモリに置き、レコードはスクリプトごとに再利用します。
- **スケジューラ** (`scheduler.rs`): スレッドの待機は `PATIENCE=8` から `MOST_PATIENCE=1024` で PARK します。
- **待機の証明** (`watch.rs`): 待機スレッドのコードを最大 `WORDS=12` 箇所のメモリ読み、`FUEL=4000` 命令、関数 32 KiB（`LONGEST`）、全関数合計 2 MiB（`ALL`）の範囲で解釈実行し、副作用やホスト呼び出しがなければ「読んだ値が同じなら再実行しても同じ待機」と証明して PARK します。`trace` はスレッドの `LEAF_FUNC` / target / leaf を実行します。
- **時計** (`tick.rs`): Linux では `timer_create(CLOCK_MONOTONIC, SIGRTMIN+7, SIGEV_THREAD_ID)` で 1000 ns ごとに実行中スレッドへ割り込み、`ctl::NOW` / `ctl::DAYS` を書き換えます。非 Linux では `rdtsc` / `cntvct_el0` のカウンタからミリ秒境界を保守的に判定し、必要時だけホスト時刻を取得します。

## CPU レンダラー（`render_cpu/`）

画面のない環境でも、タッチ判定・色取得・ペンの結果を Scratch と一致させるための CPU 実装です。

- デコード済み画像を 64 MiB（`PICTURE_BUDGET=64<<20`）の LRU でキャッシュします。
- コスチュームは追加時に寸法だけを測定し、形状の質問には 1 ビット/テクセルのアウトライン、色の質問のときだけピクセルをデコードします。`MAX_SIDE=2048`。
- アウトラインはビット列と `OnceLock` の線形用ビットマップ・凸包を持ちます。効果は Scratch の CPU 版を移植しています。
- JPEG は libjpeg-turbo 互換の整数 IDCT・色変換で、ハフマン復号に 9 ビットの先読みテーブル（`QUICK=9`）を使います。SVG は resvg、PNG / GIF / JPEG は自前またはクレートでデコードします。
- ペンはコマンドを記録し、色の質問時だけ 32 px（`TILE=32`）のタイル単位で描画します。保持上限 `MOST_KEPT=4<<20`、`UNWIPED` で未塗布タイルを表します。

## クレート構成とビルド設定（`Cargo.toml`）

- 独立した workspace（ルートの workspace からは exclude、独自の lockfile）。
- 主な依存: wasmtime `=52.0.1`（`runtime`, `cranelift`, `std`, `anyhow`, `gc`, `gc-copying`, `parallel-compilation`, `threads`）、wasmparser 0.244、wasm-encoder 0.264、rayon、pxfm 0.2.3、serde_json（`raw_value`）、resvg 0.45.1、zune-jpeg、gif、png、roxmltree、svgtypes。
- release プロファイルは `opt-level=3`、`lto="fat"`、`codegen-units=1`。開発用に `fast` プロファイル（`lto=false`、`codegen-units=16`、incremental）。
- `vendor/regalloc2` と `vendor/cranelift-codegen` を patch しています。理由は各 `Cargo.toml` のコメントにあり、変数をレジスタに残すこと・小さなループをキャッシュに収めることに関係します。

## 関連ファイル

- `crates/rw-native-engine/src/{engine,compile,project,lazy,hints,inject,scheduler,watch,tick,direct,text,jsmath,gc,render_cpu}.*`
- `crates/rw-native-engine/build.rs`、`Cargo.toml`、`vendor/`
- [native-engine の計測](measurement.md)、[proposals.md](proposals.md)
