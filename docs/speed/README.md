# 速さの計測

FastWarp の速度計測の方法、結果、再現手順をまとめています。除外した作品や不利な種目もそのまま載せています。

## 1. 実作品 128 本の再生（対 TurboWarp）

![実作品 128 本のスクリプト処理速度の分布](replay.svg)

- 計測: [GitHub Actions の実行記録](https://github.com/rbstxt/fastwarp/actions/runs/51597698877)（2026 年 12 月 24 日、コミット `9c863dc3`、PR [#124](https://github.com/rbstxt/fastwarp/pull/124) 入り Web 版）
- 作品: TurboWarp 公式のベンチマーク `pianola`（人が実際に操作した入力録画付き）の 145 本
- 相手: TurboWarp の公式コード（コンパイラ有効、固定コミットは [setup.sh](../../engine/tools/ref/setup.sh) に記載）
- 測り方: 同じ録画入力、同じ乱数シード、仮想時計で両方を再生し、チェックポイントごとの状態ハッシュを比較。最後まで状態が一致した作品だけを集計し、スクリプトの計算時間（描画時間は含まない）の比を幾何平均で出しました。

- 比較できた作品: **128 / 145 本**
- 幾何平均: **8.18 倍**（中央値 **7.34 倍**、最小 1.26 倍、最大 92.14 倍）
- 2 倍以上: **123 本** / 5 倍以上: **84 本** / 10 倍以上: **45 本** / TurboWarp より遅い作品: **0 本**
- 除外: **17 本**（状態不一致 11 本、打ち切り 5 本、比較対象なし 1 本）

### 比較した 128 本

| 作品 | 倍率 | TurboWarp ms | FastWarp ms | 比較フレーム |
| --- | ---: | ---: | ---: | ---: |
| [Update](https://scratch.mit.edu/projects/919542967) | 92.14 | 4778.61 | 51.86 | 120 |
| [Nyctophobia Demo](https://scratch.mit.edu/projects/1064904414) | 90.11 | 9407.92 | 104.41 | 300 |
| [The Ninja 3D](https://scratch.mit.edu/projects/393464757) | 77.48 | 2890.81 | 37.31 | 300 |
| [3D Editor](https://scratch.mit.edu/projects/360865219) | 73.15 | 2966.44 | 40.56 | 300 |
| [\[3D\] v1.0.0 Crumbdustry - Duck Contest](https://scratch.mit.edu/projects/1333224299) | 69.61 | 7947.21 | 114.16 | 200 |
| [Image Editor](https://scratch.mit.edu/projects/552647396) | 68.56 | 7978.91 | 116.39 | 200 |
| [Crouton Fishing \|\| v1.2c \|\| Mobile Friendly](https://scratch.mit.edu/projects/1240409773) | 51.36 | 7458.53 | 145.23 | 300 |
| [Colour Wheel 3d Interactive - Explore and Discover \| Art](https://scratch.mit.edu/projects/468394941) | 51.02 | 6276.12 | 123.01 | 300 |
| [Skybox v2.3](https://scratch.mit.edu/projects/928934398) | 48.77 | 1697.35 | 34.80 | 300 |
| [LumaCore 3D Engine v2.4.8.9](https://scratch.mit.edu/projects/1248526359) | 47.29 | 5696.78 | 120.46 | 300 |
| [Animdustry](https://scratch.mit.edu/projects/600000221) | 40.40 | 2839.37 | 70.28 | 300 |
| [Raycaster engine V1.1](https://scratch.mit.edu/projects/743194173) | 35.49 | 9544.53 | 268.90 | 20 |
| [logic gates circuit simulator v1](https://scratch.mit.edu/projects/1317572112) | 33.71 | 1494.34 | 44.32 | 300 |
| [Pretty fast 3D renderer v2.5.9](https://scratch.mit.edu/projects/1137819146) | 31.77 | 3815.41 | 120.08 | 300 |
| [Atrium \[3D\]](https://scratch.mit.edu/projects/884489591) | 30.49 | 9272.95 | 304.14 | 80 |
| [Python Interpreter V.1.0.0](https://scratch.mit.edu/projects/1352688600) | 28.61 | 189.12 | 6.61 | 300 |
| [\[WIP\] 3D Starfox 3D Corneria Demo](https://scratch.mit.edu/projects/679978803) | 27.11 | 2028.41 | 74.82 | 300 |
| [Physics Engine 3D](https://scratch.mit.edu/projects/1380536251) | 23.21 | 2388.56 | 102.91 | 300 |
| [Sand and Water v3.3](https://scratch.mit.edu/projects/206806888) | 21.16 | 928.61 | 43.87 | 300 |
| [3d intro for charfx](https://scratch.mit.edu/projects/869062441) | 21.09 | 1347.32 | 63.89 | 200 |
| [Twice Faster Span Tree 3D BSP Rasterizer Engine](https://scratch.mit.edu/projects/1305706613) | 20.92 | 8253.48 | 394.50 | 80 |
| [Slopper 3D](https://scratch.mit.edu/projects/1353042777) | 20.87 | 1830.36 | 87.68 | 300 |
| [3D tank test](https://scratch.mit.edu/projects/1314978337) | 20.80 | 3778.63 | 181.70 | 300 |
| [Gears / Cogs Simulation 100 % Pen V2](https://scratch.mit.edu/projects/548530933) | 19.75 | 3048.33 | 154.36 | 300 |
| [Free Body Physics Simulation](https://scratch.mit.edu/projects/588966846) | 18.37 | 407.55 | 22.19 | 300 |
| [Nuclear Power Plant \[3D\]](https://scratch.mit.edu/projects/861549676) | 17.22 | 6811.54 | 395.47 | 120 |
| [AI Doodle Detector (Neural Network)](https://scratch.mit.edu/projects/1044907724) | 16.34 | 3431.63 | 210.08 | 300 |
| [Dolphin 3D Engine V 7.0](https://scratch.mit.edu/projects/1252864080) | 15.72 | 5244.98 | 333.59 | 80 |
| [Factory Building 3D](https://scratch.mit.edu/projects/773175240) | 15.58 | 4397.17 | 282.20 | 200 |
| [Road Network Designer & Traffic Simulator](https://scratch.mit.edu/projects/486632504) | 14.96 | 3222.91 | 215.48 | 120 |
| [✽ Cud v2 (Route-Based Scratch AI/Transformer)](https://scratch.mit.edu/projects/1378604841) | 14.91 | 580.49 | 38.92 | 300 |
| [\[WIP\] 3D .Obj Renderer 3D Engine Mobile/Touch support](https://scratch.mit.edu/projects/679427268) | 14.32 | 654.97 | 45.72 | 300 |
| [Scratch Bloons TD](https://scratch.mit.edu/projects/318213127) | 13.98 | 1066.16 | 76.28 | 300 |
| [Scratch Flight Simulator X - A 3D Flight Simulator](https://scratch.mit.edu/projects/821524636) | 13.79 | 601.20 | 43.59 | 300 |
| [2D Physics Engine](https://scratch.mit.edu/projects/481420453) | 13.56 | 281.11 | 20.73 | 300 |
| [Raycaster](https://scratch.mit.edu/projects/414675446) | 12.86 | 1119.40 | 87.03 | 300 |
| [3D Wireframe Landmarks](https://scratch.mit.edu/projects/727212640) | 12.82 | 1753.78 | 136.80 | 300 |
| [Solidus 3d engine 1.1 (BSP)](https://scratch.mit.edu/projects/964662050) | 12.79 | 2788.00 | 217.91 | 300 |
| [skybox](https://scratch.mit.edu/projects/1257558625) | 11.80 | 7278.37 | 616.81 | 120 |
| [3D engine v6.1](https://scratch.mit.edu/projects/1218578255) | 11.74 | 2429.72 | 206.90 | 300 |
| [Planet Earth 3D](https://scratch.mit.edu/projects/715544284) | 11.60 | 2395.29 | 206.55 | 300 |
| [3D BSP demo](https://scratch.mit.edu/projects/779272331) | 11.30 | 1149.84 | 101.73 | 300 |
| [GDR: MrBeast Challenge](https://scratch.mit.edu/projects/930126964) | 11.12 | 3634.76 | 326.94 | 300 |
| [\[Version 1.9\] Wireframe Modelling Tool](https://scratch.mit.edu/projects/1321947108) | 10.79 | 8407.94 | 779.09 | 300 |
| [3D engine & bsp engine ver.MAX!](https://scratch.mit.edu/projects/1368517951) | 10.10 | 510.79 | 50.59 | 300 |
| [Shorebound](https://scratch.mit.edu/projects/1128672364) | 9.84 | 5749.69 | 584.58 | 300 |
| [3D BSP (suzanne demo)](https://scratch.mit.edu/projects/781230144) | 9.61 | 2063.11 | 214.67 | 300 |
| [Surface2D v1.0.0 - Physics Engine for Games](https://scratch.mit.edu/projects/1320903729) | 9.47 | 910.86 | 96.14 | 300 |
| [Tachyon 2 Final Update](https://scratch.mit.edu/projects/839537501) | 9.47 | 6159.05 | 650.24 | 200 |
| [3D graphing calculator](https://scratch.mit.edu/projects/973800483) | 9.33 | 3651.90 | 391.52 | 80 |
| [Tipsify Sort](https://scratch.mit.edu/projects/1077950807) | 8.84 | 5389.99 | 609.45 | 211 |
| [3D Tilt Maze](https://scratch.mit.edu/projects/714869495) | 8.82 | 684.57 | 77.61 | 300 |
| [reflections](https://scratch.mit.edu/projects/1236379243) | 8.82 | 6632.66 | 752.28 | 80 |
| [(ACCELERATION) Factory Building \[3D\]](https://scratch.mit.edu/projects/1297090962) | 8.70 | 5002.91 | 575.26 | 300 |
| [3D Textured Engine V1.2](https://scratch.mit.edu/projects/1229439093) | 8.61 | 7946.80 | 922.69 | 80 |
| [\[Discontinued\] 3D Obj Importer](https://scratch.mit.edu/projects/425324462) | 8.11 | 1945.85 | 239.90 | 300 |
| [Dave's Tube 100% Pen](https://scratch.mit.edu/projects/428363521) | 8.01 | 368.66 | 46.00 | 300 |
| [_BEST TRIANGLE RENDERER v1.2](https://scratch.mit.edu/projects/1365489671) | 7.94 | 1761.52 | 221.74 | 200 |
| [fully improved BSP engine (pirate edition)](https://scratch.mit.edu/projects/1180193493) | 7.75 | 1977.57 | 255.13 | 300 |
| [floating island testmap](https://scratch.mit.edu/projects/1380534348) | 7.72 | 2999.24 | 388.48 | 300 |
| [3D Open World](https://scratch.mit.edu/projects/307476661) | 7.68 | 369.68 | 48.13 | 300 |
| [棒人間の組手! v1.15c](https://scratch.mit.edu/projects/1095218133) | 7.63 | 4115.72 | 539.37 | 300 |
| [Night Owl 3D Engine v1.2](https://scratch.mit.edu/projects/1370046308) | 7.59 | 1423.75 | 187.62 | 50 |
| [solidus3](https://scratch.mit.edu/projects/1321736078) | 7.56 | 1304.41 | 172.61 | 13 |
| [Star Fox](https://scratch.mit.edu/projects/1275836710) | 7.11 | 881.63 | 123.94 | 300 |
| [Parallax Occlusion Mapping Raytracer](https://scratch.mit.edu/projects/641038667) | 6.97 | 7996.24 | 1147.29 | 200 |
| [3D Engine v.Proto5 With Moving Cube!](https://scratch.mit.edu/projects/1317166134) | 6.81 | 935.81 | 137.41 | 300 |
| [Particle Lenia](https://scratch.mit.edu/projects/1059423894) | 6.66 | 1846.98 | 277.28 | 300 |
| [Adonis 3D Engine](https://scratch.mit.edu/projects/899032011) | 6.65 | 4194.61 | 630.50 | 300 |
| [Conway's game of life V9.9 \[featuring Hashlife\]](https://scratch.mit.edu/projects/1143869507) | 6.58 | 7943.56 | 1208.12 | 300 |
| [Super Fast Terrain Renderer](https://scratch.mit.edu/projects/853184875) | 6.51 | 7018.09 | 1078.79 | 200 |
| [Force2D v3.1.1 - Physics Engine for Games](https://scratch.mit.edu/projects/1311913398) | 6.49 | 405.14 | 62.39 | 300 |
| [TFG engine](https://scratch.mit.edu/projects/1379340903) | 6.43 | 8059.46 | 1252.83 | 263 |
| [3D fractal raymarcher & point cloud renderer \[read description\]](https://scratch.mit.edu/projects/404180855) | 6.10 | 630.26 | 103.37 | 300 |
| [Doom v0.2.4](https://scratch.mit.edu/projects/324569477) | 5.79 | 730.24 | 126.17 | 300 |
| [Brawl Stars ver7.3](https://scratch.mit.edu/projects/1122164995) | 5.79 | 1490.29 | 257.51 | 300 |
| [\[3D\] Rainy Atrium - Project Radon](https://scratch.mit.edu/projects/1064590313) | 5.64 | 6706.91 | 1189.18 | 200 |
| [LiDAR 3D v0.2](https://scratch.mit.edu/projects/1158534338) | 5.60 | 338.72 | 60.48 | 300 |
| [Handwritten Digit Recognition (Neural Network Demo)](https://scratch.mit.edu/projects/557412338) | 5.53 | 928.63 | 167.81 | 300 |
| [Minimal 3D Engine](https://scratch.mit.edu/projects/868871493) | 5.35 | 559.23 | 104.50 | 300 |
| [Mandelbrot 1e16 Zoom V7](https://scratch.mit.edu/projects/1293827690) | 5.33 | 1528.34 | 286.87 | 300 |
| [Greedy meshing](https://scratch.mit.edu/projects/1286075599) | 5.17 | 4649.73 | 898.84 | 80 |
| [Physics Playground v0.5](https://scratch.mit.edu/projects/1290458909) | 5.15 | 1379.55 | 267.95 | 300 |
| [3D: Marching Cubes](https://scratch.mit.edu/projects/1017250219) | 5.09 | 1489.01 | 292.38 | 300 |
| [Raycasting Engine v0.9: Shadows, Lighting, Mip-Mapping, Spatial Sound, and Color Correction](https://scratch.mit.edu/projects/888694096) | 4.97 | 5914.50 | 1190.28 | 120 |
| [Minecraft v1.0](https://scratch.mit.edu/projects/895132505) | 4.97 | 4323.53 | 870.37 | 300 |
| [FIXED!!! - Mario Kart 7!](https://scratch.mit.edu/projects/1240256095) | 4.90 | 3321.40 | 677.47 | 50 |
| [Perlin Noise 3D Terrain Engine](https://scratch.mit.edu/projects/659678903) | 4.81 | 4903.57 | 1019.18 | 300 |
| [Razex](https://scratch.mit.edu/projects/1225004602) | 4.79 | 2238.27 | 467.78 | 20 |
| [Landscape generation](https://scratch.mit.edu/projects/164324717) | 4.75 | 542.24 | 114.06 | 300 |
| [༺❖ IsoCore 3D Engine ❖༻ v2.00 demo](https://scratch.mit.edu/projects/1352288935) | 4.71 | 1146.11 | 243.32 | 300 |
| [Hybrid Rendering Test - 3D Engine](https://scratch.mit.edu/projects/1350354165) | 4.59 | 256.49 | 55.82 | 300 |
| [light and shadows](https://scratch.mit.edu/projects/1258519583) | 4.27 | 5129.04 | 1201.89 | 120 |
| [core engine lighting test](https://scratch.mit.edu/projects/1296876499) | 4.13 | 5797.57 | 1403.31 | 200 |
| [Full raytracer! (with reflections, textures, cube intersection and more) v1.1](https://scratch.mit.edu/projects/422631818) | 4.07 | 6277.39 | 1542.82 | 200 |
| [Textured 3D Half-Life Room Renderer](https://scratch.mit.edu/projects/1351734033) | 4.02 | 2885.12 | 717.52 | 50 |
| [Glue3D Maze Demo](https://scratch.mit.edu/projects/1312523445) | 3.97 | 6278.24 | 1582.15 | 300 |
| [Navier Stokes Fluid Simulation](https://scratch.mit.edu/projects/475073453) | 3.97 | 4931.75 | 1243.13 | 300 |
| [Fast 3D Minecraft Engine](https://scratch.mit.edu/projects/825356154) | 3.90 | 2924.79 | 749.22 | 120 |
| [Fluid Simulation](https://scratch.mit.edu/projects/1045449083) | 3.85 | 1175.30 | 305.43 | 300 |
| [Mandelbrot Fractal Explorer](https://scratch.mit.edu/projects/435842045) | 3.75 | 4775.49 | 1271.61 | 120 |
| [Glue3D Drifting Place](https://scratch.mit.edu/projects/1316442688) | 3.73 | 6523.78 | 1746.47 | 200 |
| [Wave simulation 2D](https://scratch.mit.edu/projects/1305120382) | 3.69 | 4683.93 | 1267.47 | 80 |
| [NES Emulator v1.1.1](https://scratch.mit.edu/projects/650322979) | 3.63 | 8001.05 | 2203.01 | 300 |
| [Rope Physics v3.6.6](https://scratch.mit.edu/projects/443393622) | 3.61 | 228.59 | 63.26 | 300 |
| [fungamer's Sorting Visualizer (WIP)](https://scratch.mit.edu/projects/433569653) | 3.52 | 35.74 | 10.16 | 300 |
| [FLOW (Infinity LDR Pipeline)](https://scratch.mit.edu/projects/1333527871) | 3.28 | 4115.22 | 1254.51 | 1 |
| [3d Terrain Raycaster v1.1](https://scratch.mit.edu/projects/444263092) | 3.28 | 3625.15 | 1105.73 | 120 |
| [core engine v0.55 light baking](https://scratch.mit.edu/projects/1318111175) | 3.27 | 4231.00 | 1292.00 | 80 |
| [BBC Model B Emulator (with 60+ games)](https://scratch.mit.edu/projects/531881458) | 3.24 | 1032.40 | 318.65 | 300 |
| [computational fluid dynamics](https://scratch.mit.edu/projects/1334795094) | 3.21 | 744.53 | 231.59 | 300 |
| [Zend Space \| Engine Ver.1.0](https://scratch.mit.edu/projects/1220329768) | 3.12 | 2704.32 | 867.12 | 8 |
| [FLIP Fluid Simulation v1.0.1](https://scratch.mit.edu/projects/1328847517) | 3.04 | 4595.78 | 1509.55 | 300 |
| [Shadow Volumes (Alpha) T2](https://scratch.mit.edu/projects/833676017) | 2.88 | 1687.98 | 585.06 | 300 |
| [Voxel Space Rendering Technique Demo](https://scratch.mit.edu/projects/416660452) | 2.84 | 2010.26 | 708.73 | 80 |
| [Flow field pathfinding](https://scratch.mit.edu/projects/621621130) | 2.71 | 5940.43 | 2190.63 | 300 |
| [Camping (G3D Gamejam)](https://scratch.mit.edu/projects/1334002708) | 2.64 | 6709.44 | 2545.38 | 200 |
| [Limbus](https://scratch.mit.edu/projects/1077410788) | 2.42 | 6992.26 | 2893.26 | 120 |
| [3D! Minecraft ver5.1](https://scratch.mit.edu/projects/1374443005) | 2.41 | 6142.29 | 2551.53 | 30 |
| [Minecraft 3D Survival / マイクラ 3D Infdev V9.8](https://scratch.mit.edu/projects/1054611511) | 2.31 | 2603.72 | 1129.47 | 120 |
| [Real-world Terrain Renderer](https://scratch.mit.edu/projects/395531778) | 2.24 | 1087.76 | 486.32 | 8 |
| [NES Emulator](https://scratch.mit.edu/projects/1299262881) | 2.12 | 5889.64 | 2772.33 | 120 |
| [(3D) Minecraft v1.3](https://scratch.mit.edu/projects/1380927749) | 2.06 | 1473.09 | 716.12 | 20 |
| [Minecraft engine V3](https://scratch.mit.edu/projects/867983718) | 1.78 | 1580.62 | 886.28 | 8 |
| [Ray Tracing](https://scratch.mit.edu/projects/868607896) | 1.55 | 976.18 | 629.90 | 8 |
| [3d animating using my new engine (for dinosu's contest)](https://scratch.mit.edu/projects/716722907) | 1.53 | 1512.05 | 986.30 | 300 |
| [Quicksort benchmark](https://scratch.mit.edu/projects/310372816) | 1.43 | 4010.48 | 2812.96 | 120 |
| [Minecraft VCBT](https://scratch.mit.edu/projects/1314014925) | 1.26 | 6.57 | 5.21 | 300 |

### 集計から外した 17 本

| 作品 | TurboWarp ms | FastWarp ms | 比較フレーム | 除外の理由 |
| --- | ---: | ---: | ---: | --- |
| [Updated Scratch Emulator v0.30.0](https://scratch.mit.edu/projects/290745095) | 6.17 | 2.45 | 300 | フレーム 30 で状態不一致（Stage list Script\[30\]） |
| [3D Platformer ✦ Demo v1.91 by TimMcCool](https://scratch.mit.edu/projects/412608359) | 386.28 | 7.19 | 300 | フレーム 2 で状態不一致（clone Counter Bg visible） |
| [Terraria 1.0.3](https://scratch.mit.edu/projects/622435399) | 1147.98 | 267.14 | 200 | フレーム 205 で打ち切り |
| [3D Mario Kart DS Shroom Ridge Demo](https://scratch.mit.edu/projects/773642546) | 119.61 | 84.59 | 5 | フレーム 7 で打ち切り |
| [Bob-omb Battlefield 3D 0.9.3 (with texture blurring !)](https://scratch.mit.edu/projects/775204207) | 4477.54 | 797.96 | 120 | フレーム 1 で状態不一致（sprite 3D engine size） |
| [Lambda Engine v19](https://scratch.mit.edu/projects/833606383) | 91.11 | 50.09 | 5 | フレーム 7 で打ち切り |
| [3D Island Explorer](https://scratch.mit.edu/projects/862705220) | 4590.73 | 455.75 | 300 | フレーム 1 で状態不一致（sprite 3DE variable Water level） |
| [Tomb of the Mask](https://scratch.mit.edu/projects/996379166) | 11.18 | 5.59 | 300 | フレーム 2 で状態不一致（sprite Game UI effect color） |
| [Goopy Tech Demo](https://scratch.mit.edu/projects/1146991627) | 320.48 | 184.42 | 200 | フレーム 20 で状態不一致（Stage list # Texture \| Data\[4640\]） |
| [Linux 6.1.14-rv32ima On Scratch](https://scratch.mit.edu/projects/1201938491) | 34.79 | 24.21 | 3 | フレーム 5 で打ち切り |
| [Zang](https://scratch.mit.edu/projects/1206998961) | 329.14 | 205.50 | 200 | フレーム 20 で状態不一致（Stage list # Texture \| Data\[4640\]） |
| [Planet Gen 3D](https://scratch.mit.edu/projects/1252872479) | - | - | - | 比較対象なし |
| [Supper](https://scratch.mit.edu/projects/1253944873) | 255.11 | 152.07 | 120 | フレーム 13 で状態不一致（Stage list # \| Texture \| Data\[166\]） |
| [SGBE Gameboy emulator V1.20](https://scratch.mit.edu/projects/1274137785) | 1698.95 | 468.63 | 300 | フレーム 200 で状態不一致（Stage variable frameskip thing） |
| [Pixel Physics Sandbox (Work In Progress)](https://scratch.mit.edu/projects/1330686165) | 7.11 | 3.42 | 300 | フレーム 2 で状態不一致（sprite Sprite4 visible） |
| [FLUX (Infinity HDR Pipeline)](https://scratch.mit.edu/projects/1369908246) | 4147.10 | 1511.74 | 30 | フレーム 65 で打ち切り |
| [Pico8 Hit8ox](https://scratch.mit.edu/projects/1380923071) | 389.72 | 7.82 | 300 | フレーム 80 で状態不一致（Stage list animx\[418\]） |

## 2. 実作品 127 本の 1 フレームの時間（計算と描画、対 TurboWarp）

- 計測: 2026 年 12 月 25 日、コミット `c4786ce1`、Google Colab の Tesla T4、Chromium（ANGLE / OpenGL ES）
- 作品・入力・乱数・時計は 1 と同じです。毎フレーム描画し、GPU が描き終わるまで待った時間も含めました。作品ごとに 2 回ずつ測り、短いほうを使っています。
- 状態が一致しているフレームだけを比べ、最初の 1 フレーム（絵の取り込みなど）は別に集計しました。

| 項目 | 幾何平均 | 中央値 | 最小 | 最大 | TurboWarp より遅い作品 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 フレーム全体 | 3.50 倍 | 3.74 倍 | 0.64 倍 | 30.4 倍 | 1 本 |
| 計算だけ | 5.84 倍 | 5.73 倍 | 1.15 倍 | 52.0 倍 | 0 本 |
| 描画だけ | 1.19 倍 | 1.12 倍 | 0.41 倍 | 3.6 倍 | 43 本 |
| 最初の 1 フレーム | 1.74 倍 | 1.74 倍 | 0.16 倍 | 8.5 倍 | 17 本 |

- 1 フレームの平均が 16.7 ms（60 fps の 1 フレーム）を超えた作品は、TurboWarp が 51 本、FastWarp が 11 本でした。
- 「描画だけ」は目安です。ペンのスタンプを描く時間が TurboWarp では計算側に、FastWarp では描画側に入ることがあり、何も描かないときの GPU の待ち時間も違います（中央値で 0.86 ms と 0.20 ms）。比較には 1 フレーム全体を使ってください。
- 除外: 18 本（時間内に終わらない 7 本、状態の一致したフレームが 10 未満 11 本）
- 最初の 1 フレームは計測用の再生での値です。実際のページとは絵を準備するタイミングが違うため、変わることがあります。

<details>
<summary>比較した 127 本（1 フレームの平均 ms）</summary>

| 作品 | 倍率 | TurboWarp 全体 | FastWarp 全体 | TurboWarp 描画 | FastWarp 描画 | TurboWarp 最初 | FastWarp 最初 | フレーム |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [Image Editor](https://scratch.mit.edu/projects/552647396) | 30.36 | 38.59 | 1.27 | 2.00 | 0.55 | 94.4 | 63.5 | 242 |
| [Textured 3D Half-Life Room Rendere](https://scratch.mit.edu/projects/1351734033) | 8.91 | 163.88 | 18.39 | 2.73 | 1.95 | 407.0 | 70.2 | 18 |
| [The Ninja 3D](https://scratch.mit.edu/projects/393464757) | 8.83 | 9.65 | 1.09 | 1.97 | 0.87 | 200.4 | 68.1 | 300 |
| [Raycaster engine V1.1](https://scratch.mit.edu/projects/743194173) | 8.21 | 127.48 | 15.53 | 5.21 | 4.23 | 298.5 | 143.5 | 59 |
| [Flow field pathfinding](https://scratch.mit.edu/projects/621621130) | 8.12 | 30.08 | 3.70 | 1.50 | 0.62 | 520.6 | 81.8 | 236 |
| [\[Version 1.9\] Wireframe Modelling ](https://scratch.mit.edu/projects/1321947108) | 7.64 | 33.79 | 4.43 | 1.90 | 1.59 | 256.0 | 126.4 | 252 |
| [Tipsify Sort](https://scratch.mit.edu/projects/1077950807) | 7.58 | 11.00 | 1.45 | 2.03 | 0.78 | 4407.1 | 519.9 | 136 |
| [Twice Faster Span Tree 3D BSP Rast](https://scratch.mit.edu/projects/1305706613) | 7.29 | 60.17 | 8.25 | 3.07 | 2.45 | 44.4 | 53.4 | 134 |
| [skybox ](https://scratch.mit.edu/projects/1257558625) | 7.04 | 64.36 | 9.14 | 2.98 | 1.56 | 273.8 | 58.7 | 134 |
| [FIXED!!! - Mario Kart 7!](https://scratch.mit.edu/projects/1240256095) | 6.66 | 133.45 | 20.03 | 0.95 | 0.61 | 231.9 | 186.4 | 21 |
| [Raycasting Engine v0.9: Shadows, L](https://scratch.mit.edu/projects/888694096) | 6.58 | 131.71 | 20.01 | 3.73 | 2.01 | 179.8 | 88.5 | 56 |
| [Greedy meshing](https://scratch.mit.edu/projects/1286075599) | 6.21 | 99.02 | 15.94 | 2.32 | 1.68 | 61.0 | 26.7 | 58 |
| [3D Textured Engine V1.2](https://scratch.mit.edu/projects/1229439093) | 6.20 | 86.42 | 13.95 | 3.83 | 2.23 | 89.3 | 92.6 | 98 |
| [Dolphin 3D Engine V 7.0](https://scratch.mit.edu/projects/1252864080) | 6.14 | 51.98 | 8.46 | 2.54 | 1.39 | 252.2 | 117.6 | 67 |
| [Particle Lenia](https://scratch.mit.edu/projects/1059423894) | 6.04 | 11.96 | 1.98 | 2.07 | 0.73 | 61.2 | 43.4 | 300 |
| [solidus3](https://scratch.mit.edu/projects/1321736078) | 5.77 | 69.13 | 11.98 | 2.62 | 1.53 | 417.6 | 90.6 | 45 |
| [(ACCELERATION) Factory Building \[3](https://scratch.mit.edu/projects/1297090962) | 5.69 | 16.60 | 2.92 | 1.69 | 0.76 | 105.2 | 42.0 | 300 |
| [Voxel Space Rendering Technique De](https://scratch.mit.edu/projects/416660452) | 5.67 | 69.42 | 12.25 | 3.74 | 2.44 | 64.4 | 35.3 | 142 |
| [Night Owl 3D Engine v1.2](https://scratch.mit.edu/projects/1370046308) | 5.50 | 52.63 | 9.57 | 1.25 | 1.23 | 36.8 | 36.3 | 58 |
| [Factory Building 3D](https://scratch.mit.edu/projects/773175240) | 5.41 | 13.59 | 2.51 | 1.64 | 0.97 | 94.2 | 75.5 | 300 |
| [NES Emulator v1.1.1](https://scratch.mit.edu/projects/650322979) | 5.30 | 72.20 | 13.62 | 2.48 | 1.61 | 494.8 | 580.5 | 128 |
| [Solidus 3d engine 1.1 (BSP)](https://scratch.mit.edu/projects/964662050) | 5.28 | 10.86 | 2.05 | 1.02 | 0.99 | 61.7 | 29.2 | 300 |
| [logic gates circuit simulator v1](https://scratch.mit.edu/projects/1317572112) | 5.27 | 5.05 | 0.96 | 1.63 | 0.72 | 157.9 | 55.6 | 300 |
| [3D graphing calculator](https://scratch.mit.edu/projects/973800483) | 5.22 | 58.15 | 11.15 | 2.51 | 1.52 | 222.6 | 79.2 | 158 |
| [Tachyon 2 Final Update](https://scratch.mit.edu/projects/839537501) | 5.21 | 27.96 | 5.37 | 2.58 | 3.67 | 98.8 | 44.5 | 285 |
| [Full raytracer! (with reflections,](https://scratch.mit.edu/projects/422631818) | 5.18 | 37.45 | 7.23 | 1.03 | 0.72 | 61.9 | 25.2 | 190 |
| [Shorebound](https://scratch.mit.edu/projects/1128672364) | 5.14 | 44.21 | 8.60 | 1.79 | 1.99 | 21.7 | 138.5 | 203 |
| [Planet Earth 3D](https://scratch.mit.edu/projects/715544284) | 5.09 | 12.07 | 2.37 | 1.43 | 0.69 | 361.8 | 228.2 | 300 |
| [3D! Minecraft ver5.1](https://scratch.mit.edu/projects/1374443005) | 5.01 | 97.93 | 19.56 | 6.31 | 4.45 | 4657.0 | 2340.6 | 50 |
| [Pico8 Hit8ox](https://scratch.mit.edu/projects/1380923071) | 4.99 | 8.09 | 1.62 | 1.34 | 1.09 | 29.0 | 18.1 | 300 |
| [core engine v0.55 light baking](https://scratch.mit.edu/projects/1318111175) | 4.98 | 114.24 | 22.95 | 2.00 | 1.49 | 105.9 | 86.2 | 34 |
| [reflections ](https://scratch.mit.edu/projects/1236379243) | 4.93 | 80.07 | 16.25 | 2.31 | 1.70 | 391.0 | 82.3 | 69 |
| [core engine lighting test](https://scratch.mit.edu/projects/1296876499) | 4.88 | 41.38 | 8.47 | 2.50 | 2.68 | 287.0 | 76.8 | 189 |
| [Parallax Occlusion Mapping Raytrac](https://scratch.mit.edu/projects/641038667) | 4.81 | 50.04 | 10.41 | 2.12 | 2.04 | 47.1 | 48.9 | 115 |
| [Atrium \[3D\]](https://scratch.mit.edu/projects/884489591) | 4.80 | 31.70 | 6.60 | 3.49 | 2.11 | 55.5 | 60.5 | 237 |
| [Nuclear Power Plant \[3D\]](https://scratch.mit.edu/projects/861549676) | 4.76 | 22.99 | 4.83 | 3.10 | 1.85 | 313.4 | 137.1 | 265 |
| [Pretty fast 3D renderer v2.5.9](https://scratch.mit.edu/projects/1137819146) | 4.76 | 7.11 | 1.49 | 1.09 | 0.74 | 52.8 | 66.6 | 300 |
| [Razex](https://scratch.mit.edu/projects/1225004602) | 4.66 | 154.69 | 33.21 | 4.44 | 6.69 | 386.4 | 85.7 | 21 |
| [floating island testmap](https://scratch.mit.edu/projects/1380534348) | 4.64 | 20.30 | 4.38 | 2.02 | 1.55 | 56.7 | 33.4 | 300 |
| [Fast 3D Minecraft Engine](https://scratch.mit.edu/projects/825356154) | 4.59 | 49.69 | 10.83 | 2.28 | 2.55 | 82.2 | 52.3 | 90 |
| [Update](https://scratch.mit.edu/projects/919542967) | 4.47 | 20.18 | 4.51 | 5.46 | 3.65 | 36.7 | 17.5 | 300 |
| [SGBE Gameboy emulator V1.20](https://scratch.mit.edu/projects/1274137785) | 4.35 | 26.58 | 6.11 | 1.18 | 0.63 | 65.1 | 23.6 | 120 |
| [3d Terrain Raycaster v1.1](https://scratch.mit.edu/projects/444263092) | 4.29 | 63.00 | 14.70 | 1.46 | 0.92 | 91.7 | 77.1 | 138 |
| [3D: Marching Cubes](https://scratch.mit.edu/projects/1017250219) | 4.28 | 6.71 | 1.57 | 0.76 | 0.45 | 290.9 | 139.1 | 300 |
| [_BEST TRIANGLE RENDERER v1.2](https://scratch.mit.edu/projects/1365489671) | 4.14 | 11.41 | 2.76 | 2.96 | 2.06 | 519.6 | 182.2 | 300 |
| [3d intro for charfx](https://scratch.mit.edu/projects/869062441) | 4.09 | 11.75 | 2.87 | 1.91 | 2.10 | 35.8 | 23.8 | 300 |
| [Super Fast Terrain Renderer](https://scratch.mit.edu/projects/853184875) | 4.08 | 49.69 | 12.16 | 2.36 | 2.39 | 288.8 | 160.9 | 152 |
| [TFG engine](https://scratch.mit.edu/projects/1379340903) | 4.07 | 30.37 | 7.45 | 2.23 | 1.47 | 282.5 | 95.2 | 197 |
| [Navier Stokes Fluid Simulation](https://scratch.mit.edu/projects/475073453) | 4.07 | 22.21 | 5.46 | 1.24 | 0.67 | 16.7 | 13.3 | 300 |
| [\[3D\] Rainy Atrium - Project Radon](https://scratch.mit.edu/projects/1064590313) | 4.02 | 41.72 | 10.37 | 2.31 | 1.26 | 238.1 | 94.0 | 126 |
| [Perlin Noise 3D Terrain Engine](https://scratch.mit.edu/projects/659678903) | 4.00 | 22.43 | 5.60 | 1.58 | 0.95 | 34.1 | 33.7 | 298 |
| [Animdustry](https://scratch.mit.edu/projects/600000221) | 3.98 | 6.08 | 1.53 | 1.12 | 1.22 | 51.3 | 31.4 | 300 |
| [3D tank test](https://scratch.mit.edu/projects/1314978337) | 3.94 | 11.38 | 2.89 | 1.44 | 2.10 | 207.0 | 169.3 | 300 |
| [\[WIP\] 3D .Obj Renderer 3D Engine M](https://scratch.mit.edu/projects/679427268) | 3.93 | 4.27 | 1.09 | 0.71 | 0.83 | 48.0 | 37.0 | 300 |
| [Scratch Flight Simulator X - A 3D ](https://scratch.mit.edu/projects/821524636) | 3.91 | 6.20 | 1.58 | 1.24 | 1.21 | 36.2 | 17.1 | 300 |
| [FLIP Fluid Simulation v1.0.1](https://scratch.mit.edu/projects/1328847517) | 3.90 | 28.31 | 7.26 | 1.50 | 0.73 | 14.9 | 15.2 | 297 |
| [Adonis 3D Engine](https://scratch.mit.edu/projects/899032011) | 3.90 | 12.21 | 3.13 | 0.92 | 1.11 | 194.1 | 136.6 | 300 |
| [\[3D\] v1.0.0 Crumbdustry - Duck Con](https://scratch.mit.edu/projects/1333224299) | 3.90 | 11.04 | 2.83 | 1.86 | 1.82 | 171.2 | 166.5 | 300 |
| [Wave simulation 2D](https://scratch.mit.edu/projects/1305120382) | 3.88 | 53.73 | 13.84 | 1.16 | 0.97 | 189.1 | 43.0 | 52 |
| [light and shadows](https://scratch.mit.edu/projects/1258519583) | 3.85 | 60.61 | 15.75 | 1.60 | 0.99 | 241.5 | 63.9 | 93 |
| [Physics Engine 3D](https://scratch.mit.edu/projects/1380536251) | 3.76 | 4.52 | 1.20 | 1.51 | 0.86 | 49.4 | 32.2 | 300 |
| [Conway's game of life V9.9 \[featur](https://scratch.mit.edu/projects/1143869507) | 3.74 | 21.88 | 5.85 | 1.65 | 0.77 | 94.1 | 72.4 | 300 |
| [Real-world Terrain Renderer](https://scratch.mit.edu/projects/395531778) | 3.74 | 93.12 | 24.93 | 2.60 | 3.37 | 501.3 | 202.0 | 30 |
| [Glue3D Maze Demo](https://scratch.mit.edu/projects/1312523445) | 3.74 | 30.00 | 8.03 | 1.35 | 1.22 | 36.2 | 19.6 | 253 |
| [Colour Wheel 3d Interactive - Expl](https://scratch.mit.edu/projects/468394941) | 3.65 | 6.42 | 1.76 | 0.85 | 0.80 | 74.4 | 57.5 | 300 |
| [Shadow Volumes (Alpha) T2 ](https://scratch.mit.edu/projects/833676017) | 3.62 | 9.32 | 2.57 | 1.50 | 0.90 | 79.3 | 45.5 | 300 |
| [Minecraft 3D Survival / マイクラ 3D In](https://scratch.mit.edu/projects/1054611511) | 3.57 | 62.14 | 17.41 | 1.75 | 1.75 | 73.8 | 56.3 | 150 |
| [Road Network Designer & Traffic Si](https://scratch.mit.edu/projects/486632504) | 3.56 | 10.62 | 2.98 | 1.69 | 0.98 | 296.1 | 133.5 | 300 |
| [LumaCore 3D Engine v2.4.8.9](https://scratch.mit.edu/projects/1248526359) | 3.53 | 9.76 | 2.77 | 1.78 | 2.06 | 154.0 | 87.2 | 300 |
| [Raycaster](https://scratch.mit.edu/projects/414675446) | 3.44 | 3.70 | 1.08 | 0.78 | 0.72 | 37.1 | 16.9 | 300 |
| [Minecraft v1.0](https://scratch.mit.edu/projects/895132505) | 3.37 | 12.94 | 3.84 | 0.82 | 0.78 | 156.8 | 40.4 | 300 |
| [Glue3D Drifting Place](https://scratch.mit.edu/projects/1316442688) | 3.37 | 45.65 | 13.55 | 1.43 | 1.86 | 165.8 | 62.1 | 193 |
| [Minimal 3D Engine](https://scratch.mit.edu/projects/868871493) | 3.36 | 2.90 | 0.86 | 0.70 | 0.50 | 86.4 | 41.5 | 300 |
| [computational fluid dynamics](https://scratch.mit.edu/projects/1334795094) | 3.35 | 7.45 | 2.23 | 0.70 | 0.63 | 31.8 | 13.5 | 300 |
| [Slopper 3D](https://scratch.mit.edu/projects/1353042777) | 3.31 | 7.31 | 2.21 | 2.43 | 1.62 | 40.0 | 123.3 | 300 |
| [Updated Scratch Emulator v0.30.0](https://scratch.mit.edu/projects/290745095) | 3.30 | 2.40 | 0.73 | 0.67 | 0.50 | 21.6 | 13.7 | 300 |
| [Mandelbrot Fractal Explorer](https://scratch.mit.edu/projects/435842045) | 3.26 | 65.98 | 20.25 | 1.75 | 1.76 | 76.0 | 36.0 | 69 |
| [Mandelbrot 1e16 Zoom V7](https://scratch.mit.edu/projects/1293827690) | 3.25 | 6.60 | 2.03 | 0.71 | 0.74 | 19.7 | 15.0 | 300 |
| [\[Discontinued\] 3D Obj Importer](https://scratch.mit.edu/projects/425324462) | 3.21 | 5.63 | 1.75 | 0.74 | 0.58 | 62.0 | 29.2 | 300 |
| [3D BSP (suzanne demo)](https://scratch.mit.edu/projects/781230144) | 3.17 | 4.79 | 1.51 | 0.77 | 0.88 | 137.8 | 98.8 | 300 |
| [Camping (G3D Gamejam)](https://scratch.mit.edu/projects/1334002708) | 3.07 | 38.82 | 12.64 | 1.50 | 1.60 | 42.6 | 39.4 | 171 |
| [Nyctophobia Demo](https://scratch.mit.edu/projects/1064904414) | 3.07 | 8.28 | 2.70 | 1.50 | 2.22 | 19.6 | 26.7 | 300 |
| [fully improved BSP engine (pirate ](https://scratch.mit.edu/projects/1180193493) | 3.06 | 7.35 | 2.40 | 0.95 | 1.06 | 48.6 | 34.9 | 300 |
| [3D fractal raymarcher & point clou](https://scratch.mit.edu/projects/404180855) | 3.03 | 2.68 | 0.88 | 0.73 | 0.61 | 29.1 | 20.3 | 300 |
| [\[WIP\] 3D Starfox 3D Corneria Demo](https://scratch.mit.edu/projects/679978803) | 3.02 | 4.10 | 1.36 | 0.76 | 0.81 | 87.2 | 55.1 | 300 |
| [棒人間の組手! v1.15c](https://scratch.mit.edu/projects/1095218133) | 3.01 | 12.02 | 3.99 | 2.46 | 2.20 | 109.7 | 118.1 | 300 |
| [3D Wireframe Landmarks](https://scratch.mit.edu/projects/727212640) | 2.97 | 3.08 | 1.04 | 0.64 | 0.67 | 80.0 | 35.6 | 300 |
| [Quicksort benchmark](https://scratch.mit.edu/projects/310372816) | 2.94 | 61.50 | 20.92 | 0.59 | 0.47 | 35.4 | 35.5 | 52 |
| [Fluid Simulation](https://scratch.mit.edu/projects/1045449083) | 2.93 | 5.76 | 1.96 | 0.68 | 0.67 | 34.1 | 17.0 | 300 |
| [༺❖ IsoCore 3D Engine ❖༻ v2.00 demo](https://scratch.mit.edu/projects/1352288935) | 2.88 | 6.63 | 2.31 | 0.73 | 0.53 | 40.2 | 29.2 | 300 |
| [Doom v0.2.4](https://scratch.mit.edu/projects/324569477) | 2.84 | 3.17 | 1.12 | 0.79 | 0.77 | 213.5 | 109.2 | 300 |
| [GDR: MrBeast Challenge](https://scratch.mit.edu/projects/930126964) | 2.78 | 9.57 | 3.44 | 2.50 | 2.15 | 312.3 | 150.7 | 300 |
| [Physics Playground v0.5](https://scratch.mit.edu/projects/1290458909) | 2.54 | 6.30 | 2.48 | 1.09 | 1.45 | 45.5 | 55.4 | 300 |
| [3D Editor](https://scratch.mit.edu/projects/360865219) | 2.46 | 2.29 | 0.93 | 0.69 | 0.68 | 15.9 | 14.7 | 300 |
| [✽ Cud v2 (Route-Based Scratch AI/T](https://scratch.mit.edu/projects/1378604841) | 2.44 | 2.47 | 1.01 | 0.84 | 0.75 | 55.5 | 16.5 | 300 |
| [3D BSP demo](https://scratch.mit.edu/projects/779272331) | 2.38 | 2.70 | 1.13 | 0.69 | 0.83 | 111.8 | 42.2 | 300 |
| [Dave's Tube 100% Pen](https://scratch.mit.edu/projects/428363521) | 2.38 | 2.90 | 1.22 | 0.97 | 0.85 | 22.9 | 11.6 | 300 |
| [3D Engine v.Proto5 With Moving Cub](https://scratch.mit.edu/projects/1317166134) | 2.34 | 5.18 | 2.21 | 0.89 | 0.99 | 68.3 | 43.7 | 300 |
| [Skybox v2.3](https://scratch.mit.edu/projects/928934398) | 2.33 | 3.90 | 1.68 | 0.83 | 1.42 | 51.7 | 22.0 | 300 |
| [3D engine & bsp engine ver.MAX!](https://scratch.mit.edu/projects/1368517951) | 2.31 | 2.53 | 1.10 | 0.99 | 0.75 | 80.4 | 19.1 | 300 |
| [Force2D v3.1.1 - Physics Engine fo](https://scratch.mit.edu/projects/1311913398) | 2.31 | 2.73 | 1.18 | 0.73 | 0.89 | 63.0 | 58.4 | 300 |
| [Scratch Bloons TD](https://scratch.mit.edu/projects/318213127) | 2.30 | 4.55 | 1.98 | 2.56 | 1.59 | 76.0 | 78.8 | 300 |
| [Hybrid Rendering Test - 3D Engine](https://scratch.mit.edu/projects/1350354165) | 2.29 | 3.07 | 1.34 | 0.78 | 0.80 | 27.1 | 13.8 | 300 |
| [NES Emulator](https://scratch.mit.edu/projects/1299262881) | 2.29 | 86.93 | 38.04 | 13.28 | 8.12 | 99.4 | 55.9 | 89 |
| [3D engine v6.1](https://scratch.mit.edu/projects/1218578255) | 2.28 | 4.10 | 1.80 | 1.08 | 1.30 | 79.8 | 36.4 | 300 |
| [AI Doodle Detector (Neural Network](https://scratch.mit.edu/projects/1044907724) | 2.26 | 3.54 | 1.57 | 0.89 | 0.70 | 63.5 | 44.2 | 300 |
| [Star Fox](https://scratch.mit.edu/projects/1275836710) | 2.23 | 4.97 | 2.23 | 0.96 | 1.11 | 24.9 | 20.1 | 300 |
| [LiDAR 3D v0.2](https://scratch.mit.edu/projects/1158534338) | 2.17 | 2.20 | 1.01 | 0.67 | 0.68 | 52.5 | 27.0 | 300 |
| [Surface2D v1.0.0 - Physics Engine ](https://scratch.mit.edu/projects/1320903729) | 2.16 | 3.29 | 1.52 | 0.79 | 1.04 | 13.4 | 14.9 | 300 |
| [3D Open World ](https://scratch.mit.edu/projects/307476661) | 2.14 | 2.21 | 1.03 | 0.77 | 0.74 | 40.1 | 24.5 | 300 |
| [Crouton Fishing \|\| v1.2c \|\| Mobile](https://scratch.mit.edu/projects/1240409773) | 2.10 | 6.82 | 3.25 | 3.35 | 2.68 | 140.9 | 56.7 | 300 |
| [Rope Physics v3.6.6](https://scratch.mit.edu/projects/443393622) | 2.00 | 2.11 | 1.05 | 0.69 | 0.72 | 55.8 | 38.4 | 300 |
| [Gears / Cogs Simulation 100 % Pen ](https://scratch.mit.edu/projects/548530933) | 1.92 | 2.98 | 1.55 | 0.69 | 0.76 | 32.9 | 34.4 | 300 |
| [3D Tilt Maze](https://scratch.mit.edu/projects/714869495) | 1.86 | 2.24 | 1.20 | 0.76 | 0.93 | 78.2 | 59.8 | 300 |
| [Landscape generation](https://scratch.mit.edu/projects/164324717) | 1.82 | 2.91 | 1.60 | 0.89 | 0.85 | 23.5 | 15.9 | 300 |
| [Sand and Water v3.3](https://scratch.mit.edu/projects/206806888) | 1.81 | 1.66 | 0.92 | 0.59 | 0.69 | 132.1 | 60.0 | 300 |
| [Goopy Tech Demo](https://scratch.mit.edu/projects/1146991627) | 1.74 | 19.48 | 11.22 | 1.01 | 2.48 | 26.1 | 10.3 | 20 |
| [2D Physics Engine](https://scratch.mit.edu/projects/481420453) | 1.68 | 0.96 | 0.57 | 0.46 | 0.42 | 55.3 | 60.3 | 300 |
| [Zang](https://scratch.mit.edu/projects/1206998961) | 1.66 | 11.87 | 7.15 | 0.96 | 1.36 | 15.6 | 15.6 | 30 |
| [Free Body Physics Simulation](https://scratch.mit.edu/projects/588966846) | 1.61 | 1.46 | 0.90 | 0.73 | 0.74 | 80.2 | 44.9 | 300 |
| [Brawl Stars  ver7.3](https://scratch.mit.edu/projects/1122164995) | 1.52 | 5.52 | 3.62 | 2.46 | 2.70 | 129.0 | 104.0 | 300 |
| [BBC Model B Emulator (with 60+ gam](https://scratch.mit.edu/projects/531881458) | 1.36 | 4.40 | 3.23 | 2.31 | 2.15 | 290.0 | 186.2 | 300 |
| [Handwritten Digit Recognition (Neu](https://scratch.mit.edu/projects/557412338) | 1.15 | 1.63 | 1.41 | 0.91 | 1.21 | 176.4 | 22.0 | 300 |
| [3d animating using my new engine (](https://scratch.mit.edu/projects/716722907) | 1.13 | 6.60 | 5.83 | 0.94 | 0.90 | 15.3 | 11.6 | 300 |
| [fungamer's Sorting Visualizer (WIP](https://scratch.mit.edu/projects/433569653) | 1.06 | 0.63 | 0.60 | 0.42 | 0.53 | 35.5 | 18.1 | 300 |
| [Minecraft VCBT](https://scratch.mit.edu/projects/1314014925) | 1.04 | 0.33 | 0.32 | 0.27 | 0.27 | 14.6 | 12.1 | 300 |
| [Python Interpreter V.1.0.0](https://scratch.mit.edu/projects/1352688600) | 0.64 | 0.56 | 0.87 | 0.38 | 0.82 | 36.8 | 35.4 | 300 |

</details>

## 3. ほかの Scratch ランタイムとの比較（ScratchBench）

![Applications 5 種目の処理速度の比較](compare.svg)

- 計測: [GitHub Actions の実行記録](https://github.com/rbstxt/fastwarp/actions/runs/51602203656)（2026 年 12 月 24 日、`bench/launch` コミット `465ef753`）
- 機械: GitHub Actions `ubuntu-24.04` 3 台（AMD EPYC 9V74 80-Core Processor / AMD EPYC 7763 64-Core Processor / AMD EPYC 9V45 96-Core Processor）
- 測り方: ScratchBench（コミット `526b1a37`）の `performance` スイートを、各台で全 6 ランタイム交互に 3 回ずつ実行。台ごとに中央値から対 TurboWarp 比を出し、3 台の幾何平均を取りました。計算結果のチェックサムは全ランタイムで一致しています。
- 比較対象: FastWarp Native、FastWarp（Web / Chrome）、xyo-cpp（ScratchBench 公式手順で導入、全モード計測のうち最速の既定モード）、sb3c（コミット `94b9d9a4`）、oscratchl（ScratchBench 公式手順 + OSL 30）、TurboWarp（Chrome 上の計測を 1.00 倍の基準、あわせて Node.js 上の公式実行も計測）
- ループ・変数・数学の小種目は定数畳み込みなどで数百〜数万倍になり誤解を招くため、README の図には実処理に近い Applications 5 種目を使っています。

### 分野別（Chrome 上の TurboWarp = 1.00）

| 分野 | FastWarp Native | FastWarp | xyo-cpp | sb3c | oscratchl | TurboWarp (Node.js) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Applications（5 種目） | 3.73 | 2.92 | 2.14 | 2.04 | 1.83 | 1.41 |
| Algorithms（6 種目） | 13.94 | 5.36 | 2.39 | 2.25 | 1.24 | 1.23 |
| Strings | 13.34 | 9.88 | 39.82 | 1.08 | 1.20 | 1.33 |
| Lists | 4.15 | 3.83 | 5.56 | 1.42 | 1.47 | 0.86 |

### Applications 5 種目の内訳（Chrome 上の TurboWarp = 1.00）

| 種目 | FastWarp Native | FastWarp | xyo-cpp | sb3c | oscratchl | TurboWarp (Node.js) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| AST 評価（app_ast） | 2.72 | 2.52 | 1.17 | 2.22 | 1.28 | 1.16 |
| Brainfuck インタプリタ（app_brainfuck） | 4.60 | 3.93 | 1.63 | 1.83 | 1.86 | 1.06 |
| ライフゲーム（app_life） | 8.15 | 5.69 | 6.68 | 2.64 | 3.27 | 3.48 |
| 3D 投影（app_projection） | 3.02 | 2.53 | 1.83 | 1.82 | 1.47 | 1.39 |
| レイキャスト（app_raycast） | 2.36 | 1.50 | 1.91 | 1.84 | 1.78 | 0.93 |

## 4. 自分で確かめる

### 録画再生（実作品）

GitHub Actions の `Replay wide` ワークフロー（`.github/workflows/replay-wide.yml`）で同じ比較を再現できます。手元での実行方法とプロトコルの詳細は [engine/tools/conform/REPLAY.md](../../engine/tools/conform/REPLAY.md) にあります。

### 描画込みのフレーム時間（単体の作品を測る）

GPU のある手元の機械で、特定の Scratch 作品を TurboWarp と交互に動かして 1 フレームの処理時間を比べるときは、`engine/` で先に `sh build.sh` を実行したうえで次を使います。

```sh
sh tools/ref/setup.sh && node tools/ref/build.mjs
node tools/corpus/fetch.mjs 1220329768
node tools/conform/real.mjs --gpu --frames 150 --skip 30 --limit 10000 --reps 3 1220329768
```

手元のブラウザーで体感を比べる場合は、ほかのタブと開発者ツールを閉じ、電源につないだ状態で FastWarp と TurboWarp を交互に 3 回以上開いて比べてください。
