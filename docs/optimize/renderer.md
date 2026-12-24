# WebGL2 レンダラーの最適化

`engine/web/render/` のエンジン用レンダラー（`index.js` ほか）による描画の最適化です。主な根拠は `engine/web/render/index.js`、`cover.js`、`costumes.js`、`silhouette.js`、`hull.js`、`bubbles.js`、`effects.js`、`video.js`、`math.js`、`gl.js` です。以下はコードに書かれた定数と処理を説明したもので、計測値ではありません。

## インスタンシングとシェーダー特化

- `index.js` の主な上限: `FLOATS_PER_LINE=10`、`LINE_CAP_FLOATS=65536`、`MOST_LINES=100000`、`INSTANCE_STRIDE=36`、`INSTANCE_CAPACITY=8192`、`SOLID_STRIDE=16`、`SOLID_CAPACITY=4096`、`TEXTURE_SLOTS=16`、`SHARED_PLACE=256`。
- 1 回の draw で最大 16 テクスチャスロットまでまとめるインスタンシングを行います。使用するグラフィック効果の組み合わせごとにシェーダーを必要なときだけ生成し、単一テクスチャ用の `SINGLE=128` 特化も使います。
- 効果の分類: `MOVING_EFFECTS=6`、`SCATTERING_EFFECTS=24`、`COLOR_EFFECTS=33`、`TINT=256`、`LIMIT=64`、`ALL_FEATURES=127`。
- `KHR_parallel_shader_compile` が使えるときはリンクを非同期に進め、未完了なら全機能版へフォールバックしてフレームを止めません。`MOST_SPLITS=64` を超える場合は全機能版に統合します。
- program / segment / batch の配列はプールして再利用し、`gl.bufferData` は使用分だけアップロードします。WebGL の状態はキャッシュし、同じ設定の重複呼び出しを省きます。
- スプライトの変化検出は `SEEN` というターゲットごとのワード配列で、位置・向き・サイズ・効果・コスチューム・可視・回転スタイル・コスチュームの範囲などを比較します。

## カバー矩形と深度先行描画

- `cover.js` は不透明な部分だけをさっと描くためのカバー矩形を計算します。定数は `SIZE=256`、`CELLS=16`、`MARGIN=2`、`MOST=12`、`INNER=[0.01,0.01,0.99,0.99]`、`GRID=6`、`SOLID_GRID=14`。
- `clearHoles` / `coverPixels` は 1 ピクセルを 1 回だけ走査し、行のビットマスクを持ちます。`mergeCells` がセルを矩形にまとめ、`MOST` を超えるか節約率が低い場合はバウンディングボックス全体にします。
- 単色コスチュームは `onlyColor` / `tintColor` により、シェーダーでの色変換を CPU 側で 1 色に集約できます。
- `findCover` はビットマップなら原寸、SVG なら 256 px 基準で計算します。使用回数 `uses>6` かつ 1 フレーム 1 枚だけ処理し、長い SVG は `MOST_COVER_SVG_LENGTH=65536` を超えるとスキップします。
- `gridCover` は fisheye / whirl 付きのカバーを扱い、`same>=4`。`gridSolid` は `same>=12` の大面積のときだけ使います。`moveBox` は 24 点のパスを再利用します。
- **深度先行（depth pre-pass）**: `solidData` で不透明部分を先に深度のみで描く（`SOLID_FRAG`、`depthMask(false)`）のは、`solidCount>0` かつ描画面積がステージの 3 倍を超えるときだけです。通常は実行しません。`_hides` は `covered` の後に、未証明なら `wanted>8` かつ `examined<1` の条件で `proveSolid` を試します。

## 変化がないときの省略

- `_stillReady`: 位置だけが動いた場合は、既存のアフィン変換と境界を `moveDrawableAffine` で更新して再利用します（`math.js` の `Affine` / `Bounds`）。
- `_unchanged`: `SEEN` ワード比較で全ターゲットが不変なら、`!stale && !penChanged` のときにフレーム描画を丸ごと省きます。
- `_penChanges`: `rt_pen_repeats` とコマンド数から、ペンの再描画が不要かを判断します。
- `isBehind`: GPU fence を 2 個以上使って、GPU が追いついているときは処理を省きます。
- `missingImages`: 未デコードの画像の Promise がある場合は、フレームを保持して解決を待ちます。

## 色・タッチのクエリ

- `_sceneFor` は target・コスチューム・輪郭・ペン読み取り・高品質設定・他ターゲットの変化がなければ、前回の色レイヤーの結果を再利用します。`rt_look_keep` / `rt_look_others` とテーブルを管理し、`_look` の定数は `LOOK_BYTES=112`、`LOOK_COLORS=64`。
- タッチ判定や色取得のためのシーンは必要なときだけ描き、変化がなければキャッシュを返します。

## テクスチャとコスチューム（`costumes.js`）

- **予算**: `TEXTURE_BUDGET = (deviceMemory>=8 ? 512 : 256) MiB`。超過時は最終使用順に削除し、80% まで減らします。アウトライン用に `OUTLINE_ROOM = 8<<20` ピクセル（4 バイト/px）を別枠で確保します。
- **アトラス**: ページは 1024×1024。共有は `SHARED_SIZE=340`、パディング `PAD=2`、パディング用 canvas を最大 8 個キャッシュします。`find` は短辺・長辺のフィットが最良の場所を探し、`split` で断片を整理します。`_paddedSource` はエッジを複製してサンプリングの滲みを防ぎます。大型画像は単独テクスチャにします。
- **遅延**: `lazy` のときは SVG を開くのを遅らせ、`fastViewBox` でサイズとオフセットだけ先に取得します。開くときに正規化とフォントの inline 化を行います。ビットマップは `imageHeader` でデコード前の寸法を読みます。
- **ミップと解像度**: 拡大には `resizeNearest`、ミップはスケールレベル（`INDEX_OFFSET=8`）ごとに variant をキャッシュします。SVG は可視領域だけを `_visibleRegion` でラスタライズします（200k px 未満は全体、1M px 以下かつ予算の半分未満なら全体を優先）。`useNearest` はビットマップ、または 100% 付近で非回転のビットマップで使い、ビットマップ以外は回転・効果なしの 100% のときだけ使います。
- **先読み**: `prepareOutline` は装着中（worn）の衣装を優先して輪郭を先に用意し、予算は `OUTLINE_ROOM`。`prepareNext` はカバー計算や写真 SVG の共有ミップをバックグラウンドで準備します。

## シルエット・凸包・吹き出し

- **シルエット** (`silhouette.js`): `_lazyData` を保持し、必要になったときだけ `unlazy()` で canvas のピクセルを取得します。最近傍・線形のタッチ判定と色取得を提供します。アウトラインは `prepareOutline` が Canvas の描画結果を `getImageData` でシルエットにします（GPU 同期を避けるため）。
- **凸包** (`hull.js`): `WeakMap` でシルエットごとの凸包をキャッシュします。キャッシュキーは `_colorData` と mask / fx。`tightBounds` で吹き出しの位置やエッジ判定に使います。
- **吹き出し** (`bubbles.js`): ターゲットごとに bubble オブジェクト・Canvas・テクスチャを保持し、text / think / スタイルが変わったときだけ `dirty` にして再レイアウト・再描画します。スケールが同じならテクスチャを再利用します。`MAX_SCALE=10`、`LIMIT=255`、`Intl.Segmenter` でグラフェム分割。横位置は画面内に収まる限り反転しません。

## 効果・ビデオ・数値

- **効果** (`effects.js`): `convertEffects` は 7 効果を 1 パスで、展開したコードによりマスクと値へ変換します。`tintColor` は単色コスチューム用の CPU 計算です。`transformPoint` は pixelate / mosaic / whirl / fisheye を CPU で変換し、カバーやクエリに使います。
- **ビデオ** (`video.js`): カメラレイヤーは 480×360 のテクスチャ、ghost 専用シェーダーを持ちます。
- **数学** (`math.js`): `Affine` / `Bounds` を再利用し、`moveDrawableAffine` で位置だけの変化を処理します。
- **SVG** (`svg/*`): `fastViewBox`、SVG 正規化、変換適用を行います。

## 関連ファイル

- `engine/web/render/{index,cover,costumes,silhouette,hull,bubbles,effects,video,math,gl,fonts}.js`
- `engine/web/render/svg/*`（`fast-viewbox.js` ほか）
- `engine/docs/architecture.md`（Renderer 節）
- `engine/web/host/runtime.js`（[host.md](host.md)）
