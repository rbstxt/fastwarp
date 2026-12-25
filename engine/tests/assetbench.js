import {loadSvgString, serializeSvgToString} from '/web/render/svg/load-svg.js';
import fixupSvgString from '/web/render/svg/fixup-svg-string.js';
import {imageHeader} from '/web/render/image-size.js';

const decoder = new TextDecoder();

const hash = async data => {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map(x => x.toString(16).padStart(2, '0')).join('');
};

const loadImageData = text => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image cannot be shown'));
    image.src = `data:image/svg+xml;utf8,${encodeURIComponent(text)}`;
});

const loadImageBlob = text => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([text], {type: 'image/svg+xml'}));
    const image = new Image();
    image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
    };
    image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('image cannot be shown'));
    };
    image.src = url;
});

const pixelateImageTags = text => text.replace(/<image\b[^>]*>/g, tag => {
    const pixelated = 'image-rendering: optimizespeed; image-rendering: pixelated;';
    const style = /\sstyle\s*=\s*(["'])(.*?)\1/.exec(tag);
    if (style) return tag.replace(style[0], ` style=${style[1]}${pixelated} ${style[2]}${style[1]}`);
    return tag.replace(/^<image\b/, `<image style="${pixelated}"`);
});

const canvas2d = (w, h, read = false, offscreen = false) => {
    const canvas = offscreen ? new OffscreenCanvas(w, h) : document.createElement('canvas');
    if (!offscreen) {
        canvas.width = w;
        canvas.height = h;
    }
    return [canvas, canvas.getContext('2d', read ? {willReadFrequently: true} : undefined)];
};

// The present outline path: draw once normally, copy into a readback canvas, then read.
const rasterIndirect = (image, width, height, scale = 1) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [first, firstContext] = canvas2d(w, h);
    firstContext.setTransform(scale, 0, 0, scale, 0, 0);
    firstContext.drawImage(image, 0, 0);
    const [second, context] = canvas2d(w, h, true);
    context.clearRect(0, 0, w, h);
    context.drawImage(first, 0, 0, w, h);
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const rasterDirect = (image, width, height, scale = 1, read = false, offscreen = false) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [canvas, context] = canvas2d(w, h, read, offscreen);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};


// Reading a canvas directly can make Chromium rasterize it differently. These variants first
// use the canvas as an image in small or exact copies, then read it or the copy.
const rasterNudgedDirect = (image, width, height, scale = 1, whole = true) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [canvas, context] = canvas2d(w, h);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.drawImage(image, 0, 0);
    const [nudge, nudgeContext] = canvas2d(1, 1);
    if (whole) nudgeContext.drawImage(canvas, 0, 0, 1, 1);
    else nudgeContext.drawImage(canvas, 0, 0);
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const rasterCopyVariant = (image, width, height, scale = 1, mode = 'plain') => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [first, firstContext] = canvas2d(w, h);
    firstContext.setTransform(scale, 0, 0, scale, 0, 0);
    firstContext.drawImage(image, 0, 0);
    const [second, context] = canvas2d(w, h, true);
    if (mode === 'nosmooth') context.imageSmoothingEnabled = false;
    if (mode === 'copy') context.globalCompositeOperation = 'copy';
    context.clearRect(0, 0, w, h);
    context.drawImage(first, 0, 0, w, h);
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const rasterPlainBitmap = async (image, width, height, scale = 1) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const bitmap = await createImageBitmap(image);
    const [canvas, context] = canvas2d(w, h, true);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const rasterResizeBitmap = async (image, width, height, scale = 1, quality = 'high') => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const bitmap = await createImageBitmap(image, {resizeWidth: w, resizeHeight: h, resizeQuality: quality});
    const [canvas, context] = canvas2d(w, h, true);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};


// Copying an already rasterized canvas through an ImageBitmap can move the readback work away
// from the canvas that rasterized the drawing. The worker variant is the pipeline that matters;
// the others separate where a pixel difference first appears.
const rasterBitmapCopy = async (image, width, height, scale = 1, offscreen = false) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [first, firstContext] = canvas2d(w, h);
    firstContext.setTransform(scale, 0, 0, scale, 0, 0);
    firstContext.drawImage(image, 0, 0);
    const bitmap = await createImageBitmap(first);
    const [second, context] = canvas2d(w, h, true, offscreen);
    context.clearRect(0, 0, w, h);
    context.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const pixels = context.getImageData(0, 0, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const bitmapCopyWorkerSource = `
self.onmessage = async event => {
    const {id, bitmap, width, height} = event.data;
    try {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d', {willReadFrequently: true});
        context.clearRect(0, 0, width, height);
        context.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        const pixels = context.getImageData(0, 0, width, height);
        self.postMessage({id, ok: true, pixels: pixels.data.buffer}, [pixels.data.buffer]);
    } catch (error) {
        self.postMessage({id, ok: false, error: String(error && error.message || error)});
    }
};
`;
let bitmapCopyWorker = null;
const copyBitmapWorker = (bitmap, width, height) => new Promise((resolve, reject) => {
    if (!bitmapCopyWorker) bitmapCopyWorker = new Worker(URL.createObjectURL(new Blob([bitmapCopyWorkerSource], {type: 'text/javascript'})));
    const id = Math.random();
    const listener = event => {
        if (event.data.id !== id) return;
        bitmapCopyWorker.removeEventListener('message', listener);
        if (!event.data.ok) return reject(new Error(event.data.error));
        resolve({width, height, data: new Uint8ClampedArray(event.data.pixels)});
    };
    bitmapCopyWorker.addEventListener('message', listener);
    bitmapCopyWorker.postMessage({id, bitmap, width, height}, [bitmap]);
});

const rasterWorkerBitmapCopy = async (image, width, height, scale = 1) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return null;
    const t0 = performance.now();
    const [first, firstContext] = canvas2d(w, h);
    firstContext.setTransform(scale, 0, 0, scale, 0, 0);
    firstContext.drawImage(image, 0, 0);
    const bitmap = await createImageBitmap(first);
    const pixels = await copyBitmapWorker(bitmap, w, h);
    pixels.measuredMs = performance.now() - t0;
    return pixels;
};

const svgWorkerSource = `
self.onmessage = async event => {
    const {id, text, width, height, scale} = event.data;
    try {
        const bitmap = await createImageBitmap(new Blob([text], {type: 'image/svg+xml'}));
        const first = new OffscreenCanvas(width, height);
        const firstContext = first.getContext('2d');
        firstContext.setTransform(scale, 0, 0, scale, 0, 0);
        firstContext.drawImage(bitmap, 0, 0);
        bitmap.close();
        const second = new OffscreenCanvas(width, height);
        const context = second.getContext('2d', {willReadFrequently: true});
        context.clearRect(0, 0, width, height);
        context.drawImage(first, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height);
        self.postMessage({id, ok: true, pixels: pixels.data.buffer}, [pixels.data.buffer]);
    } catch (error) {
        self.postMessage({id, ok: false, error: String(error && error.message || error)});
    }
};
`;
let svgWorker = null;
const rasterSvgWorker = (text, width, height, scale = 1) => new Promise((resolve, reject) => {
    const w = Math.floor(width * scale), h = Math.floor(height * scale);
    if (w <= 0 || h <= 0 || w * h > 6000000) return resolve(null);
    if (!svgWorker) svgWorker = new Worker(URL.createObjectURL(new Blob([svgWorkerSource], {type: 'text/javascript'})));
    const id = Math.random();
    const listener = event => {
        if (event.data.id !== id) return;
        svgWorker.removeEventListener('message', listener);
        if (!event.data.ok) return reject(new Error(event.data.error));
        resolve({width: w, height: h, data: new Uint8ClampedArray(event.data.pixels)});
    };
    svgWorker.addEventListener('message', listener);
    svgWorker.postMessage({id, text, width: w, height: h, scale});
});

const samePixels = async (a, b) => !!a && !!b && a.width === b.width && a.height === b.height &&
    await hash(a.data) === await hash(b.data);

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
    image: /<\s*image[\s>]/.test(text),
    text: /<\s*text[\s>]/.test(text)
});

const keyOf = f => [f.transform, f.stroke ? 'stroke' : 'nostroke', f.image ? 'image' : 'noimage', f.text ? 'text' : 'notext'].join('/');
const METHODS = ['rawIndirect', 'direct', 'cpuDirect', 'offscreenDirect', 'nudgeDirect', 'stripDirect', 'copyNosmooth', 'copyCopy', 'plainBitmap', 'resizeHigh', 'resizeLow', 'blobOutline', 'blobTexture', 'bitmapCopy', 'offscreenBitmapCopy', 'workerBitmapCopy', 'workerSvgIndirect', 'imageStringIndirect', 'imageStringDirect', 'imageStringTexture'];
const blankSvgRow = () => ({
    count: 0, pixels: 0, bytes: 0,
    same: Object.fromEntries(METHODS.map(x => [x, 0])),
    ms: Object.fromEntries(['parse', 'load', 'serialize', 'encode', 'imageString', 'indirect', 'direct', 'cpuDirect', 'offscreenDirect', 'nudgeDirect', 'stripDirect', 'copyNosmooth', 'copyCopy', 'plainBitmap', 'resizeHigh', 'resizeLow', 'bitmapCopy', 'offscreenBitmapCopy', 'workerBitmapCopy', 'workerSvgIndirect'].map(x => [x, 0]))
});
const addSvgRow = (row, value, pixels, bytes) => {
    row.count++;
    row.pixels += pixels;
    row.bytes += bytes;
    for (const name of METHODS) row.same[name] += value[name] ? 1 : 0;
    for (const name in row.ms) row.ms[name] += value.ms[name] || 0;
};

async function probeSvgCostume (bytes, table, totals) {
    const raw = decoder.decode(bytes);
    const fixed = fixupSvgString(raw);
    let normalized, viewBox, ms = {};
    let t = performance.now();
    new DOMParser().parseFromString(fixed, 'text/xml');
    ms.parse = performance.now() - t;
    try {
        t = performance.now();
        const tag = loadSvgString(raw, false);
        ms.load = performance.now() - t;
        t = performance.now();
        normalized = serializeSvgToString(tag);
        ms.serialize = performance.now() - t;
        viewBox = tag.viewBox.baseVal;
    } catch (error) {
        totals.parseErrors++;
        totals.errors[error.message] = (totals.errors[error.message] || 0) + 1;
        return;
    }
    t = performance.now();
    encodeURIComponent(normalized);
    ms.encode = performance.now() - t;

    const width = viewBox.width, height = viewBox.height, pixels = Math.max(0, Math.floor(width) * Math.floor(height));
    const out = {ms};
    try {
        const image = await loadImageData(normalized);
        const time = async (name, make) => {
            const made = await make;
            if (made) ms[name] = made.measuredMs;
            return made;
        };
        const normal = await time('indirect', rasterIndirect(image, width, height));
        const rawImage = await loadImageData(raw);
        const rawBase = rasterIndirect(rawImage, width, height);
        out.rawIndirect = await samePixels(rawBase, normal);
        t = performance.now();
        const imageString = pixelateImageTags(raw);
        ms.imageString = performance.now() - t;
        const stringImage = await loadImageData(imageString);
        const stringIndirect = rasterIndirect(stringImage, width, height);
        out.imageStringIndirect = await samePixels(stringIndirect, normal);
        const stringDirect = rasterDirect(stringImage, width, height);
        out.imageStringDirect = await samePixels(stringDirect, normal);
        const direct = await time('direct', rasterDirect(image, width, height));
        out.direct = await samePixels(direct, normal);
        out.imageStringTexture = await samePixels(stringDirect, direct);
        const cpu = await time('cpuDirect', rasterDirect(image, width, height, 1, true));
        out.cpuDirect = await samePixels(cpu, normal);
        const offscreen = await time('offscreenDirect', rasterDirect(image, width, height, 1, true, true));
        out.offscreenDirect = await samePixels(offscreen, normal);
        const nudged = await time('nudgeDirect', rasterNudgedDirect(image, width, height));
        out.nudgeDirect = await samePixels(nudged, normal);
        const stripped = await time('stripDirect', rasterNudgedDirect(image, width, height, 1, false));
        out.stripDirect = await samePixels(stripped, normal);
        const copyNosmooth = await time('copyNosmooth', rasterCopyVariant(image, width, height, 1, 'nosmooth'));
        out.copyNosmooth = await samePixels(copyNosmooth, normal);
        const copyCopy = await time('copyCopy', rasterCopyVariant(image, width, height, 1, 'copy'));
        out.copyCopy = await samePixels(copyCopy, normal);
        const plainBitmap = await time('plainBitmap', rasterPlainBitmap(image, width, height));
        out.plainBitmap = await samePixels(plainBitmap, normal);
        const resizeHigh = await time('resizeHigh', rasterResizeBitmap(image, width, height, 1, 'high'));
        out.resizeHigh = await samePixels(resizeHigh, normal);
        const resizeLow = await time('resizeLow', rasterResizeBitmap(image, width, height, 1, 'low'));
        out.resizeLow = await samePixels(resizeLow, normal);
        const blobImage = await loadImageBlob(normalized);
        const blobOutline = rasterIndirect(blobImage, width, height);
        out.blobOutline = await samePixels(blobOutline, normal);
        const blobTexture = rasterDirect(blobImage, width, height);
        out.blobTexture = await samePixels(blobTexture, direct);
        const bitmapCopy = await time('bitmapCopy', rasterBitmapCopy(image, width, height));
        out.bitmapCopy = await samePixels(bitmapCopy, normal);
        const offscreenBitmapCopy = await time('offscreenBitmapCopy', rasterBitmapCopy(image, width, height, 1, true));
        out.offscreenBitmapCopy = await samePixels(offscreenBitmapCopy, normal);
        const workerBitmapCopy = await time('workerBitmapCopy', rasterWorkerBitmapCopy(image, width, height));
        out.workerBitmapCopy = await samePixels(workerBitmapCopy, normal);
        let workerSvg = null;
        const workerStart = performance.now();
        try {
            workerSvg = await rasterSvgWorker(normalized, width, height);
            ms.workerSvgIndirect = performance.now() - workerStart;
        } catch (error) {
            ms.workerSvgIndirect = performance.now() - workerStart;
        }
        out.workerSvgIndirect = await samePixels(workerSvg, normal);
    } catch (error) {
        totals.renderErrors++;
        totals.errors[error.message] = (totals.errors[error.message] || 0) + 1;
    }
    const key = keyOf(features(raw));
    table.svg[key] ||= blankSvgRow();
    addSvgRow(table.svg[key], out, pixels, bytes.length);
    totals.costumes++;
    totals.pixels += pixels;
    totals.bytes += bytes.length;
    for (const name in ms) totals.svgMs[name] = (totals.svgMs[name] || 0) + ms[name];
}

const resizeNearest = (image, newWidth, newHeight, offscreen = false) => {
    const [widthCanvas, widthContext] = canvas2d(newWidth, image.height, false, offscreen);
    widthContext.imageSmoothingEnabled = false;
    widthContext.drawImage(image, 0, 0, newWidth, image.height);
    const [heightCanvas, heightContext] = canvas2d(newWidth, newHeight, false, offscreen);
    heightContext.imageSmoothingEnabled = false;
    heightContext.drawImage(widthCanvas, 0, 0, newWidth, newHeight);
    return heightCanvas;
};

const bitmapWorkerSource = `
const canvas2d = (w, h, read = false) => {
    const canvas = new OffscreenCanvas(w, h);
    return [canvas, canvas.getContext('2d', read ? {willReadFrequently: true} : undefined)];
};
const resizeNearest = (image, newWidth, newHeight) => {
    const [widthCanvas, widthContext] = canvas2d(newWidth, image.height);
    widthContext.imageSmoothingEnabled = false;
    widthContext.drawImage(image, 0, 0, newWidth, image.height);
    const [heightCanvas, heightContext] = canvas2d(newWidth, newHeight);
    heightContext.imageSmoothingEnabled = false;
    heightContext.drawImage(widthCanvas, 0, 0, newWidth, newHeight);
    return heightCanvas;
};
self.onmessage = async event => {
    const {id, bytes, res} = event.data;
    try {
        const enlarged = res === 1 ? 2 : 1;
        const decoded = await createImageBitmap(new Blob([bytes]));
        const pixelWidth = decoded.width * enlarged, pixelHeight = decoded.height * enlarged;
        const source = enlarged === 2 ? resizeNearest(decoded, pixelWidth, pixelHeight) : decoded;
        const [canvas, context] = canvas2d(pixelWidth, pixelHeight, true);
        context.clearRect(0, 0, pixelWidth, pixelHeight);
        context.drawImage(source, 0, 0, pixelWidth, pixelHeight);
        const image = context.getImageData(0, 0, pixelWidth, pixelHeight);
        self.postMessage({id, ok: true, width: pixelWidth, height: pixelHeight, pixels: image.data.buffer}, [image.data.buffer]);
    } catch (error) {
        self.postMessage({id, ok: false, error: String(error && error.message || error)});
    }
};
`;
let bitmapWorker = null;
const bitmapPixelsWorker = (bytes, res) => new Promise((resolve, reject) => {
    if (!bitmapWorker) bitmapWorker = new Worker(URL.createObjectURL(new Blob([bitmapWorkerSource], {type: 'text/javascript'})));
    const id = Math.random();
    const listener = event => {
        if (event.data.id !== id) return;
        bitmapWorker.removeEventListener('message', listener);
        if (!event.data.ok) return reject(new Error(event.data.error));
        resolve({width: event.data.width, height: event.data.height, data: new Uint8ClampedArray(event.data.pixels)});
    };
    bitmapWorker.addEventListener('message', listener);
    bitmapWorker.postMessage({id, bytes: bytes.slice(), res});
});

async function probeBitmapCostume (bytes, res, table, totals) {
    const known = imageHeader(bytes);
    if (!known) {
        totals.parseErrors++;
        return;
    }
    const enlarged = res === 1 ? 2 : 1;
    const pixelWidth = known[0] * enlarged, pixelHeight = known[1] * enlarged;
    const pixels = pixelWidth * pixelHeight;
    const out = {ms: {}};
    try {
        let t = performance.now();
        const decoded = await createImageBitmap(new Blob([bytes]));
        out.ms.decode = performance.now() - t;
        t = performance.now();
        const source = enlarged === 2 ? resizeNearest(decoded, pixelWidth, pixelHeight) : decoded;
        out.ms.resize = performance.now() - t;
        t = performance.now();
        const [canvas, context] = canvas2d(pixelWidth, pixelHeight, true);
        context.clearRect(0, 0, pixelWidth, pixelHeight);
        context.drawImage(source, 0, 0, pixelWidth, pixelHeight);
        const baseline = context.getImageData(0, 0, pixelWidth, pixelHeight);
        out.ms.read = performance.now() - t;
        out.direct = false;
        if (enlarged === 2) {
            t = performance.now();
            const directContext = source.getContext('2d', {willReadFrequently: true});
            const direct = directContext.getImageData(0, 0, pixelWidth, pixelHeight);
            out.ms.direct = performance.now() - t;
            out.direct = await samePixels(direct, baseline);
        }
        t = performance.now();
        const worker = await bitmapPixelsWorker(bytes, res);
        out.ms.workerElapsed = performance.now() - t;
        out.worker = await samePixels(worker, baseline);
    } catch (error) {
        totals.renderErrors++;
        totals.errors[error.message] = (totals.errors[error.message] || 0) + 1;
    }
    const key = `bitmap/res${res === 1 ? 1 : 2}`;
    table.bitmap[key] ||= {count: 0, pixels: 0, bytes: 0, direct: 0, worker: 0, ms: {decode: 0, resize: 0, read: 0, direct: 0, workerElapsed: 0}};
    const row = table.bitmap[key];
    row.count++;
    row.pixels += pixels;
    row.bytes += bytes.length;
    row.direct += out.direct ? 1 : 0;
    row.worker += out.worker ? 1 : 0;
    for (const name in row.ms) row.ms[name] += out.ms[name] || 0;
    totals.bitmaps++;
}

async function probeProject (id, table, totals) {
    const project = await (await fetch(`/corpus/replay/${id}/project.json`)).json();
    const seen = new Set();
    for (const target of project.targets || []) {
        for (const costume of target.costumes || []) {
            if (seen.has(costume.md5ext)) continue;
            seen.add(costume.md5ext);
            const bytes = new Uint8Array(await (await fetch(`/corpus/replay/${id}/assets/${encodeURIComponent(costume.md5ext)}`)).arrayBuffer());
            if (costume.dataFormat === 'svg') await probeSvgCostume(bytes, table, totals);
            else if (costume.dataFormat === 'png' || costume.dataFormat === 'jpg' || costume.dataFormat === 'jpeg') {
                await probeBitmapCostume(bytes, costume.bitmapResolution || 2, table, totals);
            }
        }
    }
    totals.projects++;
}

window.assetProbe = async ids => {
    const table = {svg: {}, bitmap: {}};
    const totals = {projects: 0, costumes: 0, bitmaps: 0, pixels: 0, bytes: 0, parseErrors: 0, renderErrors: 0, errors: {}, svgMs: {}};
    for (const id of ids) await probeProject(id, table, totals);
    return {table, totals};
};
