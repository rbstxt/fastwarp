# ブラウザーホストとスクラッチ VM の橋渡し

`engine/web/host/` の JS ホストと、`web/blood/` の scratch-vm ↔ エンジン間の引き渡しの最適化です。根拠は主に `engine/web/host/{net,loader,runtime,scheduler,audio,player,monitors}.js`、`web/blood/{index,engine,files}.js` です。

## ネットワーク（`net.js`）

- HTML 内で先行実行される前提で、`globalThis.bwNet` を共有します。並列取得は `MAX_FETCHES=128`。画像・コスチュームを優先し、サウンドは画像待ちの間は枠を回しません。
- **停止検知と再試行**: `PATIENCE=5000` ms、`TRIES=4`。500 ms 間隔で監視し、全体の受信が 5 秒止まると `AbortController` で abort して再試行し、パティエンスは倍増します。404（`/app/` 配下のみリトライ対象）と `content-type: text/plain` は即失敗とします。リトライ遅延は `500*(TRIES+1-left)`。
- `readAll` はストリームを読みながら `AssetScanner` に渡し、先頭が `PK`（SB3）ならスキャンを止めます。`AssetScanner` は正規表現で `"assetId"` / `"md5ext"` / `"dataFormat"` を逐次抽出し、最大 10000 件。未完了テキストの末尾 4096 文字を保持して境界をまたぐ一致に対応します。
- `fetchBytes` はサウンドに `priority:'low'` を付けます。
- **エンジン Wasm の並列コンパイル**: `engine()` は `rt.wasm` と `bwc.wasm` を `compileStreaming` で並列にコンパイルし、Promise を共有します。
- **アセットの先行取得**: `makeSource` はアセットの Promise を重複排除して先に投げ、`openSource` は HTML が先に開始したダウンロードを利用します。`begin()` はエンジンと URL のプロジェクト読み込みを先行開始します。
- **Cache Storage**: キャッシュ名は `projects-1`、`modified` 付き URL で保存し、`KEPT=8`。2 MB 未満（`0x2000000` バイト未満）は 3 秒後に保存します。

## プロジェクト読み込み（`loader.js`）

- `compileProject` は `rt` と `bwc` を並列に instantiate し、`rt_init` の後に RNG を初期化。`bwc_parse` → `bwc_size` → `rt_alloc` → `bwc_emit` で作品の Wasm を作り、ホスト import 付きで instantiate します。コンパイルの各段の時間を計測して返します。
- `loadProjectData` は renderer の reset / bind、コスチュームの寸法計算、ターゲットごとの画像・サウンドを `Promise.all` で取得します。サウンドは `result.sounds` として未解決のまま返し、開始を待たせません（headless のみ待つ）。
- `looksAtPictures` は正規表現（touching 系・if on edge・video motion）と 64 MB 超の判定で「絵を読む作品」を判定します。
- `loadChecked` は先頭が `"targets"` の JSON なら全体の `checkProject` を省き、失敗時だけ検証します。SB3 の ZIP は `readSB3` で分解し、アセットを zip 内・外で解決します。
- `loadProject` は `openSource` と `engine()` を並列に実行します。

## 値の読み書きとターゲット管理（`runtime.js`, `scheduler.js`）

- `takeOut` / `putIn` は配列末尾から 100 要素以内なら `splice` せずシフトコピーで済ませます。
- `planCache` は broadcast 引数の hat 検索をキャッシュします（512 件上限）。
- `_pointers` / `layerOrder` を共有し、`layersChanged()` で renderer の look キャッシュも無効化します。コスチュームの寸法は全到着後に JS ミラーを更新します。リストの容量は limit に合わせてクランプします。
- IO 設定は値が変わったときだけ書き込みます。
- **スケジューラ**: thread は Wasm メモリに常駐し、スクリプトごとの place を再利用します（`S_BYTES=88`、`KNOWN=256`、`T_BYTES=64`、テーブル初期 64）。place のフレームは `rt_root_add` で GC のルートに登録します。`Place` / `Thread` の JS ラッパーは必要なときだけ生成します。`S_*` / `T_*` 定数は `rt.blood` と一致させます。
- `WARP_TIME=500` ms、`IO_BUDGET=104` / `IO_GIVEN=105` で経過を追い、スレッドはネイティブループで連続実行します。実行中のコンパイル済みコードは `rt_send` / `rt_busy` / `rt_sweep` / `rt_pass` / `rt_tick` を直接呼びます。
- hat は `RESTARTS` で処理し、エッジ hat は実行前に評価します。pass はテーブル変更に追従し、JS 実行のフォールバック経路もあります。終了した thread の通知リスト、メッセージ受信者の計画、予算の会計も持ちます。
- **ステップ順序**（`_step`）: sweep → IO 更新 → video → promises → touching / greater の hat → 必要なら描画要求 → scheduler → extensions → GC 解放 → monitors → `drawFrame` → `rt.rt_gc_maybe()`。
- **描画要求**: `needsDraw` は dirty・ターゲット・ペンに変化がなければ false。`drawFrame` は `missingImages` の Promise が解決するまでフレームを保持します。`syncVisualRedraw` はペンコマンドと `Target.dirty`、speaker の可視変化から再描画を判断し、吹き出しの表示状態も追跡します。`flushPenForReadback` は GPU バックの読み取り前にペンコマンドを確定します。
- 待機ハンドルは `first` / `rest` / promise を区別し、`rt_gc_maybe` の前に到達不能なものを解放します。`abounce` / `touching` は renderer の bounds / touch API を使います。ask はキューで管理します。

## 音声（`audio.js`）

- `AudioContext` の生成と再開は `begin()` まで遅延します（ページを止めうるため、他が済んでから）。
- `decodeBuffer` は WebAudio を先に試し、`bytes.slice()` で破壊的デコードから原本を守ります。失敗時は ADPCM WAV の自前デコーダを使い、headless ではメタデータの duration で代用します。
- `expectSound` は未着でもメタデータ長で無音再生を可能にし、到着後に decode して再生中の player へ接続します。`pan` は stereo 経路をバイパスできます。

## プレイヤーとモニター（`player.js`, `monitors.js`）

- プロジェクト差し替え時は旧プロジェクトを先に破棄します。`renderer.lazy = !headless`。
- `openCostumes` は `requestIdleCallback` で開き、開始前は一度に 16 枚、開始後は 1 枚ずつ。`needed=looksAtPictures` のときは全 open を待ちます。`prepareCostumes` も idle で `prepareNext` / `prepareOutline` を実行します。
- `fitStage` は表示 CSS サイズに canvas を合わせ、ベクターの解像度を保ちます。描画は `deferDraw` / 補間に対応します。`audio.begin()` は最初の描画後に `requestAnimationFrame` + `setTimeout` で呼びます。
- 古い load は `SUPERSEDED` で破棄し、renderer / audio / runtime を dispose します。入力設定と `ResizeObserver` があります。
- `monitors.js` はモニターを Wasm メモリから直接読み、リストは最大 200,000 件のうち表示中の行だけを読みます（`ROW_HEIGHT=16`）。

## scratch-vm との橋渡し（`web/blood/index.js`）

- 緑の旗で現在のプロジェクトをコンパイルし、別 canvas に描画します。結果は編集のために scratch-vm へ書き戻します（スプライトペインへは 100 ms ごと、保存や編集の開始前には全量）。scratch-vm 自体は、未対応ブロック・設定でコンパイラ無効・`?engine=vm` のときにプロジェクトを実行します。
- **1 本のコンパイルキュー**: `prepare()` / `compile()` は `queue` で直列化し、最新の要求（`state()` = `revision`/`drift`）だけを採用します。作業中にプロジェクトが変わったら結果を捨てて棄却します。
- コンパイル前に `original.toJSON(undefined, {allowOptimization: false})` でプロジェクト JSON を作り、アセットは名前で引くマップ（`assetsByName`）とパッケージ内アセットから取得します。`looksAtPictures` が真なら `renderer.eagerSvg=true` にします。
- `renderer` は共有し、`lazy=true` で作成。`setHQ`、`resize`、`setStageSize` を scratch-vm 側の変更に追従させます。コンパイル後のコスチュームは `openCostumes` が idle で開きます。
- `twin.deferDraw`、`stale` 管理、ペン転送と画像取得、`precompile` の委譲、`isBehind` 連携、`runtime._renderInterpolatedPositions` の差し替え、renderer メソッドのラップを行います。スクリプトが絵を読む場合（`needsPictures`）は全コスチュームの open を待ってから開始します。
- `web/blood/files.js` が `globalThis` に `BW_RT` / `BW_BWC` / `BW_MUSIC` / `BW_FONTS` を設定し、`web/blood/engine.js` がエンジンのモジュールを再エクスポートします。エンジンのモジュールは動的 import（`retryImport`）で遅延読み込みします。

## 関連ファイル

- `engine/web/host/{net,loader,runtime,scheduler,audio,player,monitors,input,interpolate}.js`
- `web/blood/{index,engine,files}.js`
- `engine/web/render/*`（[renderer.md](renderer.md)）
- `engine/docs/architecture.md`（Scheduler・Loading 節）
- `docs/perf.md`（読み込み経路の設計と過去計測）
