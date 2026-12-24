# Embedding and URL parameters / 埋め込みとURLパラメーター

[日本語](#日本語)

## Embedding

Put a project on your page with an `<iframe>`. Replace `60917032` with the ID in the project's Scratch URL.

```html
<iframe src="https://fastwarp.1zworks.com/60917032/embed" width="482" height="412"
  allowtransparency="true" frameborder="0" scrolling="no" allowfullscreen></iframe>
```

The stage is 480×360. The controls above it take 50 pixels and the border 2, which gives 482×412. The stage
grows and shrinks with the frame.

The project must be shared on Scratch. For a project that is not, put the `.sb3` on a server that
[allows other sites to read it](https://developer.mozilla.org/docs/Web/HTTP/Guides/CORS) and pass its address:
`https://fastwarp.1zworks.com/embed?project_url=https://example.com/game.sb3`.

These parameters are for embeds only:

| Parameter | What it does |
| --- | --- |
| `autoplay` | Presses the green flag once the project has loaded. Browsers keep sound off until the page is clicked. |
| `settings-button` | Shows the button for the settings. |
| `addons=pause,mute-project` | Turns on these addons, by ID. |
| `fullscreen-background=black` | The color around the stage in full screen: a name, `#rgb` or `#rrggbb`. |

An embed written for TurboWarp works after changing `turbowarp.org` to `fastwarp.1zworks.com`.

## URL parameters

Add them to the address of any page, as in `https://fastwarp.1zworks.com/60917032?fps=60&turbo`. They win over the
settings stored in the project.

| Parameter | What it does |
| --- | --- |
| `fps=60` | Frames per second. `0` follows the display. |
| `interpolate` | Draws smooth movement between frames. |
| `turbo` | Turbo mode. |
| `hqpen` | High quality pen. |
| `clones=Infinity` | The largest number of clones. |
| `offscreen` | Lets sprites leave the stage completely. |
| `limitless` | Removes Scratch's other limits. |
| `size=640x360` | The size of the stage. |
| `scale=960` | The largest width of the stage in full screen. |
| `username=griffpatch` | What the username block reports. |
| `project_url=…` | Loads an `.sb3` from this address. |
| `extension=…` | Loads an extension from this address. May be repeated. |
| `cloud_host=wss://…` | The server for cloud variables. |
| `stuck` | Keeps the page responsive when a script runs without screen refresh for a long time. |

## 日本語

`<iframe>`で作品をページに置けます。`60917032`は、Scratchの作品URLにあるIDに変えてください。

```html
<iframe src="https://fastwarp.1zworks.com/60917032/embed" width="482" height="412"
  allowtransparency="true" frameborder="0" scrolling="no" allowfullscreen></iframe>
```

ステージは480×360で、操作部の50ピクセルと枠の2ピクセルを足すと482×412になります。ステージは枠の大きさに合わせて
伸び縮みします。

使えるのは、Scratchで共有されている作品です。共有していない作品は、ほかのサイトからの読み込みを
[許可した](https://developer.mozilla.org/ja/docs/Web/HTTP/Guides/CORS)サーバーに`.sb3`を置き、
`https://fastwarp.1zworks.com/embed?project_url=https://example.com/game.sb3`のように指定します。

埋め込みだけで使うパラメーター:

| パラメーター | 働き |
| --- | --- |
| `autoplay` | 読み込みが終わると緑の旗を押します。ページをクリックするまで、音はブラウザーが止めます。 |
| `settings-button` | 設定のボタンを出します。 |
| `addons=pause,mute-project` | 指定したIDのアドオンを有効にします。 |
| `fullscreen-background=black` | 全画面でステージの周りに塗る色です。色の名前、`#rgb`、`#rrggbb`で書きます。 |

TurboWarp用の埋め込みは、`turbowarp.org`を`fastwarp.1zworks.com`に変えれば動きます。

どのページでも使えるパラメーターは次のとおりです。`https://fastwarp.1zworks.com/60917032?fps=60&turbo`のように
付けます。作品に保存された設定より優先されます。

| パラメーター | 働き |
| --- | --- |
| `fps=60` | 1秒あたりのフレーム数です。`0`なら画面の更新に合わせます。 |
| `interpolate` | フレームの間の動きを補って滑らかに描きます。 |
| `turbo` | ターボモードにします。 |
| `hqpen` | ペンを高画質にします。 |
| `clones=Infinity` | クローンの最大数です。 |
| `offscreen` | スプライトがステージの外へ完全に出られるようにします。 |
| `limitless` | Scratchのそのほかの制限を外します。 |
| `size=640x360` | ステージの大きさです。 |
| `scale=960` | 全画面でのステージの最大の幅です。 |
| `username=griffpatch` | 「ユーザー名」ブロックの値です。 |
| `project_url=…` | このアドレスの`.sb3`を読み込みます。 |
| `extension=…` | このアドレスの拡張機能を読み込みます。くり返し書けます。 |
| `cloud_host=wss://…` | クラウド変数のサーバーです。 |
| `stuck` | 「画面を再描画せずに実行する」処理が長く続いても、ページが固まらないようにします。 |
