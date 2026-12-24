// SPDX-License-Identifier: GPL-3.0-only
// Webpack 5 adapter for scratch-vm's extension worker loaders. Unlike the editor loader, the
// worker is serialized into the scaffolding bundle and started from a blob URL, because the
// exported HTML file must not request any sibling asset.
const {EntryPlugin} = require('webpack');
const WebWorkerTemplatePlugin = require('webpack/lib/webworker/WebWorkerTemplatePlugin');

module.exports.pitch = function (request) {
    this.cacheable(false);
    const callback = this.async();
    const workerFilename = new URLSearchParams(this.query).get('name');
    const name = workerFilename ? 'packager-extension-worker' : 'packager-iframe-extension-worker';
    const filename = '[name].[contenthash].js';
    const child = this._compilation.createChildCompiler(name, {filename});
    if (workerFilename) new WebWorkerTemplatePlugin().apply(child);
    new EntryPlugin(this.context, `!!${request}`, {name}).apply(child);
    child.runAsChild((error, entries, compilation) => {
        if (error) return callback(error);
        if (compilation.errors.length) return callback(compilation.errors[0]);
        const [file] = entries[0].files;
        const source = compilation.getAsset(file).source.source();
        const factory = `module.exports = function () {
            return new Worker(URL.createObjectURL(new Blob([${JSON.stringify(String(source))}], {type: 'text/javascript'})));
        };`;
        callback(null, workerFilename ? factory : `module.exports = ${JSON.stringify(String(source))};`);
    });
};
