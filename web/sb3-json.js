// SPDX-License-Identifier: GPL-3.0-only
//
// `project.json` text decoding shared by web/early-preload.js and web/fast-sb3.js, so the JSON the
// preloader reads for asset discovery is exactly the JSON the installer guards and installs.
// No imports: `web/tests/project-guard.test.mjs` and friends can load it directly in Node.

const textDecoder = new TextDecoder('utf-8');

/**
 * Strip real backspace control characters before JSON.parse, the same way scratch-parser does
 * (`scratch-parser/lib/parse.js:21-35`, LLK/scratch-vm#1077). Only an odd run of backslashes
 * escapes a backspace; even runs are literal backslashes followed by `b`/`u0008`.
 */
export function stripBackspaceControlChars(input) {
    return input.replace(/(\\+)(b|u0008)/g, (match, backslash, code) => {
        if (backslash.length % 2 === 1) {
            return match.replace(`\\${code}`, '');
        }
        return match;
    });
}

/** Parse `project.json` from its decoded UTF-8 text. Throws on malformed JSON. */
export function parseProjectJsonText(text) {
    return JSON.parse(stripBackspaceControlChars(text));
}

/** Parse `project.json` from its bytes (UTF-8). Throws on malformed JSON. */
export function parseProjectJsonBytes(bytes) {
    return parseProjectJsonText(textDecoder.decode(bytes));
}
