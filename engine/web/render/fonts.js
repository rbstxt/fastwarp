// Scratch's fonts, packaged from scratch-render-fonts.
// Licences: LICENSES/OFL-fonts.txt and LICENSES/scratch-render-fonts.txt.
/* global BW_FONTS */
const DEFAULT_FILES = Object.fromEntries(
    ['Sans Serif', 'Serif', 'Handwriting', 'Marker', 'Curly', 'Pixel', 'Scratch']
        .map(name => [name, `/web/render/fonts/${name.toLowerCase().replace(' ', '-')}.woff2`]));
const files = () => (typeof BW_FONTS === 'object' && BW_FONTS ? BW_FONTS : DEFAULT_FILES);
const faces = new Map();
const documentFaces = new Map();
let documentOwner = null;

const xmlEscape = text => text.replace(/[<>&'"]/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'}[c]));

// scratch-storage Asset.encodeDataURI, whose result TurboWarp puts in its @font-face rules.
let byteCharacters = null;
const base64 = bytes => {
    if (!byteCharacters) byteCharacters = Array.from({length: 256}, (_, i) => String.fromCharCode(i));
    let out = '';
    for (let at = 0; at < bytes.length; at += 32766) {
        const end = Math.min(at + 32766, bytes.length);
        let binary = '';
        for (let i = at; i < end; i++) binary += byteCharacters[bytes[i]];
        out += btoa(binary);
    }
    return out;
};

// TurboWarp also puts the face in the document and waits for it once, because some browsers
// otherwise rasterize the first picture with the fallback font.
const prepareDocumentFont = async (font, rule, owner) => {
    if (typeof document !== 'object' || !document.head || documentOwner !== owner) return;
    let style = document.getElementById('bloodwarp-custom-fonts');
    if (!style) {
        style = document.createElement('style');
        style.id = 'bloodwarp-custom-fonts';
        document.head.appendChild(style);
    }
    documentFaces.set(font.family, rule);
    style.textContent = [...documentFaces.values()].join('\n');
    if (document.fonts?.load) await document.fonts.load(`12px ${font.fullFamily}`).catch(() => {});
};

/** Forget the previous project's document copies. The drawings themselves keep their inlined rules. */
export function resetDocumentFonts (owner) {
    if (!owner && documentOwner === null && !documentFaces.size) return;
    documentOwner = owner;
    documentFaces.clear();
    const style = typeof document === 'object' ? document.getElementById('bloodwarp-custom-fonts') : null;
    if (style) style.textContent = '';
}

/** The custom fonts of one project. System fonts need no rule: SVG images can use installed fonts. */
export function customFontSet (entries, assetBytes) {
    const fonts = new Map(), seen = new Set(), cache = new Map(), set = {};
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry !== 'object') continue;
        const {system, family, fallback, md5ext} = entry;
        if (typeof system !== 'boolean' || typeof family !== 'string' || typeof fallback !== 'string' ||
            !/^[-\w ]+$/.test(family)) continue;
        const lower = family.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        if (system || typeof md5ext !== 'string') continue;
        const fullFamily = `"${family}", ${fallback}`;
        fonts.set(xmlEscape(fullFamily), {family, fallback, md5ext, fullFamily});
    }
    if (!fonts.size) return null;
    Object.assign(set, {
        get: key => fonts.get(key),
        load (font) {
            if (!cache.has(font.fullFamily)) {
                cache.set(font.fullFamily, (async () => {
                    try {
                        const data = await assetBytes(font.md5ext);
                        if (!data) throw new Error('asset missing');
                        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
                        // Scratch always labels font assets font/ttf, whatever their file extension is.
                        const rule = `@font-face { font-family: "${font.family}"; src: url("data:font/ttf;base64,${base64(bytes)}"); }`;
                        await prepareDocumentFont(font, rule, set);
                        return rule;
                    } catch (error) {
                        // TurboWarp leaves a font that cannot be read out; the family list in the
                        // drawing then chooses its fallback, as it does for a broken font file.
                        console.warn(`font ${font.md5ext}: ${error.message}`);
                        return '';
                    }
                })());
            }
            return cache.get(font.fullFamily);
        }
    });
    return set;
}

const load = async name => {
    const response = await fetch(files()[name]);
    if (!response.ok) throw new Error(`font ${name}: HTTP ${response.status}`);
    const blob = new Blob([await response.arrayBuffer()], {type: 'font/woff2'});
    const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
    return `@font-face {font-family: "${name}";src: url("${url}");}`;
};

/** The font rules a drawing needs. A drawing cannot load anything itself, so they hold the fonts. */
export async function fontsFor (svgText, projectFonts = null) {
    const found = {};
    for (const [, name] of svgText.matchAll(/font-family="([^"]*)"/g)) {
        const custom = projectFonts?.get(name);
        if (custom) {
            found[name] = await projectFonts.load(custom);
        } else if (Object.hasOwn(files(), name)) {
            if (!faces.has(name)) faces.set(name, load(name).catch(error => { console.warn(error); faces.delete(name); return ''; }));
            found[name] = await faces.get(name);
        }
    }
    return found;
}
