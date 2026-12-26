// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.

// Finds which built-in SVG fonts the project can reference. The scan is deliberately
// conservative: an XML shape or family list it does not understand keeps every font, while a
// successful scan proves the omitted names cannot be produced by the renderer's font rewrite.
export const BUILT_IN_FONTS = {
    'Sans Serif': 'sans-serif.woff2',
    Serif: 'serif.woff2',
    Handwriting: 'handwriting.woff2',
    Marker: 'marker.woff2',
    Curly: 'curly.woff2',
    Pixel: 'pixel.woff2',
    Scratch: 'scratch.woff2',
};

const ALL = Object.keys(BUILT_IN_FONTS);
const LEGACY = {
    Helvetica: 'Sans Serif',
    Mystery: 'Curly',
    Gloria: 'Handwriting',
    Donegal: 'Serif',
};

const xmlDecode = text => text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const scanSvg = (text, needed) => {
    let understood = true;
    for (const [, raw] of text.matchAll(/font-family\s*=\s*"([^"]*)"/g)) {
        const decoded = xmlDecode(raw);
        let matched = false;
        // Runtime font lookup usually uses the whole attribute, but quoted CSS family lists are
        // common in saved costumes. Looking at every token is a superset of what can be reached.
        for (const part of decoded.split(',')) {
            const family = part.trim().replace(/^['"]|['"]$/g, '');
            const mapped = LEGACY[family] || family;
            if (Object.hasOwn(BUILT_IN_FONTS, mapped)) {
                needed.add(mapped);
                matched = true;
            }
        }
        if (!matched && decoded.includes('&')) understood = false;
    }

    // load-svg rewrites a text element with no direct font-family attribute to Sans Serif.
    // Inherited families do not stop that rewrite because it inspects only the text element.
    for (const [, tag] of text.matchAll(/<text\b([^>]*)>/g)) {
        if (!/font-family\s*=\s*"[^"]*"/.test(tag)) needed.add('Sans Serif');
    }
    // Single-quoted XML attributes are valid but not what the runtime's serialized-SVG scan is
    // meant for. If one appears, do not risk dropping a font the costume editor may understand.
    if (/<text\b[^>]*font-family\s*=\s*'/.test(text) || (text.includes('font-family') && !text.match(/font-family\s*=\s*"[^"]*"/) && /<text\b/.test(text))) {
        understood = false;
    }
    return understood;
};

export const analyzePackagedFonts = async (project, loadJSZip) => {
    if (!project || project.type !== 'sb3') return ALL;
    try {
        const JSZip = await loadJSZip();
        const zip = await JSZip.loadAsync(project.arrayBuffer);
        const needed = new Set();
        const jobs = [];
        let understood = true;
        for (const file of Object.values(zip.files)) {
            if (file.dir || !/\.svg$/i.test(file.name)) continue;
            jobs.push(file.async('string').then(text => {
                if (!scanSvg(text, needed)) understood = false;
            }));
        }
        await Promise.all(jobs);
        return understood ? [...needed] : ALL;
    } catch (error) {
        console.warn('[FastWarp] built-in font analysis failed; keeping all fonts', error);
        return ALL;
    }
};
