// SPDX-License-Identifier: GPL-3.0-only
// Small CSS-modules loader for the packager scaffolding bundle. It implements the subset of
// css-loader used by TurboWarp's scaffolding: local class names become sc-<name>, hyphenated
// names are exported in camelCase, relative url() assets are inlined, and the stylesheet is
// inserted into the document when the module first runs.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const camel = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const mime = file => file.endsWith('.svg') ? 'image/svg+xml' :
    file.endsWith('.png') ? 'image/png' :
    file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';

module.exports = function cssModuleLoader(source) {
    this.cacheable();
    const classes = new Set();
    // Inline url() assets before class renaming: their filenames contain dots, while the
    // resulting base64 data URIs do not.
    let css = source.replace(/url\((['"]?)((?!data:|blob:|https?:|#)[^)'"\s]+)\1\)/g, (match, quote, url) => {
        const file = path.resolve(this.context, url);
        this.addDependency(file);
        return `url(data:${mime(file)};base64,${fs.readFileSync(file).toString('base64')})`;
    });
    css = css.replace(/\.(-?[_a-zA-Z]+[_a-zA-Z0-9-]*)/g, (match, name) => {
        classes.add(name);
        return `.sc-${name}`;
    });
    const styleId = `fastwarp-scaffolding-styles-${crypto.createHash('sha256').update(this.resourcePath).digest('hex').slice(0, 12)}`;
    const exportsObject = {};
    for (const name of classes) exportsObject[camel(name)] = `sc-${name}`;
    return `module.exports = (function() {
        var styles = ${JSON.stringify(exportsObject)};
        var css = ${JSON.stringify(css)};
        var styleId = ${JSON.stringify(styleId)};
        if (typeof document === 'object' && !document.getElementById(styleId)) {
            var element = document.createElement('style');
            element.id = styleId;
            element.textContent = css;
            var parent = document.head || document.body || document.documentElement;
            parent.insertBefore(element, parent.firstChild);
        }
        return styles;
    })();`;
};
