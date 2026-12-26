# エンジンランタイムの最適化

`engine/rt/rt.blood`（約 5560 行）が提供する、値・文字列・リスト・数学・ペン・GC・スケジューラ支援の実装です。契約は [engine/docs/architecture.md](../../engine/docs/architecture.md)、実装は `engine/rt/rt.blood` を根拠にしています。数値・定数はコードから転記しています。

## メモリ配置と値表現

- `rt.blood` 先頭の固定配置:
  - `CTRL=1024`、`IO=2048`、`CMD=2560`、`DRAWN=2624`、`ANY_DIRTY=2604`、`SCRATCH_TEXT=4096`、`SCRATCH_NUM=4480`。
- 値は NaN ボクシングです。タグは `TAG_BOOL=0xfff9_0000_0000_0000`、`TAG_STR=0xfffa_0000_0000_0000`、`LOW32=0xffff_ffff`。数値はそのままの浮動小数点、真偽値・文字列・リストなどはタグ付き 64 ビット値で表します。
- 文字列ヘッダは +4 に数値キャッシュを持ちます。下位 8 ビットは 0=未知、1=数値、2=NaN、3=自身の表示、4=別表記。フラグは `STR_EXT=0x100`、`STR_CMP=0x200`、`STR_CMP_NAN=0x400`、`STR_LOWER=0x800`、`STR_LOWER_FULL=0x1000`、`STR_ASCII=0x2000`、`STR_UNDEF=0x4000`、`STR_KEEP=0xffffff00`。
- リストのフラグは `ALLNUM=1`、`STATIC=2`（前方ギャップは上位ビット）。ヘッダは data / len / cap / flags を持ちます。
- 制御ワードは `C_INIT=0` から `C_SCHED=216` まで。主なものに `C_RNG=40`、`C_ROOTS=60`、`C_LISTROOTS=64`、`C_CHUNKS=72`、`C_FREE_CHUNKS=76`、`C_PAGES=84`、`C_ONES=88`、`C_COLORS=92`、`C_OWN=140`、`C_LETTER=144`、`C_LETTER_TEXT=152`、`C_LETTER_MADE=160`、`C_LETTER_SET=168`、`C_CHUNK_SIZE=172`、`C_LAST=184`、`C_SPELLED=120` があります。
- 定数: `CLASSES=1280`、`CHUNK_SIZE=4194304`（4 MiB）、`GC_MIN=8388608`（8 MiB）。

## アロケータ

- 汎用の小ブロックは 4 サイズクラス（2 の累乗）の固定ブロックアロケータで、16 バイトのヘッダを付け O(1) で確保・解放します（`grab` / `block_alloc` / `fixed_alloc_inner` / `fixed_free_inner`）。
- 文字列は 64 KiB ページのチャンクに確保します。ページごとに領域 1/2 の使用量を記録し、フレーム間 GC では生きている文字列を新しいチャンクへコピーします。フレーム内は単純に伸ばすだけです（`rt_chunks` ほか）。

## 数値と文字列の生成

- **数値→文字列**: `number_string` は `numbers.c` 相当の Schubfach / fast_float アルゴリズムと `js_number_units` を使い、JavaScript / Scratch の数値表記に合わせます。
- **文字列→数値**: `parse_js_string_num` は 16 進・2 進・8 進、空白、`Infinity` などを JavaScript 準拠で処理します。`value_num` / `value_num_nan` / `rt_num` / `rt_num_nan` / `string_num` が変換します。
- **正準化**: `rt_canon` は `C_SPELLED` が指す表（2048 スロット、16 バイトのハッシュ）で、同じ数値を表す文字列（例 `"01"` と `"1"`）を共有します。
- **真偽値**: `rt_bool`。
- **連結**: `rt_join_own` は既存の文字列見出しを再利用し、延伸バッファを使います。数値 1 個の連結は 32 ユニット分の余裕を確認して `number_units` を直接書き込みます。
- **結合の一般経路**: `grown` / `join_inner` / `join_texts` は前後に余白を持たせた共有成長バッファを使います。`rt_join`、`rt_join_own`、共通の 3 葉形状を 1 回の確保で連結する `rt_join5` があります。`long_or_ext` / `as_text` は長い文字列や拡張文字列の扱いです。

## 文字列比較・検索

- `rt_eq` / `rt_lt` / `rt_gt` が比較の入口です。`cached_cmp_kind` は `STR_CMP` / `STR_CMP_NAN` を文字列ヘッダに永続キャッシュし、数値比較できるかどうかを再利用します。`rough_num`、`order_text`、`string_equal_fold` も補助します。
- **大文字小文字を無視した比較**: `lower_kind` / `lower_kind_scan` が `STR_LOWER` キャッシュ（`STR_ASCII` / `STR_LOWER_FULL` 判定）を管理します。`lower_ascii_word` は 4 UTF-16 ユニットを 1 語として SWAR で小文字化し、`lower_compare_units` / `lower_compare_mixed` で比較します。`lower_copy_data` は Final_Sigma などを含む完全な JavaScript lowercase が必要なときだけ使います。Unicode テーブルは `CASED_COUNT=163`、`IGN_COUNT=468`。
- **1 文字操作**: `rt_letter_is`、`rt_letter_cmp`、`rt_letter`、`rt_letter_32`、`rt_length`、`rt_has_letter`。`remember_letter` は `C_LETTER` / `C_LETTER_TEXT` / `C_LETTER_MADE` / `C_LETTER_SET` に 1 文字文字列をキャッシュします。
- **検索**: `find_unit` は 4 ユニットずつ ASCII 小文字比較、`swar_has_unit` も利用します。`rt_contains` は `contains_full` / `contains_ascii` を持ち、SIMD `simd<i16, 8>` で 8 位置を一括比較し、先頭・末尾一致のフィルタを併用します。`rt_has_letter` も 8 ユニットずつ SIMD で調べます。

## リスト

- `rt_list_get` / `push` / `insert` / `replace` / `delete` / `insert_delete` / `delete_insert` / `clear` / `find` / `has` / `string` / `copy`。
- 前方にギャップを持ち、`list_gap` フラグで管理します（`list_set_start` / `list_reset`）。`list_grow_inner` はキューとして前方から詰め、先頭への追加コストを抑えます。
- 要素の移動は `list_copy_fwd` / `list_copy_bwd` を使います。2 KiB 以上（`LIST_BULK_WORDS=256` 語）は `bwrt_memmove`、それ未満は SIMD の 4×i32 ループです。
- `rt_list_insert` / `delete` は `list_shift` で 2 位置の間だけを移動します。隣接する insert / delete は `rt_list_insert_delete` / `rt_list_delete_insert` にまとめられます。
- `rt_list_find` / `rt_list_has` は `ALLNUM` リストの数値比較を `simd<f64, 2>` で 4 組一括して行います。
- `list_index` は Scratch の `cast.toListIndex` 準拠、`list_limit` は `IO+104`（既定 200000、`0xffffffff` で無制限）。
- 長い数値リストの文字列化は一時チャンクを使います（`LIST_STRING_CHUNK=16384`、`LIST_STRING_UNITS=8184`）。
- ループ内では `ALLNUM` フラグ（`cache.blood` の `list_flags`）を事前に読み、要素型の判定を省きます。

## 数学・数値関数

- `rt_fix10` は Scratch の 10 桁丸め用で、`FIX_LIMBS=5632`、`FIX_DIGITS=5664` の作業領域を使います。`rt_mod` / `rt_round` も Scratch / JavaScript 準拠です。
- `rt_sin` / `rt_cos` / `rt_tan` は Scratch の 10 桁丸めを適用し、fdlibm 互換カーネルで計算します。倍精度の補助に `dd_add_at` / `dd_mul_at` / `fma_ieee`（`DD_ADD=4608` ほか）を実装しています。
- 乱数は `rt_random`（`C_RNG=40`）。

## ペンコマンドバッファ

- 3 種類のコマンドバッファを `CMD` に持ちます。kind 0 は 40 バイトで初期 1024、kind 1 は 64 バイトで初期 64、kind 2 は 12 バイトで初期 128。`cmd_grow_inner` / `cmd_ensure` / `cmd_add_run` が伸長と連続コマンドのまとめを行います。
- `rt_cmd` はコマンドを追加し、`rt_cmd_reset` は消去コマンドを `rt_pen_repeats` 用に退避します。`rt_pen_repeats` は待機中のペンコマンドが消去して描くだけかを `same_bytes` で判定し、再描画の省略に使います。
- コマンドの発行は `rt_pen_clear`、`rt_pen_color`、`rt_pen_param`、`rt_pen_param_change`、`rt_pen_size`、`rt_pen_size_change`、`rt_pen_down`、`rt_pen_up`、`rt_pen_stamp`、`emit_pen_line`。
- 色変換は HSV / RGB キャッシュ（`C_COLORS=92`、関連 `T_PEN=240`、`PEN_STALE=0xffffffff`、`T_PEN_SET=256`、`PEN_SET_MARK=0xa1000000`）と `update_pen_color` / `pen_rgb` / `pen_hsv` / `pen_hsv_from_rgb` / `parse_hex_color_units` で同じ値の再計算を避けます。

## ターゲットのキャッシュ

- ターゲット構造体の +200 にプライベートキャッシュ（有効フラグ、中心オフセット x/y、半幅・半高さ x/y）を持ち、`target_invalidate` / `target_compute_cache` で管理します。`rt_goto` / `rt_goto_forced` / `mark_dirty` / `fenced_position` が使います。
- 向き・回転は `LOOK_SIZE=112`、`NO_MASK=0xffffffff`、`rt_look_keep` などのヘルパーで計算します。`rt_touching_color` は前回の色をキャッシュします。
- 監視は `rt_saw` などで行います。

## スケジューラ支援と GC

- スケジューラ用の `S_TABLE=0` 以下の `S_*` 定数群と、`rt_pass` / `rt_tick` / `rt_sweep` / `rt_send` / `rt_busy` をエクスポートします。待機スレッドは watch 変数のビットでスキップされます（[host.md](host.md) のスケジューラ節）。
- **GC の起動**: `rt_gc_maybe` は `C_ALLOCATED` が `C_THRESHOLD` を超えたら `gc_collect` を呼びます。しきい値は `live*2` と `GC_MIN=8 MiB` の大きい方です。`rt_chunks` は実行中 GC 用にチャンクサイズを変え、必要な `memory.grow` をホストへ通知します。
- **回収**: `gc_collect` はフレーム間のみで動く移動式コピー GC です。ルートはターゲットからの文字列ワード、リストヘッダ、`C_ROOTS=60` / `C_LISTROOTS=64` など。`ALLNUM` リストは要素をたどりません。チャンクは `C_CHUNKS=72` / `C_FREE_CHUNKS=76` / `C_PAGES=84` で管理します。
- Web のホスト（`engine/web/host/runtime.js`）は `rt_gc_maybe()` を毎ステップ呼び、FastWarp Native は wasmtime のメモリ要求を GC に使います（`crates/rw-native-engine/src/gc.rs`、[native-engine.md](native-engine.md)）。

## 関連ファイル

- `engine/rt/rt.blood`、`engine/rt/bwrt.root`
- `engine/docs/architecture.md`（値・ターゲット・IO・ペンコマンドバッファの契約）
- `engine/tools/rtcc`（ランタイム専用のコンパイル薄化、[build.md](build.md)）
- `engine/tests/rt/{run,lists,insdel}.mjs`（CI の `engine.yml`）
