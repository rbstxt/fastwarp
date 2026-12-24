# 速さの計測

FastWarp の速度計測の方法、結果、再現手順をまとめています。除外した作品や不利な種目もそのまま載せています。

## 1. 実作品 128 本の再生（対 TurboWarp）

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

## 2. ほかの Scratch ランタイムとの比較（ScratchBench）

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

## 3. 自分で確かめる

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
