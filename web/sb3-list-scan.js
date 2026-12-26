// SPDX-License-Identifier: GPL-3.0-only
// Strict byte-level JSON scanner which removes large list contents before JSON.parse.
// It either validates the complete input as JSON or returns null; malformed input is never
// repaired by cutting bytes out of it. List contents are schema-free in SB3, so dropping a
// whole contents array cannot hide a schema error elsewhere in the project.
const ws = c => c === 32 || c === 9 || c === 10 || c === 13;
const digit = c => c >= 48 && c <= 57;
const hex = c => digit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

export function scanProjectJsonForLargeLists(input, minItems = 1000) {
    if (!(input instanceof Uint8Array)) return null;
    const bytes = input;
    let pos = 0;
    const stripped = [];
    const fail = () => { throw new Error('invalid JSON scan'); };
    const skipWs = () => { while (pos < bytes.length && ws(bytes[pos])) pos++; };
    const literal = text => {
        for (let i = 0; i < text.length; i++) if (bytes[pos + i] !== text.charCodeAt(i)) fail();
        pos += text.length;
    };
    const scanString = () => {
        if (bytes[pos++] !== 34) fail();
        while (pos < bytes.length) {
            const c = bytes[pos++];
            if (c === 34) return;
            if (c < 0x20) fail();
            if (c !== 92) continue;
            if (pos >= bytes.length) fail();
            const e = bytes[pos++];
            if (e === 34 || e === 92 || e === 47 || e === 98 || e === 102 || e === 110 || e === 114 || e === 116) continue;
            if (e !== 117) fail();
            if (pos + 4 > bytes.length) fail();
            for (let i = 0; i < 4; i++) if (!hex(bytes[pos++])) fail();
        }
        fail();
    };
    const scanNumber = () => {
        if (bytes[pos] === 45) pos++;
        if (bytes[pos] === 48) pos++;
        else {
            if (!digit(bytes[pos]) || bytes[pos] === 48) fail();
            while (digit(bytes[pos])) pos++;
        }
        if (bytes[pos] === 46) {
            pos++;
            if (!digit(bytes[pos])) fail();
            while (digit(bytes[pos])) pos++;
        }
        if (bytes[pos] === 101 || bytes[pos] === 69) {
            pos++;
            if (bytes[pos] === 43 || bytes[pos] === 45) pos++;
            if (!digit(bytes[pos])) fail();
            while (digit(bytes[pos])) pos++;
        }
    };
    const scanValue = depth => {
        if (depth > 192) fail();
        skipWs();
        const c = bytes[pos];
        if (c === 34) return scanString();
        if (c === 123) return scanObject(depth + 1, null);
        if (c === 91) return scanArray(depth + 1);
        if (c === 116) return literal('true');
        if (c === 102) return literal('false');
        if (c === 110) return literal('null');
        if (c === 45 || digit(c)) return scanNumber();
        fail();
    };
    const scanArray = depth => {
        if (bytes[pos++] !== 91) fail();
        let count = 0;
        skipWs();
        if (bytes[pos] === 93) {
            pos++;
            return {count, end: pos};
        }
        for (;;) {
            scanValue(depth);
            count++;
            skipWs();
            const c = bytes[pos++];
            if (c === 93) return {count, end: pos};
            if (c !== 44) fail();
        }
    };
    const keyIs = (start, end, text) => {
        if (end - start !== text.length + 2) return false;
        for (let i = 0; i < text.length; i++) if (bytes[start + 1 + i] !== text.charCodeAt(i)) return false;
        return true;
    };
    const decodeString = (start, end) => JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)));
    const scanObject = (depth, mode) => {
        if (bytes[pos++] !== 123) fail();
        skipWs();
        if (bytes[pos] === 125) {
            pos++;
            return;
        }
        for (;;) {
            skipWs();
            const keyStart = pos;
            scanString();
            const keyEnd = pos;
            skipWs();
            if (bytes[pos++] !== 58) fail();
            skipWs();
            if (mode === 'root' && keyIs(keyStart, keyEnd, 'targets') && bytes[pos] === 91) {
                scanTargets(depth + 1);
            } else if (mode?.type === 'target' && keyIs(keyStart, keyEnd, 'lists') && bytes[pos] === 123) {
                scanLists(depth + 1, mode.targetIndex);
            } else {
                scanValue(depth);
            }
            skipWs();
            const c = bytes[pos++];
            if (c === 125) return;
            if (c !== 44) fail();
        }
    };
    const scanTargets = depth => {
        pos++;
        let targetIndex = 0;
        skipWs();
        if (bytes[pos] === 93) {
            pos++;
            return;
        }
        for (;;) {
            skipWs();
            if (bytes[pos] === 123) scanObject(depth + 1, {type: 'target', targetIndex});
            else scanValue(depth);
            targetIndex++;
            skipWs();
            const c = bytes[pos++];
            if (c === 93) return;
            if (c !== 44) fail();
        }
    };
    const scanLists = (depth, targetIndex) => {
        pos++;
        skipWs();
        if (bytes[pos] === 125) {
            pos++;
            return;
        }
        for (;;) {
            skipWs();
            const keyStart = pos;
            scanString();
            const keyEnd = pos;
            skipWs();
            if (bytes[pos++] !== 58) fail();
            skipWs();
            // Valid sb3 entries are exactly [name, contents]. Semantically invalid JSON
            // shapes make the scan give up; ordinary validation then reports them unchanged.
            if (bytes[pos++] !== 91) fail();
            skipWs();
            scanValue(depth + 1);
            skipWs();
            if (bytes[pos++] !== 44) fail();
            skipWs();
            if (bytes[pos] !== 91) fail();
            const contentsOpen = pos;
            const scanned = scanArray(depth + 1);
            const contentsClose = scanned.end - 1;
            skipWs();
            if (bytes[pos++] !== 93) fail();
            if (scanned.count >= minItems) {
                stripped.push({
                    targetIndex,
                    id: decodeString(keyStart, keyEnd),
                    count: scanned.count,
                    start: contentsOpen + 1,
                    end: contentsClose,
                });
            }
            skipWs();
            const c = bytes[pos++];
            if (c === 125) return;
            if (c !== 44) fail();
        }
    };
    try {
        skipWs();
        if (bytes[pos] !== 123) return null;
        scanObject(0, 'root');
        skipWs();
        if (pos !== bytes.length) return null;
    } catch {
        return null;
    }
    if (!stripped.length) return {bytes, stripped};
    stripped.sort((a, b) => a.start - b.start);
    let outLength = bytes.length;
    for (const item of stripped) outLength -= item.end - item.start;
    const out = new Uint8Array(outLength);
    let from = 0;
    let to = 0;
    for (const item of stripped) {
        out.set(bytes.subarray(from, item.start), to);
        to += item.start - from;
        from = item.end;
    }
    out.set(bytes.subarray(from), to);
    return {bytes: out, stripped};
}
