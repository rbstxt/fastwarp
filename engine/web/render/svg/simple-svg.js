// MPL-2.0. Fast text path for SVGs whose Scratch 3 normalization is only a change of spelling.
import fixupSvgString from './fixup-svg-string.js';
import {fastViewBox} from './fast-viewbox.js';

const PIXELATED = 'image-rendering: optimizespeed; image-rendering: pixelated;';
const FORBIDDEN_TAG = /<\s*(?:[\w.-]+:)?(?:script|foreignObject|iframe|audio|video|canvas|a|animate|set)(?=[\s/>])/i;
const EVENT_ATTRIBUTE = /\son[a-z][\w.-]*\s*=/i;
const URL_ATTRIBUTE = /\s(?:xlink:href|href|src)\s*=\s*(["'])(.*?)\1/g;
const STYLE_ATTRIBUTE = /\sstyle\s*=\s*(["'])(.*?)\1/g;
const BAD_STYLE = /(?:url\(\s*['"]?(?!#|data:)|javascript:|import\s)/i;

const isSafeUrl = value => {
    const compact = value.replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
    return compact.startsWith('#') || compact.startsWith('data:') || compact === '';
};

// The DOM serializer removes or rewrites unsafe parts. Nothing here may need that work. These
// tests are deliberately conservative: entities in a URL or style send the drawing down the
// normal DOM path instead of trying to decode them itself.
const needsSanitizer = text => {
    if (FORBIDDEN_TAG.test(text) || EVENT_ATTRIBUTE.test(text)) return true;
    for (const match of text.matchAll(URL_ATTRIBUTE)) {
        if (match[2].includes('&') || !isSafeUrl(match[2])) return true;
    }
    for (const match of text.matchAll(STYLE_ATTRIBUTE)) {
        if (match[2].includes('&') || BAD_STYLE.test(match[2])) return true;
    }
    return false;
};

const hasVisibleStroke = text => {
    // CSS stroke properties are rare in Scratch drawings. Refusing even `stroke: none` keeps
    // this test simple, at the cost of the ordinary path for a few drawings.
    if (/stroke\s*:/.test(text)) return true;
    for (const match of text.matchAll(/\sstroke\s*=\s*(["'])(.*?)\1/g)) {
        if (match[2].trim().toLowerCase() !== 'none') return true;
    }
    return false;
};

const tagEnd = (text, start) => {
    let quote = '';
    for (let i = start + 1; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') return i;
    }
    return -1;
};

const rewriteImageTag = tag => {
    const style = /\sstyle\s*=\s*("([^"]*)"|'([^']*)')/.exec(tag);
    if (style) {
        const quote = style[1][0];
        const value = style[2] ?? style[3] ?? '';
        return `${tag.slice(0, style.index)} style=${quote}${PIXELATED} ${value}${quote}${tag.slice(style.index + style[0].length)}`;
    }
    return tag.replace(/^<image\b/, `<image style="${PIXELATED}"`);
};

// Adds the pixelation rule that transformImages adds, without building an XML document. The scan
// knows quotes, comments and CDATA, so a plain `>` in an attribute or example markup in a comment
// does not become a tag. Null means that the scan cannot prove that it rewrote every image tag.
const pixelateImages = text => {
    let out = '', at = 0;
    for (;;) {
        const start = text.indexOf('<', at);
        if (start === -1) return out + text.slice(at);
        out += text.slice(at, start);
        if (text.startsWith('<!--', start)) {
            const end = text.indexOf('-->', start + 4);
            if (end === -1) return null;
            out += text.slice(start, end + 3);
            at = end + 3;
            continue;
        }
        if (text.startsWith('<![CDATA[', start)) {
            const end = text.indexOf(']]>', start + 9);
            if (end === -1) return null;
            out += text.slice(start, end + 3);
            at = end + 3;
            continue;
        }
        const end = tagEnd(text, start);
        if (end === -1) return null;
        let tag = text.slice(start, end + 1);
        if (/^<image(?:\s|\/|>)/.test(tag)) tag = rewriteImageTag(tag);
        else if (/^<[\w.-]+:image(?:\s|\/|>)/.test(tag)) return null;
        out += tag;
        at = end + 1;
    }
};

const rootTag = text => {
    const start = text.indexOf('<svg');
    if (start === -1) return null;
    const end = tagEnd(text, start);
    return end === -1 ? null : text.slice(start, end + 1);
};

/**
 * The normalized text of a Scratch 3 drawing when normalization cannot change what it draws.
 * Scratch 3 text and gradients are left alone by the normalizer. Without a visible stroke,
 * applying transforms to path data is only another spelling of the same affine picture; embedded
 * images just need their pixelated style, which is added here. The root already has a complete
 * viewBox and size, so measurement cannot change either. Anything unsafe, unusual or uncertain
 * returns null and uses the DOM normalizer.
 */
export const simpleNormalizedSvg = text => {
    if (fixupSvgString(text) !== text) return null;
    const viewBox = fastViewBox(text);
    if (!viewBox) return null;
    const root = rootTag(text);
    if (!root || !/\swidth\s*=/.test(root) || !/\sheight\s*=/.test(root)) return null;
    // Baking a transform into path data is mathematically the same affine picture, but not always
    // bit-for-bit the same raster: the browser concatenates matrices in its own precision while the
    // normalizer serializes newly computed coordinates. Only a drawing with nothing to bake keeps
    // the exact rasterization coordinates.
    if (/\stransform\s*=/i.test(text)) return null;
    // The DOM serializer spells every font-family attribute with double quotes and decodes
    // entities in it. Font inlining keys off that spelling, so leave any drawing that names
    // a font to the DOM path instead of guessing which raw spelling it used.
    if (/\sfont-family\s*=/i.test(text)) return null;
    // A document type can define entities. The DOM normalizer expands those entities before it
    // looks for images or transforms; this string scan cannot, so it is not the same input.
    // Namespace prefixes are equally outside the ordinary Scratch spelling the fast path proves.
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text) || /<\/?[\w.-]+:/.test(text)) return null;
    if (hasVisibleStroke(text) || needsSanitizer(text) || /<\s*use(?:\s|\/|>)/.test(text)) return null;
    const simple = pixelateImages(text);
    return simple === null ? null : {text: simple, viewBox};
};
