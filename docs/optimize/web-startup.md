# Web の起動・読み込みの最適化

ブラウザーでページを開いてからエディターが操作可能になり、プロジェクトが動き出すまでの最適化です。一次資料は `docs/perf.md`（英語、実測値と出典リンク付き）と `web/` 以下のコードです。ここに載せる数値は、特に断りのない限り `docs/perf.md` に記録された**過去の計測結果**であり、条件と実行リンクを添えています。

## 1. HTML シェルとスプラッシュ

- `web/index.html` はバンドルより先に TurboWarp のアクセント色のスプラッシュを静的 HTML/CSS で描くため、First Contentful Paint (FCP) はエディターの canvas ではなくシェルになる。Chromium はスピナーだけを contentful と数えないため、FastWarp の wordmark を表示する。
- `web/main.js` は egui の最初のパスが終わった時点で同期的にスプラッシュを外す（`window.__rustwarpStartupMark`）。スプラッシュの下にエディターが一瞬見えるフレームを作らない。計測用の `?perf=1` マークはそのまま。`?pixeltest=1` では撮影ツール用に無効化する。
- **実測（`docs/perf.md`、実行 [46200016319](https://github.com/rbstxt/rustwarp/actions/runs/46200016319)、Ubuntu、Playwright Chromium 159 + SwiftShader WebGPU、1280×720 CSS px、DPR 1、`en-US`、8 組の交互 cold/warm）**
  - コールド FCP: 336.0 ms（比較: 同時実行の本番ビルド 1378.0 ms）
  - ウォーム FCP: 53.7 ms（比較 737.6 ms）
  - FCP はシェルの描画であり、Editor Ready はランナーのばらつきの範囲内で変わらないと記録されている。

## 2. Wasm の早期取得と直接ストリーミング

- `web/index.html` のインラインスクリプトが、`rw_app_bg.wasm` を `fetch(wasmUrl, {priority: 'high'})` で開始する。遅延バンドルより後ろに並ばせないため。結果の Response は `window.__rustwarpWasmSource` に渡し、`web/early-preload.js` / `web/wasm-startup.js` が `WebAssembly.instantiateStreaming` へそのまま渡す。
  - 元の HTTP Response を渡すことで、ブラウザーがコンパイル済みコードを URL と関連付けてキャッシュできる（`docs/perf.md`）。
  - コメントに「明示的な priority がないと Chromium が遅延バンドルの後ろにスケジューリングし、レスポンスヘッダーが約 400 ms 遅れることがある（`docs/perf.md` §9）」とある。
- `web/early-preload.js` は `?perf=1` の計測モード（`wasm=raw-early` / `compile-early` など）で `performance.mark` を追加するが、通常は早期取得した Response を使う。
- `web/_headers` はコンテンツハッシュ付き `.wasm` を immutable にする。`web/sw.js` は `.wasm` を Cache Storage ではなくブラウザーの HTTP キャッシュに残す。ブラウザーが HTTP レスポンスと一緒にコンパイル済みコードのキャッシュを保持できるようにするため。
- **実測（`docs/perf.md`、実行 [46141864184](https://github.com/rbstxt/rustwarp/actions/runs/46141864184)、`4bb43ab`、ループバック、Brotli quality 3、Chromium 159、1280×720、DPR 1、`en-US`、オンディスクの新規プロファイル、5 組）**
  - 早期取得＋直接ストリーミング＋プロジェクト読み込みの重ね合わせ: **コールド 772.8 ms / ウォーム 311.0 ms**
  - 早期コンパイル: 855.3 / 321.4 ms、従来の JavaScript-gzip 経路: 854.7 / 301.6 ms
  - ウォーム再読み込み 5/5 で `v8.wasm.moduleCacheHit` が報告され、Wasm バイトはネットワークを流れなかった。
  - Playwright のオフ・ザ・レコードのコンテキストは Chromium の生成コードキャッシュを飛ばすため、コールド/ウォーム比較はオンディスクのプロファイルで行う。

## 3. エンジンの早期プリコンパイル

- エディターの起動時、`blood` チャンク（`rt.wasm`、`bwc.wasm`、約 297 KiB）を早期プロジェクトインストールの約 50 ms 後に取得開始する。UI の Wasm がまだダウンロード中でも、ラインの先頭を取れるようにする（`docs/perf.md`）。
- プロジェクトインストール後の 50 ms 待ちは `web/host.js` の `precompileTimer = setTimeout(..., 50)`。プロジェクトが現在のもので、緑の旗が押されておらずスレッドが動いていないときだけ `vm.runtime.precompile()` を呼ぶ。読み込み直しや旗の開始時にはタイマーを消す。
- エンジンのプリコンパイルを UI Wasm の準備後まで遅らせる実験（`startup-speed.yml`、プレイヤーページ、5 組、追加レイテンシー 100 ms、13.4 Mbps、CPU 4 倍）では、最初のアプリフレームと操作可能は 5901.3 → 5798.8 ms（−1.7%）と少し速くなったが、プロジェクト開始は 6007.5 → 6191.0 ms（+3.1%）、プロジェクト実行中は 6011.4 → 6257.2 ms（+4.1%）、緑の旗クリック→実行は 270.8 → 458.3 ms（+69%）と悪化した。そのため早期プリコンパイルを維持している。

## 4. Service Worker とキャッシュ

`web/sw.js` の方針:

- **HTML アプリシェル**: Stale-While-Revalidate。キーは origin + pathname のみ（`?perf=1` などのクエリやハッシュを含めない）。これでどのルートでも同じキャッシュに当たる。キャッシュの古さが `SHELL_MAX_AGE_MS = 60_000` ms を超えたらネットワークを先に取得する（キャッシュはフォールバック）。デプロイ後に古いバンドルハッシュを指すページが固定され続けないため。
- **コンテンツハッシュ付きバンドル（JS/CSS/画像/フォント/WASM など）**: Cache-First。`HASHED_ASSET_RE` に一致。
- **`.wasm`**: HTTP キャッシュに任せる（上記のコンパイル済みコードキャッシュのため）。
- **`install` でプリキャッシュしない**: 初回訪問時は Wasm のダウンロード中であり、追加の HTML リクエストが帯域を競合するだけなので、ページが操作可能になってからキャッシュを温める。
- **ウォームアップ**: ページが Editor Ready 後に `rustwarp-warm` メッセージで shell と `<script>` の URL を報告する。ワーカーは最大 `SHELL_WARM_LIMIT = 24` 件を取得してキャッシュに入れる。初回のクリティカルパスには載せない。クエリ付き URL やリトライ用 URL は対象外。
- **Scratch の MD5 アセット**: `https://assets.scratch.mit.edu/internalapi/asset/<md5ext>/get/` を共有キャッシュ `rustwarp-md5-assets-v1` で Cache-First。`web/early-preload.js` と `scratch-storage` も同じキャッシュを使う。
- **デプロイ不整合の修復**: `index.html` のインラインの復旧スクリプトが、クリティカルなスクリプトの読み込み失敗を検知して 2 秒 / 4 秒 / 8 秒でリトライ（`/fastwarp-asset-retry/<token>/...` でキャッシュを回避）。1 回目は `sessionStorage` の印付きで `fastwarp-shell-refresh` を付けて再読み込みし、古いシェルが残っている場合はネットワークのシェルを取り直す。ワーカー側の `retriedAssetUrl` / `fetchRetriedAsset` もリトライ時に HTML が返ってきた場合に備える。

## 5. プロジェクト読み込み

### 5.1 先行取得（`web/early-preload.js`）

- `web/routing.js` の `resolveRoute` を共有し、`/123/editor`、`/123`、`#123`、`?project_url=`、`?token=` などを解釈。
- バンドルと Wasm の読み込み前から、プロジェクトのトークン・`project.json` / `.sb3` の取得を開始する。
- `project.json` から MD5 ファイル名を重複排除して抽出し、**最初に見えるコスチューム → 残りのコスチューム → 音**の順に優先付けして並列取得（同時 32）。Cache Storage `rustwarp-md5-assets-v1` を使い、再訪時はネットワーク往復なしで返す。
- `window.__rustwarpPreload` を公開し、`web/main.js` が `scratch-storage` に helper を登録する。取得済みのアセットは `storage.createAsset` に渡し、未取得のものはキャッシュへ入れる。

### 5.2 1 回だけ読む SB3 ローダー（`web/fast-sb3.js`）

- 中央ディレクトリを 1 回走査するゼロコピーの ZIP 中央ディレクトリパーサ。重複エントリの検査で各エントリのローカルヘッダーオフセットを保持し、`project.json` の展開と JSON パースは 1 回だけ。同じアーカイブラッパーとパース済みオブジェクトをブロック走査、拡張の事前確認、`vm.deserializeProject` に渡す（`docs/perf.md`）。
- 展開には Chromium のネイティブ `DecompressionStream('deflate-raw')` を使い、ファイル名の重複排除と `scratch-parser` / `sb3fix` の検証を組み合わせる。
- SB1/SB2、JSON 単体、Zip64、非標準の入力は従来の `vm.loadProject` にフォールバックする。
- プロジェクトページでは、`web/early-preload.js` が取得した `ArrayBuffer` を `web/preload-handoff.js` 経由でそのまま渡す。合成 Response の往復やスライスコピーをせず、JSON は `web/sb3-json.js` の同じ前処理で 1 回だけデコード・パースする。
- プロジェクトページは `scratch-vm` 本来の読み込み経路をブロック走査全体に使う。実在の作品（例: #60917032）には、スプライト間でシリアライズ済みブロックがレコードを共有しており、ワークスペース側のガードがそのスプライトを開くときに拒否するケースがあるため。

### 5.3 SVG と画像

- `scratch-render` のプレビューは、プロジェクトインストール中に隠れているコスチュームを先回りでハイドレートしない。最初の描画が表示するコスチュームを必要時にハイドレートする。
- インストール直後のプロジェクトのエンジンコンパイルが落ち着き、緑の旗の開始がコンパイルを待っていないとき、隠れたコスチュームの背景ハイドレーションを表示優先順で再開する（SVG パースがメインスレッドでコンパイル・旗・`openAll` と競合しないように）。
- `engine/web/render/svg/fast-viewbox.js` は、完全なルート `viewBox` があればパースせずに SVG コスチュームのサイズを読む。描画は初回に開いたときにパース・正規化・シリアライズする。スクリプトが画像を読む作品（`looksAtPictures`、開始前に全コスチュームを開く）では、緑の旗がパースを待たないよう従来どおり先に開く。
- `web/fast-svg-skin.js` は単一の `<image>` を包むだけの SVG を、`DOMParser` / `XMLSerializer` を使わず軽量な正規化で処理する fast path を持つ。フォントを含む SVG は `render-fonts.load()` を待ってからシリアライズする。
- `web/main.js` の遅延サウンド: サウンドのバイト列は初回再生まで参照だけ持ち、`scratch-audio` がデコード前にコピーする。読み込み時にコピーしない（`docs/perf.md`）。`deferAudioDecode` で SoundPlayer の生成自体も遅らせ、同じキャッシュキーのデコード済みバッファを再利用する。

### 5.4 プレイヤー経路の省略

- `updateToolbox` はエディターでのみ実行する。プレイヤー、フルスクリーン、埋め込みのドキュメントはツールボックス XML とブロック定義テーブルを構築・送信しない。エディターはワークスペースを出力するときに両方を受け取る（`docs/perf.md`）。
- プレイヤー経路では、コスチュームタブを開けないため、`web/main.js` の 2.5 秒のアイドル時のコスチューム TTF 先読みを省略する。

## 6. フォントとロケール

- **組み込みコスチュームフォント 7 書体**: エディター Wasm にはリンクせず、Costumes タブが最初に必要としたとき、または Editor Ready から 2.5 秒後のアイドルフォールバックで取得・登録する（`web/external-assets.js`、`web/main.js`）。`?pixeltest=1` では先読みする。
- **ロケールパック**: wasm32 では英語テーブルだけを埋め込み、英語以外のロケールは `static/i18n/<slug>.rwi18n` として 1 ファイルで読み込む（`web/external-assets.js`）。英語セッションはロケールパックをダウンロードしない。パックは `.wasm` と並行して取得し、初期ロケールのタイムアウトは 5000 ms。地域フォールバック（`zh-tw` → `zh-cn` など）は `rw-i18n` と `external-assets.js` で一致させている。
- **SVGSkin 用組み込みフォント**: npm の `scratch-render-fonts` は 7 書体の woff2 を base64 で `main.js` に 556 KB 埋め込んでいた。`web/render-fonts.js` が webpack の alias で差し替え、フォントを遅延チャンク `render-fonts.<hash>.js`（immutable キャッシュ）に置く。`web/fast-svg-skin.js` は `font-family` 属性を含む SVG をシリアライズするときだけチャンクを待つ。
  - **実測（`docs/perf.md`）**: `main` 圧縮後 1125.7 → 715.5 KiB、コールド転送 7184.3 → 6774.3 KiB（Brotli-3 ループバックヘッダー、実行 [51425822765](https://github.com/rbstxt/fastwarp/actions/runs/51425822765)、`dbca073c` → `fe3a3839`、追加レイテンシー 100 ms、13.4 Mbps、CPU 4 倍、5 組）
    - ホームページ操作可能: 6037.9 → 5918.2 ms（−2.0%）
    - プレイヤー操作可能: 6204.3 → 5842.5 ms（−5.8%）
    - 緑の旗後のプロジェクト実行: 6390.3 → 6117.4 ms（−4.3%）
- **インストール済みフォント**: コスチュームエディターが表示されているときだけ再描画を要求する。
- **計測**: `?perf=1` で `web/main.js` が起動マークと `console.table` の要約を出す。`?perf=1&split=1` はコンパイルとインスタンス化を分けて計測する。

## 7. エディター起動を軽くする工夫

- **フォーカスされていないプロジェクトタイトル**: メニューバーのタイトル欄を初回フレームで `egui::TextEdit` として構築すると、見えない galley のために egui のフォントアトラスが作られてしまう。未フォーカス時はフィールドの ID でヒットテストだけを行い、フォーカスされたときだけ本物のエディターを構築する（`docs/perf.md`）。
- **Canvas テキストスタックの事前ウォーム**: `web/main.js` が最初の egui パス前に `setTimeout(..., 0)` で Canvas2D のテキスト描画・計測スタックを慣らす。コードのコメントでは、メニューバーなどの初回テキスト描画で 2D コンテキスト生成・CSS フォント解決・グリフのラスタライズに一度だけ約 90 ms かかることへの対策として説明されている（詳細は `docs/perf.md` の `first-pass-menu-bar` を参照）。
- **最初の egui パスで 1 ピクセルクリア**: GPU デバイス生成をパスの後ではなくパスと重ねて行う。
- **WebGPU を維持**: WebGL2（wgpu の GL バックエンド）を試すとウォーム時の present 時間は短くなったが、初期化が同期化してコールドの Editor Ready が TurboWarp より悪化し、エディター層が WebGL2 に依存するようになったため元に戻した（`docs/perf.md`）。
- **アドオン設定専用のエントリーポイント**: `/addons` は必要な JS と Wasm だけを配信し、マニフェストの詳細は要求に応じて読み、表示中のカードだけをレイアウトする（`web/addons-entry.js`、`crates/rw-addons`）。CI 計測（`docs/perf.md`、実行 [46205530318](https://github.com/rbstxt/rustwarp/actions/runs/46205530318)、`3d23446` 対 `516e47a`、ループバック、SwiftShader、5 コールド、1280×720、DPR 1、ライト、`en-US`）では初回描画 292.9 → 112.0 ms、最初の設定トグル 597.5 → 376.6 ms。スクロールのフレーム時間 p95 はソフトウェア GPU ランナーでは変わらなかったと記録されている。
- **ライブラリとアセット一覧**: 表示中の行だけをレイアウト・デコードし、近くのサムネイルを先読みする。ライブラリは高さの違う行と区切りを扱う。遅延サムネイル処理は egui パスから分離して追跡する（`docs/perf.md`、`crates/rw-gui/src/asset_list.rs` の `first_visible..last_visible` と `prefetch_start..prefetch_end` 参照）。

## 8. 関連ファイル

- `web/index.html`, `web/main.js`, `web/wasm-startup.js`, `web/early-preload.js`, `web/preload-handoff.js`, `web/fast-sb3.js`, `web/sb3-json.js`, `web/routing.js`, `web/sw.js`, `web/_headers`
- `web/external-assets.js`, `web/render-fonts.js`, `web/render-fonts-data.js`, `web/fast-svg-skin.js`, `web/i18n.js`, `web/load-gate.js`
- `engine/web/render/svg/fast-viewbox.js`, `web/host.js`
- `docs/perf.md`（一次資料）, `docs/architecture.md`
