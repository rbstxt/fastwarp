// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes: downloads no longer use
// packagerdata.turbowarp.org. Scaffolding comes from this site; desktop runtime URLs are
// consolidated here and marked unavailable when cross-origin access is not allowed.

// src is the URL that would be fetched to download the asset. If it's an array of URLs, each
// URL is tried in succession. estimatedSize only makes the progress bar smoother.
// useBuildId is used for cache validation of files served by this site.

const electron = (name) => `https://github.com/electron/electron/releases/download/v22.3.27/electron-v22.3.27-${name}.zip`;
const nwjs = (name, extension = 'zip') => `https://dl.nwjs.io/v0.68.1/nwjs-v0.68.1-${name}.${extension}`;

// curl -sI -H 'Origin: https://fastwarp.1zworks.com' (and the same command after following the
// redirect) shows no Access-Control-Allow-Origin header from either GitHub's Electron releases
// or dl.nwjs.io/dl.node-webkit.org. Browsers therefore cannot download these files directly
// from the official releases. They stay in this table as the canonical acquisition locations,
// but are marked unavailable until FastWarp hosts or proxies the runtime itself.
const desktopUnavailable = {
    cors: false,
    unavailable: 'This target is not available yet (準備中). Its official runtime cannot be downloaded cross-origin.',
};

export default {
    'nwjs-win64': {
        src: nwjs('win-x64'),
        sha256: '82527d29f060bad7ec041f7c0536b1376f8bad5e5584adf7e3cf7205755a106c',
        estimatedSize: 119821598,
        ...desktopUnavailable,
    },
    'nwjs-win32': {
        src: nwjs('win-ia32'),
        sha256: '7dd3104c2726082a8acd8973af2b2b223bc97960b722ec141b9bf07d84a0281b',
        estimatedSize: 112613344,
        ...desktopUnavailable,
    },
    'nwjs-mac': {
        src: nwjs('osx-x64'),
        sha256: '4b1356302738a45f7ee212f6ecb997eb5d31403bfc45a7dd58429c968a1f581a',
        estimatedSize: 119091132,
        ...desktopUnavailable,
    },
    'nwjs-linux-x64': {
        // NW.js publishes Linux as tar.gz rather than zip, so this target also needs archive
        // extraction support before it can be enabled. This checksum comes from the official
        // SHASUMS256.txt next to the release.
        src: nwjs('linux-x64', 'tar.gz'),
        sha256: '338164faa548e1f4d32c24d20cef2c6106ba17eb16825521953696e7fcf2b568',
        estimatedSize: 134757548,
        ...desktopUnavailable,
    },
    'electron-win32': {
        src: electron('win32-ia32'),
        sha256: '47bd498e5513529c5e141394fc9fd610cba1dcdea9e6dbb165edf929cbfd9af2',
        estimatedSize: 90856612,
        ...desktopUnavailable,
    },
    'electron-win64': {
        src: electron('win32-x64'),
        sha256: '1a02c0f7af9664696f790dcce05948f0458a2f4f2d48c685f911d2eb99a4c9da',
        estimatedSize: 96605498,
        ...desktopUnavailable,
    },
    'electron-win-arm': {
        src: electron('win32-arm64'),
        sha256: '0e4ad218018c0881ef4de363107a94dd2ced40367a0e18ca7d0dde1f40da0531',
        estimatedSize: 94065344,
        ...desktopUnavailable,
    },
    'electron-mac': {
        // Electron's official release has separate darwin-x64 and darwin-arm64 zips, not the
        // universal zip this target expects. Producing one needs a merge step of our own.
        src: null,
        sha256: null,
        estimatedSize: 160882083,
        unavailable: 'This target is not available yet (準備中). Electron does not publish a universal macOS runtime zip.',
    },
    'electron-linux64': {
        src: electron('linux-x64'),
        sha256: '631d8eb08098c48ce2b29421e74c69ac0312b1e42f445d8a805414ba1242bf3a',
        estimatedSize: 93426892,
        ...desktopUnavailable,
    },
    'electron-linux-arm32': {
        src: electron('linux-armv7l'),
        sha256: '9f8372606e5ede83cf1c73a3d8ff07047e4e3ef614aa89a76cd497dc06cf119d',
        estimatedSize: 82722572,
        ...desktopUnavailable,
    },
    'electron-linux-arm64': {
        src: electron('linux-arm64'),
        sha256: '60279395a5ce4eaf3c08f1e717771b203830902d3fe3a7c311bc37deb1a0e15e',
        estimatedSize: 93932512,
        ...desktopUnavailable,
    },
    'webview-mac': {
        // TurboWarp's WKWebView wrapper is a custom build, not an upstream OS/runtime release.
        src: null,
        sha256: 'fef0603a17df6dd976eb2aeb704aaec6d2666455089fbf3398becfaf5b29448b',
        estimatedSize: 3530149,
        unavailable: 'This target is not available yet (準備中). FastWarp does not host a WKWebView runtime.',
    },
    'steamworks.js': {
        src: null,
        sha256: 'fd8bc80a97cd880d71113dfc5f81b124b6e212335393db73e3df168c5c546fbc',
        estimatedSize: 3279554,
        unavailable: 'Steamworks support is not available yet (準備中).',
    },
    scaffolding: {
        src: 'local-scaffolding',
        localScaffolding: 'scaffolding',
        estimatedSize: 7000000,
        useBuildId: true,
    },
    // FastWarp always embeds the instrument samples because its engine must be able to run a
    // project offline after any extension is enabled. This entry intentionally shares the same file.
    'scaffolding-min': {
        src: 'local-scaffolding',
        localScaffolding: 'scaffolding',
        estimatedSize: 7000000,
        useBuildId: true,
    },
    addons: {
        src: 'local-scaffolding-addons',
        localScaffolding: 'addons',
        estimatedSize: 100000,
        useBuildId: true,
    },
};
