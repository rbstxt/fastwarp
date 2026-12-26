const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {BannerPlugin, Compilation, DefinePlugin, ProvidePlugin, sources: {RawSource}} = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');

const addons = path.join(__dirname, 'addons', 'index.js');
const workerLoader = path.join(__dirname, 'worker-source-loader.cjs');
const PACKAGER_LOCALES_DIR = path.join(__dirname, '..', 'crates', 'rw-packager', 'locales');

const STATIC_ASSETS = [
    ['favicon.ico', path.join(__dirname, 'favicon.ico')],
    ['manifest.webmanifest', path.join(__dirname, 'manifest.webmanifest')],
    ['images/192.png', path.join(__dirname, 'images', '192.png')],
    ['images/512.png', path.join(__dirname, 'images', '512.png')],
    ['images/apple-touch-icon.png', path.join(__dirname, 'images', 'apple-touch-icon.png')],
    ['images/card.png', path.join(__dirname, 'images', 'card.png')],
    ['_headers', path.join(__dirname, '_headers')],
    ['_redirects', path.join(__dirname, '_redirects')],
    ['sw.js', path.join(__dirname, 'sw.js')],
    // build.sh が書く、この web/dist を作った git コミット。CI は wasm に焼き込まれた
    // 同じ値（rw-app の BUILD_SHA）と突き合わせて、別コミットのビルドを計測しないようにする。
    ['build-sha.txt', path.join(__dirname, 'pkg', 'build-sha.txt')],
];

const PACKAGER_BINARY_ASSETS = [
    ['rt.wasm', path.join(__dirname, '..', 'engine', 'dist', 'rt.wasm')],
    ['bwc.wasm', path.join(__dirname, '..', 'engine', 'dist', 'bwc.wasm')],
    ['music.pack', path.join(__dirname, '..', 'engine', 'web', 'host', 'music.pack')],
    ...['sans-serif', 'serif', 'handwriting', 'marker', 'curly', 'pixel', 'scratch']
        .map(name => [`${name}.woff2`, path.join(__dirname, '..', 'engine', 'web', 'render', 'fonts', `${name}.woff2`)]),
];

const I18N_DATA_DIR = path.resolve(__dirname, '..', 'crates', 'rw-i18n', 'data');
const PAINT_FONTS_DIR = path.resolve(__dirname, '..', 'crates', 'rw-paint', 'assets', 'fonts');
const ADDONS_ASSETS_DIR = path.resolve(__dirname, '..', 'crates', 'rw-addons', 'assets');

function packLocaleBundle(slug) {
    const gui = fs.readFileSync(path.join(I18N_DATA_DIR, 'gui', `${slug}.bin`));
    const blocks = fs.readFileSync(path.join(I18N_DATA_DIR, 'blocks', `${slug}.bin`));
    const addons = fs.readFileSync(path.join(I18N_DATA_DIR, 'addons', `${slug}.bin`));
    const header = Buffer.alloc(12);
    header.writeUInt32LE(gui.length, 0);
    header.writeUInt32LE(blocks.length, 4);
    header.writeUInt32LE(addons.length, 8);
    return Buffer.concat([header, gui, blocks, addons]);
}

class EmitStaticAssetsPlugin {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap('EmitStaticAssetsPlugin', compilation => {
            compilation.hooks.processAssets.tap(
                {name: 'EmitStaticAssetsPlugin', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL},
                () => {
                    for (const [assetName, filePath] of STATIC_ASSETS) {
                        if (fs.existsSync(filePath)) {
                            compilation.emitAsset(assetName, new RawSource(fs.readFileSync(filePath)));
                        }
                    }
                    const guiDir = path.join(I18N_DATA_DIR, 'gui');
                    if (fs.existsSync(guiDir)) {
                        // Addon labels and setting messages are no longer embedded in the
                        // Web Wasm modules; each non-English session fetches only its own
                        // bundle (see web/external-assets.js). Resolve the exact-then-base
                        // fallback here so rw-addons' runtime install matches its tables.
                        const translations = JSON.parse(
                            fs.readFileSync(path.join(ADDONS_ASSETS_DIR, 'translations.json'), 'utf8'),
                        );
                        const addonMessages = {};
                        const addonLocalesDir = path.join(ADDONS_ASSETS_DIR, 'locales');
                        for (const file of fs.readdirSync(addonLocalesDir)) {
                            if (!file.endsWith('.json')) continue;
                            const raw = JSON.parse(
                                fs.readFileSync(path.join(addonLocalesDir, file), 'utf8'),
                            );
                            const messages = {};
                            for (const [key, value] of Object.entries(raw)) {
                                if (key.includes('/@')) messages[key] = value;
                            }
                            addonMessages[file.slice(0, -5)] = messages;
                        }
                        for (const entry of fs.readdirSync(guiDir)) {
                            if (!entry.endsWith('.bin') || entry === 'keys.bin' || entry === 'en.bin') continue;
                            const slug = entry.slice(0, -4);
                            compilation.emitAsset(
                                `static/i18n/${slug}.rwi18n`,
                                new RawSource(packLocaleBundle(slug)),
                            );
                            const base = slug.split('-')[0];
                            compilation.emitAsset(
                                `static/i18n/addons/${slug}.json`,
                                new RawSource(JSON.stringify({
                                    labels: translations[slug] || translations[base] || {},
                                    addons: addonMessages[slug] || addonMessages[base] || {},
                                })),
                            );
                        }
                    }
                    if (fs.existsSync(PACKAGER_LOCALES_DIR)) {
                        // The packager page embeds English only; every other language is fetched
                        // on demand from static/i18n/packager/<lang>.json (rw-packager/src/i18n.rs).
                        for (const entry of fs.readdirSync(PACKAGER_LOCALES_DIR)) {
                            if (!entry.endsWith('.json') || entry === 'locale-names.json') continue;
                            compilation.emitAsset(
                                `static/i18n/packager/${entry}`,
                                new RawSource(fs.readFileSync(path.join(PACKAGER_LOCALES_DIR, entry))),
                            );
                        }
                    }
                    if (fs.existsSync(PAINT_FONTS_DIR)) {
                        for (const entry of fs.readdirSync(PAINT_FONTS_DIR)) {
                            if (!entry.endsWith('.ttf')) continue;
                            compilation.emitAsset(
                                `static/fonts/${entry}`,
                                new RawSource(fs.readFileSync(path.join(PAINT_FONTS_DIR, entry))),
                            );
                        }
                    }
                },
            );
        });
    }
}

const htmlPages = [
    'index.html',
    'addons.html',
    'embed.html',
    'editor.html',
    'fullscreen.html',
    'packager.html',
];

/**
 * Document `<title>`s, exactly like scratch-gui `webpack.config.js:188-222`
 * (`title: \`${APP_NAME} - Run Scratch projects faster\`` for the player,
 * editor and fullscreen documents, `Embedded Project - ${APP_NAME}` for the
 * embed and `Addon Settings - ${APP_NAME}` for the settings document).
 * FastWarp previously shipped a bare `FastWarp` for every document.
 */
const PAGE_TITLES = {
    'index.html': 'FastWarp - Run Scratch projects faster',
    'editor.html': 'FastWarp - Run Scratch projects faster',
    'fullscreen.html': 'FastWarp - Run Scratch projects faster',
    'embed.html': 'Embedded Project - FastWarp',
    'addons.html': 'Addon Settings - FastWarp',
    'packager.html': 'FastWarp Packager - Convert Scratch projects to HTML, EXE, and more',
};

const makeMainConfig = (_env, argv = {}) => ({
    name: 'main',
    entry: {
        'early-preload': './early-preload.js',
        'external-assets': './external-assets.js',
        'addons-prefetch': './addons-prefetch.js',
        main: './main.js',
        'addons-entry': './addons-entry.js',
        'packager-entry': './packager-entry.js',
    },
    output: {
        path: path.join(__dirname, 'dist'),
        filename: '[name].[contenthash].js',
        // Root-absolute public path, like TurboWarp's `publicPath: root` with ROOT='/'
        // (scratch-gui webpack.config.js:63) and its `__webpack_public_path__ = process.env.ROOT`
        // (scratch-gui src/playground/public-path.js). Cloudflare Pages serves the SPA shell at any
        // depth (`/10128407`, `/10128407/editor`, `/10128407/fullscreen`, `/10128407/embed`,
        // `/editor`, `/fullscreen`, `/embed`, `/addons`), so every emitted URL (JS, WASM,
        // asset/resource images and fonts) must come from the origin root instead of the
        // document's directory. `RUSTWARP_PUBLIC_PATH` allows a relative build for a static
        // export opened from the filesystem.
        publicPath: process.env.RUSTWARP_PUBLIC_PATH ?? '/',
        clean: {keep: /^packager\//},
    },
    module: {
        rules: [
            {test: /\.(css|svg)$/, resourceQuery: /raw/, type: 'asset/source'},
            {test: /\.(mp3|png|gif|wav)$/, type: 'asset/resource'},
            {
                test: /rw_app_bg\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_app_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_addons_page_bg\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_addons_page_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_packager_page_bg\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_packager_page_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_(?:app|addons_page|packager_page)_bg\.wasm$/,
                type: 'asset/resource',
                generator: {filename: '[name].[contenthash][ext]'},
            },
            // BloodWarp's own files (engine/).
            {
                test: /engine[\\/](?:dist|web)[\\/].*\.(?:wasm|pack|woff2)$/,
                resourceQuery: {not: [/inline/]},
                type: 'asset/resource',
                generator: {filename: 'blood/[name].[contenthash][ext]'},
            },
            // `?inline` builds a base64 data URI (web/render-fonts-data.js needs
            // the woff2 bytes as data URIs for @font-face rules inside SVG markup).
            {
                test: /\.woff2$/,
                resourceQuery: /inline/,
                type: 'asset/inline',
            },
            {test: /\.svg$/, resourceQuery: /url/, type: 'asset/resource'},
        ],
    },
    resolveLoader: {alias: {'./tw-load-script-as-plain-text': workerLoader, 'worker-loader': workerLoader}},
    resolve: {
        alias: {
            'rustwarp-addons$': fs.existsSync(addons) ? addons : false,
            // Loads the built-in SVGSkin fonts on demand instead of bundling
            // 556 KB of base64 woff2 into the main bundle (web/render-fonts.js).
            'scratch-render-fonts$': path.join(__dirname, 'render-fonts.js'),
        },
        fallback: {buffer: require.resolve('buffer/'), events: require.resolve('events/'), fs: false},
    },
    plugins: [
        new BannerPlugin({
            banner: "if (new URLSearchParams(location.search).get('perf') === '1') performance.mark('rustwarp:bundle-start');",
            include: /^(?:main|addons-entry|packager-entry)\./,
            raw: true,
        }),
        // The engine's functions nearly all run in a project's first frames. Chrome compiles them off the
        // main thread while the file arrives if its first line says so. Added once the file has been
        // minified, which removes comments, and before its name is made from its contents.
        new BannerPlugin({
            banner: '//# allFunctionsCalledOnLoad',
            include: /^blood\.[^/]*\.js$/,
            raw: true,
            stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1,
        }),
        new DefinePlugin({
            'process.env.SCAFFOLDING_BUILD_ID': JSON.stringify(scaffoldingBuildId),
            'process.env.NODE_ENV': JSON.stringify(argv.mode === 'production' ? 'production' : 'development'),
        }),
        // Scratch's archive parser and legacy importers use Webpack 4's Buffer global.
        new ProvidePlugin({Buffer: ['buffer', 'Buffer']}),
        ...htmlPages.map(filename => new HtmlWebpackPlugin({
            template: filename === 'packager.html' ? 'packager.html' : 'index.html',
            filename,
            chunks: filename === 'addons.html'
                ? ['external-assets', 'addons-entry']
                : filename === 'packager.html'
                    ? ['packager-entry']
                    : ['early-preload', 'external-assets', 'addons-prefetch', 'main'],
            chunksSortMode: 'manual',
            templateParameters(compilation, assets) {
                const prefix = filename === 'addons.html'
                    ? 'rw_addons_page_bg'
                    : filename === 'packager.html'
                        ? 'rw_packager_page_bg'
                        : 'rw_app_bg';
                const pattern = new RegExp(`^${prefix}\\.[a-f0-9]+\\.wasm$`);
                const wasm = compilation.getAssets().find(({name}) => pattern.test(name));
                if (!wasm) throw new Error(`Missing Wasm asset for ${filename}`);
                return {
                    wasmUrl: assets.publicPath + wasm.name,
                    title: PAGE_TITLES[filename],
                    isAddons: filename === 'addons.html',
                };
            },
        })),
        new EmitStaticAssetsPlugin(),
    ],
    devServer: {
        host: '127.0.0.1',
        port: 5173,
        hot: false,
        headers: {'Document-Isolation-Policy': 'isolate-and-credentialless'},
    },
    devtool: argv.mode === 'production' ? false : 'cheap-module-source-map',
    performance: {hints: false},
});


// The packager scaffolding is intentionally built as its own webpack compilation. The editor's
// main bundle only learns the hashed file names at runtime from packager/scaffolding-manifest.json,
// so making packaged projects does not enlarge the editor itself.
const walkFiles = directory => {
    if (!fs.existsSync(directory)) return [];
    const out = [];
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(file));
        else if (entry.isFile()) out.push(file);
    }
    return out.sort();
};

function computeScaffoldingBuildId() {
    const hash = crypto.createHash('sha256');
    const inputs = [
        path.join(__dirname, 'packager', 'scaffolding'),
        path.join(__dirname, 'packager', 'addons'),
        path.join(__dirname, 'packager', 'common'),
        path.join(__dirname, 'packager', 'build'),
        path.join(__dirname, 'blood'),
        path.join(__dirname, '..', 'engine', 'web'),
        path.join(__dirname, '..', 'engine', 'dist'),
    ];
    for (const file of [
        path.join(__dirname, 'webpack.config.cjs'),
        path.join(__dirname, 'package.json'),
        path.join(__dirname, 'package-lock.json'),
        path.join(__dirname, 'render-fonts.js'),
        path.join(__dirname, 'render-fonts-data.js'),
        ...inputs.flatMap(walkFiles),
    ]) {
        hash.update(path.relative(__dirname, file));
        hash.update(fs.readFileSync(file));
    }
    return hash.digest('hex');
}

const scaffoldingBuildId = computeScaffoldingBuildId();

class FastWarpScaffoldingOutputPlugin {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap('FastWarpScaffoldingOutputPlugin', compilation => {
            compilation.hooks.processAssets.tap(
                {name: 'FastWarpScaffoldingOutputPlugin', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL},
                () => {
                    const manifest = {binaries: {}};
                    for (const [assetName, filePath] of PACKAGER_BINARY_ASSETS) {
                        if (!fs.existsSync(filePath)) throw new Error(`Missing packager binary asset: ${filePath}`);
                        const output = `packager/assets/${assetName}`;
                        compilation.emitAsset(output, new RawSource(fs.readFileSync(filePath)));
                        manifest.binaries[assetName] = output;
                    }
                    for (const assetName of Object.keys(compilation.assets)) {
                        if (!/^packager\/.+\.js$/.test(assetName)) continue;
                        const source = compilation.getAsset(assetName).source.source().toString();
                        compilation.updateAsset(
                            assetName,
                            new RawSource(`${source}\n// ${scaffoldingBuildId} =^..^=`),
                        );
                        if (/^packager\/scaffolding\.[a-f0-9]+\.js$/.test(assetName)) manifest.scaffolding = assetName;
                        if (/^packager\/scaffolding-min\.[a-f0-9]+\.js$/.test(assetName)) manifest['scaffolding-min'] = assetName;
                        if (/^packager\/addons\.[a-f0-9]+\.js$/.test(assetName)) manifest.addons = assetName;
                    }
                    if (!manifest.scaffolding) throw new Error('Missing packager scaffolding output');
                    if (!manifest['scaffolding-min']) throw new Error('Missing packager scaffolding-min output');
                    if (!manifest.addons) throw new Error('Missing packager addons output');
                    compilation.emitAsset(
                        'packager/scaffolding-manifest.json',
                        new RawSource(JSON.stringify(manifest)),
                    );
                },
            );
        });
    }
}

const scaffoldingAliases = {
    'text-encoding$': path.join(__dirname, 'packager', 'scaffolding', 'text-encoding'),
    'htmlparser2$': path.join(__dirname, 'packager', 'scaffolding', 'htmlparser2'),
    'scratch-translate-extension-languages$': path.join(__dirname, 'packager', 'scaffolding', 'scratch-translate-extension-languages', 'languages.json'),
    'scratch-parser$': path.join(__dirname, 'packager', 'scaffolding', 'scratch-parser'),
    'scratch-render-fonts$': path.join(__dirname, 'render-fonts.js'),
    'pako$': require.resolve('pako'),
    [path.join(__dirname, 'blood', 'engine.js')]: path.join(__dirname, 'packager', 'scaffolding', 'engine.js'),
    [path.join(__dirname, 'render-fonts-data.js')]: path.join(__dirname, 'packager', 'scaffolding', 'render-fonts-data.js'),
    [require.resolve('scratch-vm/src/extensions/scratch3_music/manifest.js')]: path.join(__dirname, 'packager', 'scaffolding', 'music-manifest.js'),
};

const makePackagerScaffoldingConfig = (_env, argv = {}) => ({
    name: 'packager-scaffolding',
    dependencies: ['main'],
    mode: argv.mode || 'development',
    target: ['web', 'es2020'],
    devtool: false,
    entry: {
        scaffolding: {import: './packager/scaffolding/export.js', layer: 'full'},
        'scaffolding-min': {import: './packager/scaffolding/export.js', layer: 'min'},
        addons: {import: './packager/addons/index.js', layer: 'full'},
    },
    output: {
        path: path.join(__dirname, 'dist'),
        filename: 'packager/[name].[contenthash].js',
        publicPath: '',
        clean: false,
    },
    experiments: {layers: true},
    module: {
        parser: {
            javascript: {
                // Exported projects are one self-contained script. Dynamic imports must therefore
                // be part of the same bundle instead of becoming sibling chunk files.
                dynamicImportMode: 'eager',
            },
        },
        rules: [
            {
                oneOf: [
                    {resourceQuery: /raw/, type: 'asset/source'},
                    {
                        test: /\.mp3$/i,
                        issuerLayer: 'min',
                        use: [{loader: path.join(__dirname, 'packager', 'build', 'noop-loader.cjs')}],
                    },
                    {
                        test: /scratch-vm[\\/]src[\\/]extensions[\\/](?:scratch3_wedo2|scratch3_microbit|scratch3_ev3|scratch3_makeymakey|scratch3_boost|scratch3_gdx_for|scratch3_text2speech|scratch3_translate|scratch3_video_sensing)[\\/]index\.js$/i,
                        issuerLayer: 'min',
                        use: [{loader: path.join(__dirname, 'packager', 'build', 'unavailable-extension-loader.cjs')}],
                    },
                    {
                        test: /scratch-vm[\\/]src[\\/]import[\\/]load-costume\.js$/i,
                        use: [{loader: path.join(__dirname, 'packager', 'build', 'deferred-costume-loader.cjs')}],
                    },
                    {
                        test: /engine[\\/](?:dist|web)[\\/].*\.(?:wasm|pack|woff2)$/i,
                        resourceQuery: {not: [/inline/]},
                        use: [{loader: path.join(__dirname, 'packager', 'build', 'binary85-loader.cjs')}],
                    },
                    {
                        test: /\.css$/i,
                        use: [{loader: path.join(__dirname, 'packager', 'build', 'css-module-loader.cjs')}],
                    },
                    {
                        test: /\.(svg|png|gif|mp3|wav|woff2|wasm|pack)$/i,
                        type: 'asset/inline',
                    },
                ],
            },
        ],
    },
    resolveLoader: {
        alias: {
            './tw-load-script-as-plain-text': path.join(__dirname, 'packager', 'build', 'worker-inline-loader.cjs'),
            'worker-loader': path.join(__dirname, 'packager', 'build', 'worker-inline-loader.cjs'),
        },
    },
    resolve: {
        alias: scaffoldingAliases,
        fallback: {buffer: require.resolve('buffer/'), events: require.resolve('events/'), fs: false},
    },
    optimization: {
        runtimeChunk: false,
        splitChunks: false,
    },
    plugins: [
        new DefinePlugin({
            'process.env.SCAFFOLDING_BUILD_ID': JSON.stringify(scaffoldingBuildId),
            'process.env.NODE_ENV': JSON.stringify(argv.mode === 'production' ? 'production' : 'development'),
        }),
        new ProvidePlugin({Buffer: ['buffer', 'Buffer']}),
        new FastWarpScaffoldingOutputPlugin(),
    ],
    performance: {hints: false},
});

module.exports = (env, argv) => [
    makeMainConfig(env, argv),
    makePackagerScaffoldingConfig(env, argv),
];
