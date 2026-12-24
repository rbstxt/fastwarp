# ビルド設定とサイズ最適化

Rust / Wasm / Webpack / ネイティブのビルド設定と、出力サイズ・初回転送を抑える工夫です。根拠はルート `Cargo.toml`、`web/build.sh`、`web/webpack.config.cjs`、`web/_headers`、`engine/build.sh`、`engine/tools/rtcc`、`crates/rw-native-engine/{Cargo.toml,build.rs}`、`.github/workflows/build.yml` などです。

## Rust のプロファイル

- ルート `Cargo.toml`:
  - `[profile.dev]`: `opt-level=1`
  - `[profile.dev.package."*"]`: `opt-level=2`（依存クレートを先に最適化）
  - `[profile.release]`: `opt-level=3`、`lto="fat"`、`codegen-units=1`
- `crates/rw-native-engine/Cargo.toml`（独立 workspace）:
  - `[profile.release]`: `opt-level=3`、`lto="fat"`、`codegen-units=1`
  - `[profile.fast]`: `lto=false`、`codegen-units=16`、`incremental=true`（開発・テスト用）

## Web のリリースビルド（`web/build.sh`）

- リリース時は `CARGO_PROFILE_RELEASE_OPT_LEVEL=s` を指定し、`rw-app` の lib と example 2 つ（`rw_addons_page`、`rw_packager_page`）を wasm32 向けにビルドします。
- `RUSTFLAGS` に `-C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext` を追加します。
- デバッグ時は `cargo rustc ... -C strip=debuginfo` で最終成果物の DWARF を落としてから wasm-bindgen に渡します。
- `wasm-bindgen --target web` の後、リリースでは `wasm-opt -O3` に `--enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext` を付けて適用します。各 wasm は `gzip -9`（デバッグは `gzip -1`）で `.wasm.gz` も作ります。
- **`BUILD_SHA` の焼き込み**: ビルド元のコミットを `RUSTWARP_BUILD_SHA` として wasm の `BUILD_SHA` と `pkg/build-sha.txt` に書き込み、CI の `tools/ci/check-build-sha.sh` が `github.sha` と照合します。復元したキャッシュが別コミットの wasm を計測するのを防ぎます。
- **外部アセットの配置** (`stage_external_assets`): 非英語の i18n（gui / blocks / addons）を 12 バイトの LE ヘッダ（各長さ）＋連結の `<slug>.rwi18n` として `dist/static/i18n/` に出す。ペイント用 TTF を `dist/static/fonts/`、packager のロケール JSON を `dist/static/i18n/packager/` に置きます。
- `--watch` は `crates/`、`Cargo.toml`、`Cargo.lock` の `*.rs` / `Cargo.toml` / `Cargo.lock` のチェックサムが変わったら再ビルドします。`--no-pixeltest` は `--no-default-features` を渡します。

## Webpack（`web/webpack.config.cjs`）

- 出力ファイル名は `[name].[contenthash].js` と contenthash 付きで、長期キャッシュを可能にします。
- エントリ／チャンク: `early-preload`、`external-assets`、`addons-prefetch`、`main`、`addons-entry`、`packager-entry` など。`perf=1` のときだけ動く `rustwarp:bundle-start` の `performance.mark` を `BannerPlugin` で `main` などに付けます。
- Wasm は asset/resource として contenthash 付き: `rw_app_bg.[contenthash].wasm.gz`、`rw_addons_page_bg...`、`rw_packager_page_bg...`。
- エンジンの `engine/(dist|web)/*.{wasm,pack,woff2}` は `blood/[name].[contenthash][ext]` として出力します。
- **フォントの遅延化**: `resolve.alias` で `scratch-render-fonts$` を `web/render-fonts.js` に差し替え、556 KB の base64 woff2 を `main` から外して遅延チャンク `render-fonts.<hash>.js` に移します。`?inline` で data URI を作る用途（`web/render-fonts-data.js`）もあります。
- i18n データとペイントフォント、packager ロケールを `static/` 以下へ出力します。`build.sh` の `stage_external_assets` と同じ形式ですが、どちらも出力先 `dist/static/...` に同じファイルを置きます。
- HTML は 6 ページ生成します: `index.html`、`addons.html`、`embed.html`、`editor.html`、`fullscreen.html`、`packager.html`。ページごとに必要なチャンクと Wasm を `HtmlWebpackPlugin` で渡し、Wasm が無ければビルドを失敗させます（`addons.html` はアドオン用の Wasm、`packager.html` は packager 用）。
- `packager/` には別設定（`filename: 'packager/[name].[contenthash].js'`）で出力します。
- `DefinePlugin` で `SCAFFOLDING_BUILD_ID` / `NODE_ENV` などを定義し、`ProvidePlugin` で `Buffer` を供給します。`performance.hints` は無効です。

## キャッシュヘッダとサイズ

- `web/_headers` は content-hash 付きの `.wasm` などを immutable にします。Wasm は Service Worker ではなくブラウザーの HTTP キャッシュとコンパイル済みコードキャッシュに任せます（[web-startup.md](web-startup.md)）。
- CI（`.github/workflows/build.yml`）は `MAX_WASM_BYTES = "26214400"`（25 MiB）を `web/dist/*.wasm` に適用し、超えたら失敗します。背景コメントには Cloudflare Worker の静的アセット 25 MiB 制限が挙げられています。
- `docs/perf.md` の過去計測・実験（現在の保証ではありません）:
  - `rw_app_bg.wasm` は 15.0 MB raw、Brotli quality 3 で約 5.75 MB、ページのコールド転送の 85% を占めた。
  - `opt-level=s` + fat LTO + 1 CGU + `wasm-opt -O3` を採用。`wasm-opt -O3 --gufa-optimizing` は brotli-5 サイズ +0.02% で 50 秒増、`panic=abort` は wasm32 既定で +0.0%、Cargo `opt-level=3` は 15.05 MB → 18.11 MB raw（brotli-5 +10.9%）でダウンロードを遅くするため採用しなかった。
- ビルドした `web/dist` は Cloudflare Workers（リポジトリルートの `wrangler.jsonc`）にデプロイされます（`README.md`、`docs/release.md`）。`web/_headers` はヘッダー規則です。

## エンジン Wasm のビルド（`engine/build.sh`）

- `tools/rtcc` がランタイム（`rt`）専用の `BLOOD_CC` ラッパーです。
  - `@export` 関数の前後で行われる Blood の領域（arena）保存・復元は、rt が生メモリだけで動くため無意味なので、薄い呼び出しに置き換えます。rt が領域に触れていたらビルドを失敗させます。
  - 生ポインタ生成時の「0 番地でないか」の検査も外します。1 フレームに 100 万回呼ばれる関数のためで、rt が 0 番地に触れるのは不具合のときだけとしています。
  - `BWRT_CC` で実際の clang を指定します。
- compiler（`bwc`）は通常の clang 経由で `blood build --emit cdylib --target wasm32-unknown-unknown` します。
- `wasm-ld` が無ければ rustup ツールチェーンの `rust-lld` へ symlink を張ります。
- `BLOOD_FLAGS` で追加フラグを渡せます。

## ネイティブエンジンのビルド

- `crates/rw-native-engine/build.rs` は `FASTWARP_PRECOMPILED`（未指定なら `engine/dist/native/<target>/`）の `rt.wasm`、`rt.cwasm`、`bwc.wasm`、`bwc.cwasm` を調べ、4 つ揃っていれば `cfg(precompiled)` と `FASTWARP_PRECOMPILED_DIR` / `FASTWARP_PRECOMPILED_HASH` を設定します。無くてもビルドは通り、起動時にコンパイルします。
- `Cargo.toml` でクレートを vendor patch（`regalloc2`、`cranelift-codegen`）しています（[native-engine.md](native-engine.md)）。
- README の手順: `fastwarp-run precompile` → 再度ビルドして機械語を埋め込む → `fastwarp-run run project.sb3`。

## CI での位置づけ

- `.github/workflows/build.yml`: `web/build.sh --release`、エンジン Wasm の準備、`node --test`、Playwright のスモーク（エンジン、エディター、プレイヤーページ）、Wasm サイズチェック、ビルド SHA の照合。
- `.github/workflows/rust.yml`: クレートグループごとの `cargo test --locked -p <crates> --lib`、Clippy（現状は警告を集計して表示し失敗させない）、`cargo check --locked -p rw-app`、wasm32 の `cargo check`。
- `.github/workflows/engine.yml`: エンジン Wasm を作り、ランタイム・ホスト・fuzz・畳み込み・再帰・適合・フォント・ビデオのテストを実行します。
- `.github/workflows/native.yml`: `crates/rw-native-engine` のビルド・テストと、V8 との一致を調べる fuzz 比較、スレッド順序、GC ストレスのテスト。

## 関連ファイル

- `Cargo.toml`、`crates/rw-native-engine/Cargo.toml`、`crates/rw-native-engine/build.rs`
- `web/build.sh`、`web/webpack.config.cjs`、`web/_headers`、`web/render-fonts.js`
- `engine/build.sh`、`engine/tools/rtcc`
- `.github/workflows/{build,rust,engine,native}.yml`
- [web-startup.md](web-startup.md)（サイズ・初回転送の実測と起動での使われ方）
