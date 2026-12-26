// SPDX-License-Identifier: GPL-3.0-only
// Inline binary assets as the same little-endian base85 used for embedded projects. Base85
// costs 25% instead of base64's 33%, which matters for the compiler, runtime and music sample
// pack embedded in every exported HTML file. The module hands out a blob URL, so the engine's
// existing fetch()/compileStreaming() path works unchanged and no network request is involved.

const encodeChar = n => {
    n += 0x2a;
    if (n === 0x3c) return 0x28;
    if (n === 0x3e) return 0x29;
    return n;
};

const encode = bytes => {
    const paddedLength = Math.ceil(bytes.length / 4) * 4;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    const input = new DataView(padded.buffer);
    const output = new Uint8Array((paddedLength / 4) * 5);
    let at = 0;
    for (let i = 0; i < paddedLength; i += 4) {
        let n = input.getUint32(i, true);
        for (let digit = 0; digit < 5; digit++) {
            output[at++] = encodeChar(n % 85);
            n = Math.floor(n / 85);
        }
    }
    return Buffer.from(output).toString('latin1');
};

const {deflateSync} = require('node:zlib');

const mime = resourcePath => {
    if (resourcePath.endsWith('.wasm')) return 'application/wasm';
    if (resourcePath.endsWith('.woff2')) return 'font/woff2';
    return 'application/octet-stream';
};

const DECODE = `var padded = new ArrayBuffer(Math.floor(text.length / 5) * 4);
        var view = new DataView(padded);
        var value = function(code) {
            if (code === 0x28) code = 0x3c;
            if (code === 0x29) code = 0x3e;
            return code - 0x2a;
        };
        for (var i = 0, j = 0; i < text.length; i += 5, j += 4) {
            view.setUint32(j, (
                value(text.charCodeAt(i + 4)) * 85 * 85 * 85 * 85 +
                value(text.charCodeAt(i + 3)) * 85 * 85 * 85 +
                value(text.charCodeAt(i + 2)) * 85 * 85 +
                value(text.charCodeAt(i + 1)) * 85 +
                value(text.charCodeAt(i))
            ), true);
        }`;

module.exports = function binary85Loader(source) {
    this.cacheable();
    const type = mime(this.resourcePath);
    const compressed = deflateSync(source, {level: 9});
    // Wasm compresses well; mp3 and woff2 usually do not. Only pay for pako when the
    // compressed representation is smaller even after base85's 25% expansion.
    const useCompression = compressed.length * 5 + 512 < source.length * 4;
    const embedded = useCompression ? compressed : source;
    const text = encode(embedded);
    const length = embedded.length;
    const makeBytes = useCompression
        ? `var bytes = require('pako').inflate(new Uint8Array(padded, 0, ${length}));
        if (bytes.length !== ${source.length}) throw new Error('embedded binary length mismatch');`
        : `var bytes = padded.slice(0, ${length});`;
    return `module.exports = (function() {
        var text = ${JSON.stringify(text)};
        ${DECODE}
        ${makeBytes}
        return URL.createObjectURL(new Blob([bytes], {type: ${JSON.stringify(type)}}));
    })();`;
};
module.exports.raw = true;
