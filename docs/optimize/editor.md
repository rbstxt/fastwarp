# エディター UI とメモリの最適化

エディター本体（Rust、egui + wgpu）と、そのステージ更新・ペイント・ブロック配置・アセット一覧の最適化です。根拠は `crates/rw-blocks/src/layout.rs`・`render.rs`、`crates/rw-gui/src/asset_list.rs`、`crates/rw-paint/src/*`、`crates/rw-stage-render/src/{batch,renderer,drawable}.rs`、`web/rust-stage-bridge.js` です。起動まわりは [web-startup.md](web-startup.md) を参照してください。

## ブロック配置・描画（`rw-blocks`）

- **チャンク**: 1 スクリプトのブロックを `CHUNK_BLOCKS=32` ごとの `Chunk` に分け、各チャンクの `bounds` と `ink` を事前計算します。コメントでは「デフォルトズームで約 1 画面 ≒ 1 チャンク、通常のスクリプトでは毎フレームのチャンク走査はごく小さい」としています。
- **表示チャンクだけ処理**: 描画・テキストラスタライズ・ヒットテストは、ビューポートと交差するチャンクだけを対象にします（`visible_chunks`、`build_chunks`）。
- **`SolidBatch`**: ブロックの図形（枠、ソケット、区切り、ドロップダウン、行列、矢印など）をワールド座標の頂点・インデックスにまとめます。
  - `chunk_geometry` / `chunk_complete` / `chunk_revision` / `chunk_indices` を持ち、保持しているチャンクの位置を安定させます。ウィンドウ外のチャンクは他の位置を動かさずに破棄し、コンパクションは空き範囲の再利用です。
  - 変更は `SolidChange`（`Appended` / `Translated` / `Rewritten`）としてログし、`revision` / `full_revision` を進めます。`PathFills=Arc<[(Range<usize>, Color32)]>` により塗り分けを頂点単位で保持します。
  - `continue_from` はレイアウト差し替え時に既存バッチの revision を引き継ぎ、`Arc` の lineage で GPU 側バッファと対応付けます。`take_solid_allocation` / `restore_solid_allocation` は頂点・インデックス配列の容量を再利用します。
  - ズームのバケット変更では、ポートやチャンク境界が変わらないため形状を使い回します。
- **テキスト (`TextScene`)**: チャンクごとの run 範囲と block 範囲を事前計算します。`translate_script` によるスクリプト移動は差分ログ（`translated_scripts`）にし、GPU テキスト頂点を部分的に更新します（サブピクセルでラスタ位相が変わるときだけバッチを再構築）。
- **先読み**: ウィンドウの余白部分のチャンクを `COVER_PREFETCH_BLOCKS=32` 予算でフレームごとに少しずつ焼きます。`bake_chunk_blocks` は表示中の一部ブロックだけを部分ベイクすることもでき、大きなジャンプ後も全チャンクを待たずに描けます。
- **共有**: レイアウト結果の `Measure` / text を `Arc` で共有し、使い回します。

## GPU バッファの部分更新（`rw-blocks/src/render.rs`）

- ソリッド形状の GPU バッファは layout lineage ごとにキャッシュし、容量を段階的に増やします。通常フレームは `SolidChange` のログを再生して、`Appended` は追加範囲だけ、`Translated` はスクリプトの頂点範囲だけを `queue.write_buffer` で更新します。`Rewritten` やログが追いつかないときは全量を再送します。
- テキストも同様に `Arc` のポインタとスロットをキーにしたキャッシュを持ち、`translated_scripts` の差分を GPU 頂点へ適用します。チャンク単位の revision でテキストを再生成する範囲を絞ります。
- 描画パスは `visible_ranges` / `solid_ranges` を結合して可視チャンク分だけ描きます。

## アセット一覧（`rw-gui/src/asset_list.rs`）

- スクロール状態 `ScrollState` は `ui.data` の一時データに保持し、選択変更やリストへの復帰時だけスクロール位置を調整します。
- `first_visible` / `last_visible` を `scroll.offset` と `stride`（`ITEM_HEIGHT=80.0` + 余白）から計算し、表示中の行だけを描画します。
- サムネイルの先読みは `prefetch_start = first_visible.saturating_sub(2)`、`prefetch_end = (last_visible + 4).min(display_count)` の範囲だけを対象にします。
- `DisplayLayout` を `Arc` にして `ui.data` の一時キャッシュに置き、毎フレーム再計算しません（`display_layout`）。高さの異なる行や区切り、フォルダーにも対応します。
- 起動経路の関連: 未フォーカスのプロジェクトタイトルでは `egui::TextEdit` を作らず、フォーカス時だけ本物の編集欄を作ります（[web-startup.md](web-startup.md)）。

## コスチュームエディター（`rw-paint`）

- **ベクターの部分再利用** (`vector/scene.rs`):
  - アイテムは `Arc<Part>` として保持し、`Part` は `resources: Arc<[Element]>` と投影結果を持ちます。`Part::matches` は再利用できるかを比較します。
  - 前回の描画結果との差分は、先頭からの `Arc::ptr_eq` の一致と末尾からの一致で共通部分を残し、変わった部分だけを作り直します。
  - `ViewportCache` は `usvg::fontdb::Database` を `Arc` で共有し、`projected: HashMap<usize, (Weak<Part>, Arc<Part>)>` に投影済みの `Part` を弱参照付きで保持します。`TextState` はプロジェクトとテキストの状態を `Arc` の同一性で比較します。
  - `Definitions` はグラデーションや `id` 付き要素の参照をまとめ、アイテムごとの `Arc<[Element]>` を共有します。
- **ビットマップ** (`bitmap.rs`): `Bitmap` は `pixels: Arc<RgbaImage>` で、編集していないビットマップの複製は `Arc` の複製だけです。スパン走査で描画・編集します。
- **テキスト計測とラスタライズ** (`text_raster.rs`):
  - テキスト幅のキャッシュ `WIDTHS` は `(フォント, サイズ, 文字列)` をキーにし、Web フォントの状態が変わると破棄します。上限を超えても破棄します。
  - ベクターの `<text>` はシリアライズした要素・フォント状態・ビューポートをキーにした LRU キャッシュ（`CACHE_LIMIT=64`）にラスタライズ結果を保持します。使用順を更新し、溢れたら最も古いものを捨てます。
  - ビットマップテキストは小さなキャッシュ（`LIMIT=8`）を持ち、病的なサイズのラスタ（`MAX_PIXELS=4_000_000` 超）はキャッシュしません。
  - 計測用の scratch canvas を共有し、Web フォント登録は `REGISTERED` マップで重複を避けます。
- **オニオンスキン** (`onion.rs`): レイヤー数とコスチュームが同じなら `refresh_in_place` がテクスチャを保ったままオプションだけ更新します。`opacity` と z 順は描画時に適用し、テクスチャに焼くのは `tint` だけなので、tint が変わったときだけ破棄します。ベクターのラスタサイズは `MAX_SIZE=3000` px を超えないようクランプします。

## ステージ更新のバッチ化（`rw-stage-render`, `web/rust-stage-bridge.js`）

- `crates/rw-stage-render/src/batch.rs` はフラットな `f32` コマンド列を定義します。opcode は `UPDATE_POSITION`(1) から `PEN_STAMP`(13) までで、各コマンドは固定長の `f32` 引数を持ちます。
- Web では `web/rust-stage-bridge.js` の `FlatCommandBuffer`（初期容量 512、必要に応じて倍増）が 1 フレーム分の drawable / pen 変更を 1 つのバッファにため、`apply_flat_commands` を 1 回だけ呼びます。Wasm が未バインドのときは `fallbackRenderer` へ同じコマンドを再生します。
- Rust 側は `apply_flat_commands` が `decode_flat_commands` で `DrawableCommand` に変換し `apply_batch` に渡します。`apply_batch` は変更があった項目だけを処理し、各変更で `dirty = true` を立てます。
- ネイティブの V8 経路（`crates/rw-native-runtime/js/shims.js`）も同じ opcode を共有します。
- `Drawable` は変換・逆変換・回転中心・肌スケール・凸包などのダーティフラグを個別に持ち、必要なものだけ再計算します。
- ネイティブのステージ表示（`crates/rw-app/src/native_host.rs`）は `StageRenderer` の `dirty` が立ったときとリサイズ時だけフレームを描画し、egui のテクスチャへアップロードします。

## 関連ファイル

- `crates/rw-blocks/src/{layout,render,geometry,model}.rs`、`crates/rw-blocks/src/blocks.wgsl`
- `crates/rw-gui/src/asset_list.rs`
- `crates/rw-paint/src/{bitmap,onion,text_raster}.rs`、`crates/rw-paint/src/vector/scene.rs`
- `crates/rw-stage-render/src/{batch,renderer,drawable}.rs`、`web/rust-stage-bridge.js`
- `crates/rw-app/src/native_host.rs`（ネイティブのステージ表示）
