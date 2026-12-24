# 貢献する

FastWarp への Issue と Pull Request の決まりです。公開の場では製品名は FastWarp だけを使います。画面は「UI」、作品の実行と描画は「エンジン」と呼びます。

## Issue

[Issue の一覧](https://github.com/rbstxt/fastwarp/issues) から、内容に合うフォームを選んでください。

- **TurboWarp より遅い作品は、それだけで Issue にしてよい。** フォームは「TurboWarpより遅い」です。
- **TurboWarp や Scratch と動作や見た目が違い、まだ知られていないものは、Issue にしてよい。** フォームは「互換性の問題」です。出す前に、[README.md](README.md) の「既知の制限」、[engine/README.md](engine/README.md)、既存の Issue を確かめてください。
- 落ちる、動かない、といった不具合は「不具合(落ちる・動かない)」です。
- 機能や文書の提案は「機能の提案」です。

共通の決まり:

- 1 つの Issue に 1 つの問題だけを書いてください。
- 同じ問題が既にあるときは、新しい Issue を立てず、既存の Issue に環境と作品を足してください。
- 他人の作品ファイルは添付せず、Scratch の作品 URL を書いてください。
- 未公開の自作品を添付すると、そのファイルは公開されます。

### TurboWarp より遅い

作品の URL、またはどうすれば再現できるかを書いてください。どの場面で遅いか、操作の手順、両方で測った値（fps か 1 フレームのミリ秒）、測り方、同じ機械・同じブラウザー・同じウィンドウの大きさで比べたか、ターボモード・fps 設定・高品質ペン・フレーム補間などの設定、ブラウザーと版、OS、CPU・GPU、画面の倍率、FastWarp で専用エンジンが動いているか、毎回起きるかを書いてください。

専用エンジンが動いているかは、[README.md](README.md) の「使い方」にある手順で確認できます。

計測するときは、次を守ってください。

- ほかのタブを閉じる
- 両方を交互に 3 回以上動かす
- 電源につなぐ
- 開発者ツールを閉じる
- 片方ずつ動かす

厳密に測る手順は [速さの計測](docs/speed/README.md) にあります。数値が測れなくても、体感と場面が書いてあれば出してよいです。

### 互換性の問題

作品の URL か、最小の作品を書いてください。手順、TurboWarp または Scratch での結果、FastWarp での結果、見た目の違いなら画面の画像、環境を書いてください。URL に `?engine=vm` を付けても起きるかを書いてください。エンジンの問題か UI の問題かの切り分けに使います。

### 脆弱性

公開の Issue に書かず、[GitHub の非公開報告](https://github.com/rbstxt/fastwarp/security/advisories/new)から送ってください。対象は [SECURITY.md](SECURITY.md) にあります。今は報奨金を出していません。

## Pull Request

大きな変更は、先に Issue で相談してください。

- 1 つの PR に 1 つの目的だけを入れてください。
- 無関係な整形はしないでください。
- 見た目と動作は TurboWarp に合わせてください。
- 速度を変える PR には、変更前と変更後の計測値を書いてください。
- 不具合の修正には、再現するテストを付けてください。
- 特定の作品だけを特別扱いしないでください。
- CI を通してください。
- AI を使ったコードは出してよいです。出す人が中身を理解し、確認してください。

ライセンスは [LICENSE](LICENSE) を読んでください。FastWarp は GPL-3.0-only です。`engine/` は MPL-2.0 で、告知は [engine/LICENSES](engine/LICENSES) にあります。TurboWarp、Scratch、Scratch Addons から移植したコードの著作権表示は残してください。

### 手元でのビルドとテスト

コマンドは [README.md](README.md) の「ビルドと開発」と [AGENTS.md](AGENTS.md) の「Build and check」にあるものだけを使います。

サイト全体:

```sh
sh engine/build.sh
cd web
npm ci
npm run build
```

UI:

```sh
cargo build
cargo run -p rw-app
cargo build --target wasm32-unknown-unknown -p rw-app --lib
cargo clippy --workspace --all-targets
cargo test --workspace
```

エンジン連携の動作確認（先に `tools/pixeldiff` で Playwright と Chromium を入れる）:

```sh
bash .github/scripts/run-web-smoke.sh 5174 editor.html /tmp/http-blood.log web/tests/blood.mjs
```

`web/dist` を別途配信している場合は、`web/` から `node tests/blood.mjs` で単体実行できます。接続先の変え方は README.md の「ビルドと開発」にあります。

Pull Request を出すと、変えた場所に応じて GitHub Actions の検査（Build、Rust、Engine）が走ります。重い検査はそちらに任せてください。
