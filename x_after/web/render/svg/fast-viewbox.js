// SPDX-License-Identifier: MPL-2.0
// Root viewBox reader for the fast path of CostumeStore._addSvg. No DOM, no imports: it is a
// plain scan of the start of the drawing text, so it can be unit-tested in Node.

export const SVG_HEAD_LIMIT = 4096;
const NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
const GAP = '(?:\\s*,\\s*|\\s+)';
const VIEWBOX_VALUE_RE = new RegExp(
    `^\\s*(${NUMBER})${GAP}(${NUMBER})${GAP}(${NUMBER})${GAP}(${NUMBER})\\s*$`);
// Only the attribute itself: not `data-viewBox` or `x:viewBox`.
const VIEWBOX_ATTR_RE = /\sviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const VIEWBOX_COUNT_RE = /viewBox\s*=/g;

// Reads the root viewBox without parsing XML, for the fast path of `_addSvg`. Returns a result
// only when the document starts with its `<svg>` root (possibly after an XML declaration,
// comments or a doctype) and that root's opening tag carries one complete, valid viewBox. With a
// viewBox on the root, `loadSvgString` keeps it unchanged and takes the picture's size and offset
// from it, so these numbers equal what the parsed document reports. Anything else returns null
// and is parsed the usual way.
export const fastViewBox = text => {
    let at = 0;
    for (;;) {
        while (at < text.length && /\s/.test(text[at])) at++;
        if (text.startsWith('<?', at)) {
            const end = text.indexOf('?>', at + 2);
            if (end === -1) return null;
            at = end + 2;
        } else if (text.startsWith('<!--', at)) {
            const end = text.indexOf('-->', at + 4);
            if (end === -1) return null;
            at = end + 3;
        } else if (text.startsWith('<!DOCTYPE', at) || text.startsWith('<!doctype', at)) {
            const end = text.indexOf('>', at + 9);
            if (end === -1) return null;
            at = end + 1;
        } else {
            break;
        }
    }
    if (!text.startsWith('<svg', at)) return null;
    const tagEnd = text.indexOf('>', at);
    if (tagEnd === -1 || tagEnd - at > SVG_HEAD_LIMIT) return null;
    const tag = text.slice(at, tagEnd + 1);
    if (!/^<svg(?:\s|\/?>)/.test(tag)) return null;
    const attrs = tag.match(VIEWBOX_COUNT_RE);
    if (!attrs || attrs.length !== 1) return null;
    const attr = VIEWBOX_ATTR_RE.exec(tag);
    if (!attr) return null;
    const match = VIEWBOX_VALUE_RE.exec(attr[1] ?? attr[2]);
    if (!match) return null;
    // The DOM keeps these as 32-bit floats, and size limits show the difference.
    const x = Math.fround(Number(match[1]));
    const y = Math.fround(Number(match[2]));
    const width = Math.fround(Number(match[3]));
    const height = Math.fround(Number(match[4]));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
    }
    // The normal parser decides what a picture without an area is.
    if (width <= 0 || height <= 0) return null;
    return {x, y, width, height};
};

