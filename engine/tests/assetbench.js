import {loadSvgString, serializeSvgToString} from '/web/render/svg/load-svg.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const hash = async data => {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map(x => x.toString(16).padStart(2, '0')).join('');
};

const loadImage = text => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image cannot be shown'));
    image.src = `data:image/svg+xml;utf8,${encodeURIComponent(text)}`;
});

const rasterMain = async (text, width, height, scale = 1) => {
    const image = await loadImage(text);
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const first = document.createElement('canvas');
    first.width = w;
    first.height = h;
    const firstContext = first.getContext('2d');
    firstContext.setTransform(scale, 0, 0, scale, 0, 0);
    firstContext.drawImage(image, 0, 0);
    const second = document.createElement('canvas');
    second.width = w;
    second.height = h;
    const context = second.getContext('2d', {willReadFrequently: true});
    context.clearRect(0, 0, w, h);
    context.drawImage(first, 0, 0, w, h);
    return context.getImageData(0, 0, w, h);
};

const workerSource = `
self.onmessage = async event => {
    const {id, text, width, height, scale} = event.data;
    try {
        const bitmap = await createImageBitmap(new Blob([text], {type: 'image/svg+xml'}));
        const w = Math.floor(width * scale), h = Math.floor(height * scale);
        const first = new OffscreenCanvas(w, h);
        const firstContext = first.getContext('2d');
        firstContext.setTransform(scale, 0, 0, scale, 0, 0);
        firstContext.drawImage(bitmap, 0, 0);
        bitmap.close();
        const second = new OffscreenCanvas(w, h);
        const context = second.getContext('2d', {willReadFrequently: true});
        context.clearRect(0, 0, w, h);
        context.drawImage(first, 0, 0, w, h);
        const image = context.getImageData(0, 0, w, h);
        self.postMessage({id, ok: true, width: w, height: h, pixels: image.data.buffer}, [image.data.buffer]);
    } catch (error) {
        self.postMessage({id, ok: false, error: String(error && error.message || error)});
    }
};
`;
let probeWorker = null;
const rasterWorker = (text, width, height, scale = 1) => new Promise((resolve, reject) => {
    if (!probeWorker) probeWorker = new Worker(URL.createObjectURL(new Blob([workerSource], {type: 'text/javascript'})));
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return resolve(null);
    const id = Math.random();
    const listener = event => {
        if (event.data.id !== id) return;
        probeWorker.removeEventListener('message', listener);
        if (!event.data.ok) return reject(new Error(event.data.error));
        resolve({width: event.data.width, height: event.data.height, data: new Uint8ClampedArray(event.data.pixels)});
    };
    probeWorker.addEventListener('message', listener);
    probeWorker.postMessage({id, text, width, height, scale});
});

const NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
const transformKind = text => {
    const values = [...text.matchAll(/\stransform\s*=\s*(["'])(.*?)\1/g)].map(m => m[2]);
    if (!values.length) return 'none';
    const translate = x => new RegExp(`^\\s*translate\\(\\s*${NUMBER}(?:[\\s,]+${NUMBER})?\\s*\\)\\s*$`).test(x);
    if (values.every(translate)) return 'translate';
    const simplePiece = x => {
        const parts = x.trim().split(/\)\s*/).filter(Boolean);
        return parts.every(part => {
            const close = part.endsWith(')') ? part : `${part})`;
            if (new RegExp(`^translate\\(\\s*${NUMBER}(?:[\\s,]+${NUMBER})?\\s*\\)$`).test(close)) return true;
            const scale = new RegExp(`^scale\\(\\s*(${NUMBER})(?:[\\s,]+(${NUMBER}))?\\s*\\)$`).exec(close);
            if (!scale) return false;
            const nums = [Number(scale[1]), Number(scale[2] ?? scale[1])];
            return nums.every(n => n !== 0 && Math.log2(Math.abs(n)) === Math.round(Math.log2(Math.abs(n))) && Math.abs(n) <= 16);
        });
    };
    return values.every(simplePiece) ? 'simple' : 'complex';
};

const features = text => ({
    transform: transformKind(text),
    stroke: /(?:\sstroke\s*=\s*(['"])(?!none\1)|stroke\s*:)/.test(text),
    pathStroke: /<\s*path[\s>]/.test(text) && /(?:\sstroke\s*=\s*(['"])(?!none\1)|stroke\s*:)/.test(text),
    image: /<\s*image[\s>]/.test(text),
    text: /<\s*text[\s>]/.test(text),
    font: /font-family\s*[=:]/.test(text),
    style: /\sstyle\s*=/.test(text),
    href: /\s(?:xlink:)?href\s*=/.test(text),
});

const keyOf = f => [f.transform, f.stroke ? 'stroke' : 'nostroke', f.image ? 'image' : 'noimage', f.text ? 'text' : 'notext'].join('/');
const add = (table, key, sameMain, sameWorker, pixels, bytes) => {
    const row = table[key] ||= {count: 0, rawSame: 0, workerSame: 0, bothSame: 0, pixels: 0, bytes: 0};
    row.count++;
    row.rawSame += sameMain ? 1 : 0;
    row.workerSame += sameWorker ? 1 : 0;
    row.bothSame += sameMain && sameWorker ? 1 : 0;
    row.pixels += pixels;
    row.bytes += bytes;
};

async function probeProject (id, table, totals) {
    const project = await (await fetch(`/corpus/replay/${id}/project.json`)).json();
    const seen = new Set();
    let index = 0;
    for (const target of project.targets || []) {
        for (const costume of target.costumes || []) {
            index++;
            if (costume.dataFormat !== 'svg' || seen.has(costume.md5ext)) continue;
            seen.add(costume.md5ext);
            const bytes = new Uint8Array(await (await fetch(`/corpus/replay/${id}/assets/${encodeURIComponent(costume.md5ext)}`)).arrayBuffer());
            const raw = decoder.decode(bytes);
            let normalized, viewBox;
            try {
                const tag = loadSvgString(raw, false);
                normalized = serializeSvgToString(tag);
                viewBox = tag.viewBox.baseVal;
            } catch (error) {
                totals.parseErrors++;
                continue;
            }
            const width = viewBox.width, height = viewBox.height, pixels = Math.floor(width) * Math.floor(height);
            const f = features(raw), key = keyOf(f);
            let sameMain = false, sameWorker = false;
            try {
                const [rawImage, normalImage] = [await rasterMain(raw, width, height), await rasterMain(normalized, width, height)];
                sameMain = !!rawImage && !!normalImage && rawImage.width === normalImage.width && rawImage.height === normalImage.height &&
                    await hash(rawImage.data) === await hash(normalImage.data);
                const workerImage = await rasterWorker(normalized, width, height);
                sameWorker = !!workerImage && !!normalImage && workerImage.width === normalImage.width && workerImage.height === normalImage.height &&
                    await hash(workerImage.data) === await hash(normalImage.data);
            } catch (error) {
                totals.renderErrors++;
            }
            add(table, key, sameMain, sameWorker, Math.max(0, pixels), bytes.length);
            totals.costumes++;
            totals.pixels += Math.max(0, pixels);
            totals.bytes += bytes.length;
        }
    }
    totals.projects++;
}

window.assetProbe = async ids => {
    const table = {}, totals = {projects: 0, costumes: 0, pixels: 0, bytes: 0, parseErrors: 0, renderErrors: 0};
    for (const id of ids) await probeProject(id, table, totals);
    return {table, totals};
};
