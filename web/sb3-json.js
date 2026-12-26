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


/**
 * Whether these bytes contain a JSON backspace escape that scratch-parser strips before
 * parsing. UTF-8 continuation bytes never equal ASCII quote or backslash bytes, so scanning
 * bytes directly sees the same escape runs as the decoded text. Only an odd backslash run
 * escapes the control character; even runs leave a literal slash sequence behind.
 */
export function hasBackspaceControlEscapes(bytes) {
    // TypedArray.indexOf is native and skips the long runs of ordinary JSON bytes; most projects
    // have few escapes, and the giant projects this guards are exactly where a byte loop shows up.
    for (let at = bytes.indexOf(0x5c); at !== -1; at = bytes.indexOf(0x5c, at + 1)) {
        let end = at;
        while (end < bytes.length && bytes[end] === 0x5c) end++;
        if ((end - at) % 2 === 1) {
            if (bytes[end] === 0x62) return true; // b
            if (
                bytes[end] === 0x75 && // u0008
                bytes[end + 1] === 0x30 &&
                bytes[end + 2] === 0x30 &&
                bytes[end + 3] === 0x30 &&
                bytes[end + 4] === 0x38
            ) return true;
        }
        at = end;
    }
    return false;
}

/** Parse `project.json` from its decoded UTF-8 text. Throws on malformed JSON. */
export function parseProjectJsonText(text) {
    return JSON.parse(stripBackspaceControlChars(text));
}

/** Parse `project.json` from its bytes (UTF-8). Throws on malformed JSON. */
export function parseProjectJsonBytes(bytes) {
    return parseProjectJsonText(textDecoder.decode(bytes));
}
