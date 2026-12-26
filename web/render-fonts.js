// SPDX-License-Identifier: GPL-3.0-only
// Replacement for the `scratch-render-fonts` package (webpack alias).
//
// @turbowarp/scratch-svg-renderer calls getFonts() synchronously while
// serializing an SVG that carries a font-family attribute, and merges the
// returned @font-face rules into the SVG's <defs><style>. The npm package
// embeds all seven built-in woff2 files as base64 in the module (~556 KB of
// text inside the main bundle) even though most projects never draw SVG text.
//
// Here the CSS is built on first use from a lazy chunk; fast-svg-skin waits for
// load() before serializing such an SVG, so the rules are always present when
// getFonts() is read for an SVG that needs them.

const {retryImport} = require('./retry-import.js');

const FONT_FAMILY_ATTR_RE = /font-family\s*=/i;

let fonts = null;
let loading = null;

function getFonts() {
    return fonts || {};
}

/// Whether serializing this SVG can read getFonts() (same attribute the
/// renderer's inlineSvgFonts() scans for).
getFonts.needsFonts = svgData => typeof svgData === 'string' && FONT_FAMILY_ATTR_RE.test(svgData);

getFonts.loaded = () => fonts !== null;

/// Builds the same CSS strings the upstream scratch-render-fonts package returns.
getFonts.buildCss = sources => Object.fromEntries(Object.entries(sources).map(([name, url]) => [
    name,
    `@font-face {font-family: "${name}";src: url("${url}");}`,
]));

getFonts.load = () => {
    if (fonts) return Promise.resolve(fonts);
    if (globalThis.FASTWARP_PACKAGED_FONT_CSS) {
        fonts = globalThis.FASTWARP_PACKAGED_FONT_CSS;
        installStyle(fonts);
        return Promise.resolve(fonts);
    }
    if (!loading) {
        loading = retryImport(() => retryImport(() => import(/* webpackChunkName: "render-fonts" */ './render-fonts-data.js')))
            .then(module => {
                const built = module.default;
                fonts = built;
                installStyle(built);
                return built;
            })
            .catch(error => {
                // Degrade to the renderer's default fonts instead of retrying on
                // every SVG hydration when the chunk cannot be fetched.
                console.warn('[FastWarp] Built-in SVG fonts failed to load', error);
                fonts = {};
                return fonts;
            });
    }
    return loading;
};

function installStyle(built) {
    if (typeof document === 'undefined' || document.getElementById('scratch-font-styles')) return;
    let css = '';
    for (const name in built) css += built[name];
    const style = document.createElement('style');
    style.id = 'scratch-font-styles';
    style.textContent = css;
    document.body.insertBefore(style, document.body.firstChild);
}

module.exports = getFonts;
