# 速さの計測

BloodWarp（FastWarp が作品の実行と描画に使うエンジン）と TurboWarp の公式コードを、同じ機械・同じブラウザーで交互に動かして比べた結果です。負けた作品も含めて、測った作品をすべて載せています。

## 何を比べたか

- **測った時間**: 1 フレームを進めるのに JavaScript と WebAssembly が使った時間です。スクリプトの実行と、GPU へ描画命令を出すところまでを含みます。GPU が描き終わるまでの時間は含みません。
- **相手**: TurboWarp の `scratch-vm`、`scratch-render`、`scratch-audio` などを固定したコミットで取得し、コンパイラーを有効にしたものです。コミットは [setup.sh](../../engine/tools/ref/setup.sh) にあります。
- **範囲**: エンジン同士の比較です。エディターの画面、作品の読み込み時間、体感の fps は比べていません。

## 測り方

1. 作品を新しいページで開き、緑の旗を押して、1 秒 30 フレームの間隔で最大 150 フレーム（最長 10 秒）進めます。キーやマウスの入力はしません。
2. 起動直後の 30 フレームを除き、両方のエンジンが到達したフレームだけを比べます。遅いほうが作品の手前の場面だけで測られることはありません。
3. 作品ごとに 3 回以上（回数は結果の先頭に記載）繰り返し、先に動かすエンジンを毎回入れ替えます。2 つを同時には動かしません。
4. 各回の倍率は「TurboWarp の中央値 ÷ BloodWarp の中央値」です。表の倍率は全部の回の中央値で、最小と最大も載せています。
5. ※印の作品は、与えられた時間をどちらのエンジンでも使い切ります。フレーム時間に差が出ないので、1 ミリ秒あたりに繰り返しを何回進められたかで比べています。
6. GPU で描画できる機械で測ります。機械の名前は結果の先頭に載せています。GPU のない機械ではブラウザーが CPU で描くため、描画の少ないエンジンが実際より大幅に有利になります。GPU を使えないときは計測が失敗します。

## 区分

- **重い作品**: TurboWarp で 1 フレームの中央値が 16.7 ミリ秒（60 fps の 1 フレーム分）を超える作品。
- **軽い作品**: それ以外の作品。どちらのエンジンでも十分に間に合うので、倍率の差は体感に出にくいものです。
- **待ち時間だけの作品**: 音や時刻を待つ空のループを、TurboWarp だけがフレームの残り時間いっぱい回し続ける作品。BloodWarp は途中でやめるので数十倍から数百倍と出ますが、減ったのは無駄な CPU の使用で、作品の進みは速くなっていません。図と中央値には入れません。

## 結果の読み方と限界

- 作品は無作為に選んだものではありません。重い作品、TurboWarp の Featured、有名な作者の作品、苦手そうな作品を意図して集めました。BloodWarp の最適化にも同じ作品を使っています。Scratch の作品全体の平均ではありません。
- 作品の最初の数秒だけを、操作なしで測っています。タイトル画面で止まるゲームは、その画面の速さです。
- クラウドの仮想マシンで測っているため、値は揺れます。最小と最大の差が大きい作品の倍率は、あてにしないでください。
- 機械やブラウザーが違えば倍率も変わります。
- 作品は他人の著作物なので、ファイルは配布していません。スクリプトが Scratch から取得します。作者が変更や非公開にした作品は、同じ結果になりません。

## 自分で確かめる

GitHub でこのリポジトリをフォークし、Actions の Engine、Speed の順に手動で実行します（Speed には作品 ID を指定できます）。GPU のある手元の機械なら、`engine/` で次を実行します。先に `sh build.sh` でエンジンをビルドしておきます。

```sh
sh tools/ref/setup.sh && node tools/ref/build.mjs
node tools/corpus/fetch.mjs 1220329768
node tools/conform/real.mjs --gpu --frames 150 --skip 30 --limit 10000 --reps 3 1220329768
```

Google Colab の GPU ランタイム（T4 で確認）でも測れます。ビルド済みの `rt.wasm` と `bwc.wasm` を `engine/dist/` に置き、リポジトリの直下で次を実行します。`1/1` を `1/4` のように変えると、作品を分けて測れます。割り当てられた機械のアドレスによっては Scratch が作品の取得を断るので、そのときは計測の前に止まります。

```sh
REPS=5 sh engine/tools/conform/colab.sh 1/1
```

## 結果

<!-- results -->
<!-- この下は engine/tools/conform/report.mjs が書きます -->
- 計測: [GitHub Actions の実行記録](https://github.com/rbstxt/bloodwarp/actions/runs/51394471724)、コミット rbstxt/bloodwarp@28947f61（統合前のリポジトリ。エンジンのコードは engine/ と同じ）、3 回ずつ
- 機械: Apple M1 (Virtual), ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)
- 生の結果: [results.json](results.json)

| 区分 | 作品数 | 中央値 | 2 倍以上 | 1 倍未満 |
| --- | ---: | ---: | ---: | ---: |
| 重い作品 | 15 | 2.30 | 9 | 1 |
| 軽い作品 | 93 | 1.85 | 42 | 9 |
| 待ち時間だけの作品 | 9 | 196.72 | 9 | 0 |

## 重い作品

| 作品 | 倍率 | 最小～最大 | TurboWarp ms（中央値 / 95%） | BloodWarp ms（中央値 / 95%） | 比較したフレーム |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Zend Space \| Engine Ver.1.0](https://scratch.mit.edu/projects/1220329768) | 3.93 | 1.60～4.25 | 34.2 / 283.9 | 11.6 / 72.9 | 63 |
| [Linux 6.1.14-rv32ima On Scratch](https://scratch.mit.edu/projects/1201938491) | 3.88 ※ | 2.17～3.97 | 200.0 / 201.8 | 50.3 / 201.1 | 36 |
| [Hutao Animation.](https://scratch.mit.edu/projects/1156784152) | 3.04 | 2.61～3.73 | 49.7 / 51.1 | 16.2 / 27.5 | 18 |
| [minecraft remake](https://scratch.mit.edu/projects/1396193141) | 2.92 ※ | 2.70～3.26 | 24.7 / 25.1 | 24.7 / 25.0 | 120 |
| [Concrete Interior \[3D\]](https://scratch.mit.edu/projects/1294767233) | 2.74 | 2.66～2.76 | 18.3 / 25.4 | 6.9 / 15.3 | 120 |
| [12zend 3D Engine.](https://scratch.mit.edu/projects/1150661875) | 2.67 | 2.25～3.25 | 49.1 / 73.6 | 18.4 / 31.4 | 120 |
| [12zend 3D Engine Progress v0.1](https://scratch.mit.edu/projects/1186414251) | 2.33 | 1.53～2.80 | 26.2 / 36.0 | 12.1 / 28.1 | 120 |
| [3D SHRINE](https://scratch.mit.edu/projects/1204954985) | 2.30 | 2.24～2.75 | 34.0 / 54.6 | 13.7 / 27.8 | 120 |
| [BIGBOX \[3D\]](https://scratch.mit.edu/projects/1240343042) | 2.10 ※ | 2.08～2.20 | 24.8 / 25.4 | 24.8 / 25.4 | 120 |
| [Bob-omb Battlefield 3D 0.9.3 (with texture blurring !)](https://scratch.mit.edu/projects/775204207) | 1.87 | 1.82～2.06 | 34.4 / 35.4 | 18.6 / 31.7 | 120 |
| [Minecraft (wip)](https://scratch.mit.edu/projects/1243081774) | 1.64 | 1.59～1.66 | 24.2 / 36.0 | 14.9 / 17.9 | 120 |
| [136 blocks minecraft](https://scratch.mit.edu/projects/1292835331) | 1.44 ※ | 1.43～1.46 | 24.6 / 25.1 | 24.7 / 25.2 | 120 |
| [Chess AI 2.3](https://scratch.mit.edu/projects/941196370) | 1.44 ※ | 1.17～1.50 | 24.6 / 25.0 | 24.6 / 25.0 | 90 |
| [zcg v1.1.1](https://scratch.mit.edu/projects/1393314031) | 1.10 | 1.08～389.90 | 27.6 / 38.4 | 24.9 / 39.4 | 120 |
| [RayTraced Highpoly Renderer](https://scratch.mit.edu/projects/1287955754) | 0.84 ※ | 0.63～0.85 | 24.6 / 25.1 | 24.7 / 25.2 | 120 |

## 軽い作品

| 作品 | 倍率 | 最小～最大 | TurboWarp ms（中央値 / 95%） | BloodWarp ms（中央値 / 95%） | 比較したフレーム |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Animdustry](https://scratch.mit.edu/projects/600000221) | 9.99 | 9.17～11.23 | 7.3 / 9.2 | 0.72 / 0.97 | 60 |
| [CUBES v0.19 - Work In Progress](https://scratch.mit.edu/projects/948573479) | 5.76 | 5.51～6.03 | 1.8 / 2.2 | 0.31 / 1.0 | 66 |
| [Mathematical Pathfinding Bot](https://scratch.mit.edu/projects/453249279) | 5.74 | 5.27～6.27 | 2.4 / 3.5 | 0.42 / 0.74 | 57 |
| [Scratch 3 Emulator](https://scratch.mit.edu/projects/1367127226) | 5.24 | 1.42～5.74 | 11.1 / 13.5 | 1.9 / 2.9 | 57 |
| [Falling sand simulation](https://scratch.mit.edu/projects/1276487642) | 4.06 | 3.11～4.14 | 8.2 / 10.9 | 2.2 / 3.5 | 112 |
| [Conway's game of life V9.9 \[featuring Hashlife\]](https://scratch.mit.edu/projects/1143869507) | 3.97 | 1.36～5.42 | 5.9 / 7.8 | 1.3 / 2.0 | 61 |
| [Texture Scanline Quad Filler](https://scratch.mit.edu/projects/1258942019) | 3.54 | 2.90～3.60 | 0.72 / 1.7 | 0.20 / 0.47 | 56 |
| [Griffpatch's 3D Laser Tag v0.8](https://scratch.mit.edu/projects/17783489) | 3.42 | 2.99～4.11 | 3.0 / 3.8 | 0.79 / 1.8 | 64 |
| [Griffpatch's Tile Scroller Engine](https://scratch.mit.edu/projects/556175837) | 3.42 | 3.36～4.12 | 4.2 / 7.0 | 1.2 / 2.3 | 98 |
| [BBC Model B Emulator (with 60+ games)](https://scratch.mit.edu/projects/531881458) | 3.34 | 3.07～4.17 | 0.69 / 1.1 | 0.20 / 0.32 | 93 |
| [Level EATEN! - v0.12](https://scratch.mit.edu/projects/704676520) | 3.30 | 2.70～3.35 | 1.7 / 2.7 | 0.52 / 2.7 | 86 |
| [Scratch++ Compiler \[v1.2\]](https://scratch.mit.edu/projects/643725125) | 3.24 | 2.13～3.31 | 2.9 / 6.0 | 0.97 / 1.7 | 79 |
| [Appel v1.4](https://scratch.mit.edu/projects/60917032) | 3.17 | 2.85～3.94 | 5.0 / 8.0 | 1.3 / 2.2 | 113 |
| [Music Visualizer Z (Oscilloscope)](https://scratch.mit.edu/projects/409012136) | 3.16 | 1.53～5.47 | 14.3 / 21.2 | 4.5 / 5.0 | 103 |
| [Fluid Simulator](https://scratch.mit.edu/projects/1369481773) | 3.08 | 2.77～4.63 | 3.1 / 4.4 | 1.1 / 1.6 | 114 |
| [WIP \| Genshin Impact \[3D\] v0.0.1 (unfinished)](https://scratch.mit.edu/projects/1223861865) | 3.06 | 2.51～3.40 | 9.2 / 19.7 | 3.1 / 9.1 | 103 |
| [Chicks, Boids, Sorting and Trails!](https://scratch.mit.edu/projects/725184661) | 3.05 | 2.43～3.37 | 4.3 / 7.5 | 1.5 / 2.5 | 110 |
| [AI Doodle Detector (Neural Network)](https://scratch.mit.edu/projects/1044907724) | 3.04 | 2.79～3.61 | 0.85 / 4.0 | 0.28 / 1.1 | 61 |
| [ZX Spectrum 48K Emulator](https://scratch.mit.edu/projects/1389086066) | 2.97 | 2.69～3.71 | 0.47 / 0.89 | 0.17 / 0.26 | 99 |
| [Tower Defense](https://scratch.mit.edu/projects/554544190) | 2.88 | 2.18～3.60 | 0.73 / 1.1 | 0.25 / 0.41 | 55 |
| [KAGT R1 // Remake Intro Entry! // MogoFX](https://scratch.mit.edu/projects/1450857317) | 2.87 | 1.99～4.67 | 2.1 / 23.5 | 0.73 / 6.2 | 120 |
| [Orthographic Voxel Platformer Engine](https://scratch.mit.edu/projects/1005095581) | 2.71 | 1.88～2.88 | 1.5 / 2.7 | 0.58 / 1.0 | 66 |
| [osu! Full Remake](https://scratch.mit.edu/projects/613688710) | 2.66 | 2.38～3.51 | 9.9 / 16.5 | 3.3 / 10.2 | 120 |
| [Bad apple video player](https://scratch.mit.edu/projects/718204440) | 2.65 | 2.06～4.11 | 7.1 / 11.2 | 2.7 / 5.8 | 95 |
| [\[3D\] Demo - Texture Scanline Quad Filler](https://scratch.mit.edu/projects/1258946197) | 2.55 | 1.76～2.90 | 0.37 / 1.1 | 0.15 / 0.34 | 120 |
| [Tower Defense Game](https://scratch.mit.edu/projects/411210603) | 2.54 | 2.37～3.00 | 0.66 / 1.1 | 0.27 / 0.40 | 74 |
| [Minecraft-ish MMO v1.7](https://scratch.mit.edu/projects/843162693) | 2.47 | 2.39～3.43 | 2.8 / 6.7 | 1.1 / 2.3 | 120 |
| [Terraria 1.0.3](https://scratch.mit.edu/projects/622435399) | 2.45 | 1.62～3.02 | 2.5 / 5.0 | 1.0 / 1.6 | 89 |
| [Mario 64 3D World (test) \| new 12zend 3D Engine](https://scratch.mit.edu/projects/1133343819) | 2.42 | 2.40～2.51 | 10.3 / 18.2 | 4.2 / 9.2 | 120 |
| [Scribble \|\| A Multiplayer Cloud Scrolling Platformer #all #g…](https://scratch.mit.edu/projects/416376052) | 2.28 | 1.93～2.72 | 3.7 / 24.8 | 1.4 / 24.8 | 114 |
| [Encryption v3 (2ND UPDATE)](https://scratch.mit.edu/projects/912017951) | 2.27 | 1.59～2.38 | 3.0 / 25.1 | 1.3 / 24.8 | 97 |
| [100% Pen video player](https://scratch.mit.edu/projects/700399250) | 2.27 | 2.02～2.78 | 13.0 / 24.9 | 5.7 / 18.7 | 109 |
| [Will_Wam Tower Defense 2](https://scratch.mit.edu/projects/187139359) | 2.23 | 2.23～2.31 | 0.83 / 1.2 | 0.37 / 1.2 | 105 |
| [\[3D\] DARK HOUSE](https://scratch.mit.edu/projects/1252288958) | 2.18 | 2.09～2.40 | 8.5 / 16.2 | 3.9 / 14.9 | 110 |
| [Sand and Water v3.3](https://scratch.mit.edu/projects/206806888) | 2.16 | 1.46～2.17 | 1.1 / 2.3 | 0.61 / 1.1 | 110 |
| [Voxel Raytracer](https://scratch.mit.edu/projects/579241548) | 2.12 | 2.01～2.30 | 1.4 / 3.8 | 0.61 / 1.1 | 71 |
| [Atmospherical Test v0.7 - Multiplayer](https://scratch.mit.edu/projects/370105959) | 2.12 | 2.00～2.58 | 2.7 / 3.8 | 1.3 / 1.8 | 117 |
| [3D Boids](https://scratch.mit.edu/projects/739643982) | 2.11 | 2.07～2.67 | 5.8 / 7.2 | 2.7 / 3.9 | 108 |
| [3D Fun House](https://scratch.mit.edu/projects/868045282) | 2.10 | 1.69～2.17 | 4.3 / 6.8 | 2.0 / 6.5 | 115 |
| [Factory Building 3D](https://scratch.mit.edu/projects/773175240) | 2.09 | 2.00～2.17 | 10.2 / 13.4 | 4.8 / 5.8 | 106 |
| [Wave of Clones](https://scratch.mit.edu/projects/802749986) | 2.08 | 2.07～2.74 | 1.4 / 2.5 | 0.69 / 1.4 | 105 |
| [MODE7 \[3D\]](https://scratch.mit.edu/projects/1133344014) | 2.08 | 1.99～2.13 | 6.3 / 10.9 | 3.0 / 6.7 | 114 |
| [Ball Physics Scroll v0.4](https://scratch.mit.edu/projects/788908450) | 1.95 | 1.93～2.17 | 2.9 / 3.8 | 1.4 / 2.2 | 114 |
| [Griffpatch Speech Program Demo](https://scratch.mit.edu/projects/694489222) | 1.95 | 1.70～2.38 | 0.56 / 1.4 | 0.32 / 4.6 | 70 |
| [Test: Fast Triangle Filler...?](https://scratch.mit.edu/projects/1226237909) | 1.92 | 1.85～3.92 | 1.1 / 2.5 | 0.62 / 1.4 | 111 |
| [Snaking Clones v0.3](https://scratch.mit.edu/projects/351018410) | 1.90 | 1.69～2.11 | 2.4 / 3.6 | 1.4 / 1.7 | 118 |
| [Chess AI](https://scratch.mit.edu/projects/148769358) | 1.85 | 1.62～1.93 | 0.30 / 25.1 | 0.17 / 0.27 | 85 |
| [Beat Legends - a Rhythm Game](https://scratch.mit.edu/projects/404486600) | 1.85 | 1.81～2.04 | 1.6 / 3.1 | 0.86 / 1.7 | 120 |
| [Physics Playground v0.5](https://scratch.mit.edu/projects/1290458909) | 1.84 | 1.53～1.86 | 1.9 / 3.1 | 1.0 / 1.4 | 114 |
| [Windows XP Scratch Edition - a mobile friendly Windows OS Si…](https://scratch.mit.edu/projects/1094166213) | 1.77 | 1.63～1.77 | 2.5 / 4.7 | 1.4 / 3.5 | 113 |
| [Particle Lenia](https://scratch.mit.edu/projects/1059423894) | 1.76 | 1.38～3.06 | 3.8 / 13.8 | 2.5 / 12.9 | 91 |
| [Falling Sand Game v.BETA_2.0](https://scratch.mit.edu/projects/1268851318) | 1.70 | 1.12～1.70 | 1.2 / 2.2 | 0.88 / 1.7 | 120 |
| [Cycles Raytracer v1.0](https://scratch.mit.edu/projects/412737809) | 1.68 | 1.55～1.68 | 0.16 / 0.25 | 0.10 / 0.13 | 61 |
| [Armed Tower Defense \| #games](https://scratch.mit.edu/projects/597883145) | 1.67 | 1.45～2.32 | 1.5 / 4.0 | 0.81 / 1.6 | 120 |
| [Boids](https://scratch.mit.edu/projects/723124599) | 1.67 | 1.53～1.73 | 2.2 / 3.3 | 1.3 / 2.3 | 117 |
| [Massive Multiplayer Platformer v1.3](https://scratch.mit.edu/projects/612229554) | 1.67 | 1.38～1.70 | 2.0 / 2.7 | 1.2 / 1.6 | 114 |
| [SPACEBEAT - Another rhythm game](https://scratch.mit.edu/projects/617936215) | 1.64 | 1.49～1.67 | 2.1 / 4.0 | 1.3 / 2.6 | 111 |
| [Terraria (Stamped) v0.65b](https://scratch.mit.edu/projects/322341152) | 1.56 | 1.44～2.68 | 1.9 / 32.3 | 1.1 / 19.4 | 113 |
| [(400+ blocks) Falling sand simulator! ✨](https://scratch.mit.edu/projects/1105546538) | 1.48 | 1.39～1.76 | 1.1 / 1.3 | 0.68 / 0.99 | 54 |
| [Fluid Simulation](https://scratch.mit.edu/projects/1045449083) | 1.48 | 1.34～1.71 | 5.5 / 11.1 | 4.1 / 8.2 | 116 |
| [┃TIS7 R1┃Intro - SC_ruu-mana](https://scratch.mit.edu/projects/1350569804) | 1.47 | 1.47～1.56 | 0.80 / 26.3 | 0.54 / 15.2 | 80 |
| [Nitendo switch2 model & intro](https://scratch.mit.edu/projects/1133344062) | 1.47 | 1.40～1.60 | 15.5 / 27.1 | 10.6 / 18.0 | 111 |
| [Waves (fractal flame)](https://scratch.mit.edu/projects/689125651) | 1.44 | 1.39～1.51 | 0.52 / 0.99 | 0.35 / 0.57 | 112 |
| [Clones... \| #Animations](https://scratch.mit.edu/projects/665532536) | 1.43 | 1.03～1.46 | 0.40 / 2.2 | 0.28 / 4.6 | 90 |
| [The Mast \[3D\]](https://scratch.mit.edu/projects/861541218) | 1.43 | 1.16～1.78 | 9.9 / 17.6 | 7.4 / 10.6 | 60 |
| [Sand & Water Physics \| (Tile Physics) (Water Simulation)](https://scratch.mit.edu/projects/659181915) | 1.42 | 1.31～1.56 | 0.23 / 0.42 | 0.16 / 0.24 | 56 |
| [☾panzoid☽ ➤ switch-35](https://scratch.mit.edu/projects/1396680067) | 1.39 | 1.38～1.64 | 0.59 / 61.8 | 0.36 / 38.3 | 95 |
| [Ragdoll Physics v5.1](https://scratch.mit.edu/projects/356286226) | 1.39 | 1.27～1.60 | 0.76 / 1.3 | 0.57 / 1.0 | 108 |
| [☾panzoid☽ ➤ old remake](https://scratch.mit.edu/projects/1441624190) | 1.37 | 1.15～1.48 | 0.61 / 20.9 | 0.45 / 9.2 | 76 |
| [PolyRhythm (Rhythm Game)](https://scratch.mit.edu/projects/456999999) | 1.33 | 1.28～1.42 | 0.18 / 0.40 | 0.14 / 0.23 | 58 |
| [Will_Wam Text Engine](https://scratch.mit.edu/projects/668054871) | 1.31 | 1.16～1.36 | 1.6 / 16.1 | 1.2 / 14.0 | 120 |
| [Scratch Emulator v0.23.3](https://scratch.mit.edu/projects/113321949) | 1.30 | 1.18～1.33 | 0.13 / 0.25 | 0.10 / 0.20 | 62 |
| [Mandelbrot Fractal Explorer](https://scratch.mit.edu/projects/435842045) | 1.29 | 1.26～1.34 | 0.72 / 0.98 | 0.57 / 0.74 | 115 |
| [REAL DOS/Windows on Scratch! Functional 8086 (x86) Emulator.](https://scratch.mit.edu/projects/1248315967) | 1.28 | 0.95～1.36 | 0.30 / 501.0 | 0.28 / 500.9 | 13 |
| [Paper Minecraft v11.7 (Minecraft 2D)](https://scratch.mit.edu/projects/10128407) | 1.26 | 1.23～1.30 | 0.61 / 0.88 | 0.47 / 0.72 | 116 |
| [Fast Voxel Filler](https://scratch.mit.edu/projects/1142822045) | 1.24 | 1.04～1.38 | 0.71 / 1.2 | 0.57 / 1.0 | 107 |
| [2D Physics Engine](https://scratch.mit.edu/projects/481420453) | 1.24 | 1.11～2.18 | 0.57 / 5.5 | 0.49 / 2.3 | 100 |
| [Navier Stokes Fluid Simulation](https://scratch.mit.edu/projects/475073453) | 1.23 | 1.20～1.27 | 2.0 / 2.7 | 1.6 / 1.7 | 94 |
| [Rope Physics](https://scratch.mit.edu/projects/261202949) | 1.18 | 1.16～1.21 | 1.2 / 4.2 | 0.96 / 8.0 | 115 |
| [Getting Over It v1.4](https://scratch.mit.edu/projects/389464290) | 1.14 | 1.10～1.38 | 0.59 / 6.4 | 0.54 / 6.3 | 110 |
| [The Typing Game](https://scratch.mit.edu/projects/1140186832) | 1.06 | 1.03～1.75 | 0.68 / 25.2 | 0.56 / 24.9 | 103 |
| [Neural Network Classifier](https://scratch.mit.edu/projects/418138335) | 1.03 | 1.00～1.03 | 0.17 / 0.29 | 0.17 / 0.30 | 66 |
| [unfinished](https://scratch.mit.edu/projects/1444810493) | 1.03 | 0.61～1.03 | 3.5 / 25.7 | 3.7 / 26.7 | 119 |
| [Recursive Maze Generator and Solver](https://scratch.mit.edu/projects/510068047) | 1.00 | 0.94～1.00 | 0.07 / 0.13 | 0.08 / 0.13 | 61 |
| [Baked Model Renderer](https://scratch.mit.edu/projects/1440095571) | 1.00 | 0.94～1.05 | 3.0 / 4.3 | 3.2 / 5.3 | 120 |
| [⟡ “Somato Labyrinth” by Silntke \| 1st](https://scratch.mit.edu/projects/1369125518) | 0.99 | 0.98～10.82 | 2.1 / 80.7 | 1.9 / 18.9 | 55 |
| [Elevator \[DEMO\]](https://scratch.mit.edu/projects/1214868119) | 0.99 | 0.79～1.75 | 12.6 / 25.6 | 12.7 / 20.6 | 120 |
| [Rhythm Game #Games #Games 音ゲー by @omowaka ゲーム #1](https://scratch.mit.edu/projects/620920951) | 0.91 | 0.80～1.12 | 0.63 / 1.0 | 0.69 / 1.9 | 114 |
| [Flow field pathfinding](https://scratch.mit.edu/projects/621621130) | 0.91 | 0.77～0.97 | 13.7 / 24.9 | 15.4 / 22.1 | 120 |
| [Star Wars Text Engine V1.1](https://scratch.mit.edu/projects/364079313) | 0.82 | 0.77～1.18 | 0.45 / 8.9 | 0.53 / 12.0 | 99 |
| [Full Sphere Path Tracer](https://scratch.mit.edu/projects/425020125) | 0.80 | 0.77～0.83 | 15.1 / 28.3 | 18.7 / 30.2 | 120 |
| [☾panzoid☽ ➤ noxFX](https://scratch.mit.edu/projects/1440134756) | 0.49 | 0.41～0.66 | 2.4 / 36.0 | 5.2 / 28.1 | 102 |
| [Real video Player ‮](https://scratch.mit.edu/projects/335899468) | 0.32 | 0.28～0.64 | 0.53 / 0.88 | 1.6 / 5.8 | 107 |

## 待ち時間だけの作品

| 作品 | 倍率 | 最小～最大 | TurboWarp ms（中央値 / 95%） | BloodWarp ms（中央値 / 95%） | 比較したフレーム |
| --- | ---: | ---: | ---: | ---: | ---: |
| [HOUSE](https://scratch.mit.edu/projects/1389090246) | 491.80 | 448.18～494.80 | 24.6 / 25.1 | 0.05 / 0.10 | 77 |
| [Fractal Snowflakes](https://scratch.mit.edu/projects/1382315430) | 328.27 | 308.75～328.33 | 24.6 / 25.1 | 0.07 / 0.18 | 62 |
| [Crab Rave(music extension only)](https://scratch.mit.edu/projects/298703640) | 259.16 | 213.61～259.42 | 24.6 / 25.1 | 0.10 / 0.20 | 56 |
| [3D Terrain Generator](https://scratch.mit.edu/projects/600000129) | 223.41 | 223.32～329.07 | 24.6 / 25.0 | 0.11 / 0.14 | 64 |
| [Handwritten Digit Recognition (Neural Network Demo)](https://scratch.mit.edu/projects/557412338) | 196.72 | 169.62～204.33 | 24.6 / 25.0 | 0.13 / 0.24 | 55 |
| [Spyro 3D](https://scratch.mit.edu/projects/767782783) | 170.03 | 158.23～196.56 | 24.6 / 25.0 | 0.14 / 0.24 | 52 |
| [slither.io v1.13 (#1)](https://scratch.mit.edu/projects/108566337) | 158.94 | 104.49～174.82 | 24.6 / 25.0 | 0.15 / 0.26 | 65 |
| [MOVE 10 STEPS by Otomata Labs](https://scratch.mit.edu/projects/1208688951) | 96.69 | 79.47～108.70 | 12.6 / 13.0 | 0.13 / 0.88 | 58 |
| [Da Funk (Music Extension)](https://scratch.mit.edu/projects/1122286759) | 72.16 | 61.94～76.97 | 24.5 / 25.0 | 0.34 / 1.9 | 63 |

## 測れなかった作品

- [✿❀ B L O O M ❀✿](https://scratch.mit.edu/projects/1384172208): no frames after skip (30 stepped)
