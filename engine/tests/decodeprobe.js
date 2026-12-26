// Embedded-raster decode timing inside SVG images. Reports hashes and milliseconds only.
import {loadSvgString, serializeSvgToString, inlineSvgFonts} from '/web/render/svg/load-svg.js';
import {fontsFor} from '/web/render/fonts.js';

const hash = async data => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    return [...digest].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 16);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const embeddedUrls = text => {
    const urls = [];
    for (const match of text.matchAll(/<image\b[^>]*>/g)) {
        const href = /\s(?:xlink:href|href)\s*=\s*(["'])(.*?)\1/.exec(match[0]);
        if (href && href[2].startsWith('data:image/')) urls.push(href[2]);
    }
    return urls;
};
const normalize = async raw => {
    const tag = loadSvgString(raw, false);
    let text = serializeSvgToString(tag);
    if (text.includes('font-family="')) text = inlineSvgFonts(text, await fontsFor(text, null));
    const {x, y, width, height} = tag.viewBox.baseVal;
    return {text, viewBox: {x, y, width, height}};
};
const loadImage = text => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image cannot be shown'));
    image.src = `data:image/svg+xml;utf8,${encodeURIComponent(text)}`;
});
const drawHash = async (image, width, height) => {
    const w = Math.max(1, Math.floor(width)), h = Math.max(1, Math.floor(height));
    const first = document.createElement('canvas');
    first.width = w; first.height = h;
    const firstContext = first.getContext('2d');
    firstContext.drawImage(image, 0, 0);
    const second = document.createElement('canvas');
    second.width = w; second.height = h;
    const context = second.getContext('2d', {willReadFrequently: true});
    context.drawImage(first, 0, 0, w, h);
    return hash(context.getImageData(0, 0, w, h).data);
};
const bitmapWarm = async (image, width, height) => {
    const bitmap = await createImageBitmap(image, {
        resizeWidth: Math.max(1, Math.floor(width)),
        resizeHeight: Math.max(1, Math.floor(height)),
        resizeQuality: 'high'
    });
    bitmap.close();
};
const blobVersion = async text => {
    const urls = embeddedUrls(text);
    const blobs = [];
    let out = text;
    for (const url of urls) {
        const blob = await (await fetch(url)).blob();
        const objectUrl = URL.createObjectURL(blob);
        blobs.push(objectUrl);
        out = out.replace(url, objectUrl);
    }
    return {text: out, blobs};
};

window.decodeProbe = async (bytes, variant) => {
    const raw = new TextDecoder().decode(bytes);
    const normalized = await normalize(raw);
    const width = normalized.viewBox.width, height = normalized.viewBox.height;
    let text = normalized.text, blobs = [];
    if (variant === 'blob-inner') ({text, blobs} = await blobVersion(text));
    const image = await loadImage(text);
    const times = {};
    const mark = async (name, work) => {
        const t = performance.now();
        const result = await work();
        times[name] = +(performance.now() - t).toFixed(3);
        return result;
    };
    const draw = () => mark('draw', () => drawHash(image, width, height));
    const answer = {variant, width, height, times, blobs: blobs.length, errors: []};
    try {
        if (variant === 'first-immediate') {
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'timeout-before') {
            await mark('wait100', () => sleep(100));
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'decode-before') {
            await mark('decode', () => image.decode());
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'bitmap-before') {
            await mark('bitmap', () => bitmapWarm(image, width, height));
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'timeout-after-draw') {
            answer.early = await draw();
            await mark('wait100', () => sleep(100));
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'decode-after-draw') {
            answer.early = await draw();
            try {
                await mark('decode', () => image.decode());
            } catch (error) {
                answer.errors.push(`decode ${error.message}`);
            }
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'bitmap-after-draw') {
            answer.early = await draw();
            await mark('bitmap', () => bitmapWarm(image, width, height));
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else if (variant === 'blob-inner') {
            answer.first = await draw();
            await mark('wait500', () => sleep(500));
            answer.late = await draw();
        } else {
            throw new Error(`unknown variant ${variant}`);
        }
    } catch (error) {
        answer.errors.push(String(error && error.message || error));
    }
    for (const url of blobs) URL.revokeObjectURL(url);
    return answer;
};
