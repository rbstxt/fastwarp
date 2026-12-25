// Compares two copies of the renderer on real projects. The report is counts, timings and
// hashes only; project pictures never leave the job.

const counters = {
    domParse: 0,
    xmlSerialize: 0,
    encodeUri: 0,
    getBBox: 0,
    drawImage: 0,
    getImageData: 0,
    texImage: 0,
    texSubImage: 0,
    createBitmap: 0,
    workerMessage: 0
};

const timeMethod = (object, method, counter) => {
    if (!object) return;
    const original = object[method];
    object[method] = function (...args) {
        const start = performance.now();
        try {
            return original.apply(this, args);
        } finally {
            counters[counter] += performance.now() - start;
        }
    };
};

timeMethod(DOMParser.prototype, 'parseFromString', 'domParse');
timeMethod(XMLSerializer.prototype, 'serializeToString', 'xmlSerialize');
timeMethod(CanvasRenderingContext2D.prototype, 'drawImage', 'drawImage');
timeMethod(CanvasRenderingContext2D.prototype, 'getImageData', 'getImageData');
timeMethod(WebGL2RenderingContext.prototype, 'texImage2D', 'texImage');
timeMethod(WebGL2RenderingContext.prototype, 'texSubImage2D', 'texSubImage');
if (typeof SVGGraphicsElement !== 'undefined') timeMethod(SVGGraphicsElement.prototype, 'getBBox', 'getBBox');
if (typeof createImageBitmap === 'function') {
    const plainCreateImageBitmap = window.createImageBitmap;
    window.createImageBitmap = function (...args) {
        const start = performance.now();
        try {
            return plainCreateImageBitmap.apply(this, args);
        } finally {
            counters.createBitmap += performance.now() - start;
        }
    };
}
if (typeof Worker === 'function') timeMethod(Worker.prototype, 'postMessage', 'workerMessage');
const plainEncodeURIComponent = window.encodeURIComponent;
window.encodeURIComponent = function (...args) {
    const start = performance.now();
    try {
        return plainEncodeURIComponent.apply(this, args);
    } finally {
        counters.encodeUri += performance.now() - start;
    }
};

const resetCounters = () => {
    for (const key in counters) counters[key] = 0;
};
const counterSnapshot = () => Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, +value.toFixed(3)]));
const counterTotal = values => Object.values(values).reduce((sum, value) => sum + value, 0);

const sha256 = async bytes => {
    if (!bytes) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map(x => x.toString(16).padStart(2, '0')).join('');
};

const assetDescriptions = project => {
    const out = [];
    for (const [targetIndex, target] of (project.targets || []).entries()) {
        for (const [index, costume] of (target.costumes || []).entries()) {
            out.push({
                targetIndex,
                index,
                md5ext: costume.md5ext || `${costume.assetId}.${costume.dataFormat}`,
                dataFormat: costume.dataFormat,
                cx: costume.rotationCenterX,
                cy: costume.rotationCenterY,
                res: costume.bitmapResolution ?? 1,
                worn: index === target.currentCostume
            });
        }
    }
    return out;
};

const textDecoder = new TextDecoder();
const scanFeatures = (bytes, format, simpleNormalizedSvg) => {
    if (String(format).toLowerCase() !== 'svg') return {format};
    const text = textDecoder.decode(bytes);
    const transforms = [...text.matchAll(/\stransform\s*=\s*(["'])(.*?)\1/g)].map(match => match[2]);
    return {
        format,
        simple: !!simpleNormalizedSvg(text),
        transform: transforms.length ? transforms.join(' ').slice(0, 120) : '',
        image: /<\s*image[\s>]/.test(text),
        text: /<\s*text[\s>]/.test(text),
        stroke: /(?:\sstroke\s*=\s*(['"])(?!none\1)|stroke\s*:)/.test(text)
    };
};

const fetchProject = async id => {
    const project = await (await fetch(`/corpus/replay/${id}/project.json`)).json();
    const descriptions = assetDescriptions(project);
    const names = [...new Set(descriptions.map(costume => costume.md5ext))];
    const assets = new Map();
    await Promise.all(names.map(async name => {
        const bytes = new Uint8Array(await (await fetch(`/corpus/replay/${id}/assets/${encodeURIComponent(name)}`)).arrayBuffer());
        assets.set(name, bytes);
    }));
    for (const costume of descriptions) {
        costume.features = scanFeatures(assets.get(costume.md5ext), costume.dataFormat, simpleNormalizedSvgForScan || (() => null));
    }
    return {project, descriptions, assets};
};

const makeBuild = async path => {
    const renderModule = await import(`${path}/index.js`);
    const fontsModule = await import(`${path}/fonts.js`);
    const canvas = document.createElement('canvas');
    const renderer = renderModule.default(canvas, {width: 480, height: 360});
    return {renderer, customFontSet: fontsModule.customFontSet};
};

const tileHashes = (pixels, width, height, grid = 16) => {
    if (!pixels || width <= 0 || height <= 0) return null;
    const out = [];
    for (let ty = 0; ty < grid; ty++) {
        const y0 = Math.floor(ty * height / grid), y1 = Math.floor((ty + 1) * height / grid);
        for (let tx = 0; tx < grid; tx++) {
            const x0 = Math.floor(tx * width / grid), x1 = Math.floor((tx + 1) * width / grid);
            let hash = 2166136261 >>> 0;
            for (let y = y0; y < y1; y++) {
                let index = (y * width + x0) * 4;
                for (let x = x0; x < x1; x++) {
                    for (let channel = 0; channel < 4; channel++, index++) {
                        hash = Math.imul(hash ^ pixels[index], 16777619) >>> 0;
                    }
                }
            }
            out.push(hash.toString(16).padStart(8, '0'));
        }
    }
    return out;
};

const texturePixels = (renderer, variant) => {
    if (!variant || !variant.texture || variant.width <= 0 || variant.height <= 0) return null;
    const gl = renderer.gl;
    const framebuffer = renderer.__assetCompareFramebuffer ||= gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, variant.texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
    const x = Math.round((variant.u0 * variant.textureWidth) - 0.5);
    const y = Math.round((variant.v0 * variant.textureHeight) - 0.5);
    const pixels = new Uint8Array(variant.width * variant.height * 4);
    gl.readPixels(x, y, variant.width, variant.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels;
};

const finishTextureReads = renderer => {
    const gl = renderer.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // The renderer keeps its own framebuffer-binding cache. Make the next helper call restore null.
    renderer._glFramebuffer = -1;
};

const recordCostume = async (renderer, costume, variant, silhouette, metrics, description) => {
    const texture = texturePixels(renderer, variant);
    if (silhouette && silhouette.unlazy) silhouette.unlazy();
    return {
        md5ext: description && description.md5ext,
        dataFormat: description && description.dataFormat,
        features: description && description.features,
        metrics: metrics ? [metrics.width, metrics.height, metrics.centerX, metrics.centerY] : null,
        type: costume && costume.type,
        loaded: !!(costume && costume.imageLoaded),
        preparedEarly: !!(description && description.preparedEarly),
        photo: !!(description && description.photo),
        textureWidth: variant ? variant.width : 0,
        textureHeight: variant ? variant.height : 0,
        textureHash: await sha256(texture),
        textureTiles: tileHashes(texture, variant ? variant.width : 0, variant ? variant.height : 0),
        sourceSrcHash: costume && costume.source && costume.source.src ? await sha256(new TextEncoder().encode(costume.source.src)) : null,
        silhouetteWidth: silhouette ? silhouette._width : 0,
        silhouetteHeight: silhouette ? silhouette._height : 0,
        silhouetteHash: await sha256(silhouette && silhouette._colorData),
        silhouetteTiles: silhouette ? tileHashes(silhouette._colorData, silhouette._width, silhouette._height) : null
    };
};

const prepare = async (build, info) => {
    const {renderer, customFontSet} = build;
    const {project, descriptions, assets} = info;
    const fontAssets = name => assets.get(name) || fetch(`/corpus/replay/${info.id}/assets/${encodeURIComponent(name)}`)
        .then(async response => new Uint8Array(await response.arrayBuffer()));
    renderer.reset(480, 360, customFontSet(project.customFonts || [], fontAssets));
    renderer.costumes.lazy = true;
    renderer.costumes.eagerSvg = false;

    resetCounters();
    const start = performance.now();
    let addElapsed = 0;
    {
        const t0 = performance.now();
        await Promise.all(descriptions.map((costume, globalId) => (async () => {
            costume.metrics = await renderer.addCostume(globalId, {
                bytes: assets.get(costume.md5ext),
                dataFormat: costume.dataFormat,
                cx: costume.cx,
                cy: costume.cy,
                res: costume.res,
                worn: costume.worn
            });
        })()));
        addElapsed = performance.now() - t0;
    }

    const openStart = performance.now();
    await renderer.costumes.openAll();
    const openElapsed = performance.now() - openStart;

    const prepareStart = performance.now();
    while (renderer.costumes.prepareOutline());
    if (renderer.costumes.finishOutlines) await renderer.costumes.finishOutlines();
    const prepareElapsed = performance.now() - prepareStart;

    let mipMs = 0, outlineMs = 0;
    const records = [];
    for (const [globalId, description] of descriptions.entries()) {
        const costume = renderer.costumes.costumes[globalId];
        description.preparedEarly = !!(costume && costume.early);
        description.photo = !!(costume && costume.photo);
        let t0 = performance.now();
        const variant = renderer.costumes.variantFor(costume, 100, 100);
        mipMs += performance.now() - t0;
        t0 = performance.now();
        const silhouette = renderer.costumes.silhouetteFor(costume, 100, 100);
        if (silhouette && silhouette.unlazy) silhouette.unlazy();
        outlineMs += performance.now() - t0;
        records.push(await recordCostume(renderer, costume, variant, silhouette, description.metrics, description));
    }
    finishTextureReads(renderer);
    const elapsed = performance.now() - start;
    const timed = counterSnapshot();
    return {
        costumes: descriptions.length,
        elapsed: +elapsed.toFixed(3),
        addElapsed: +addElapsed.toFixed(3),
        openElapsed: +openElapsed.toFixed(3),
        prepareElapsed: +prepareElapsed.toFixed(3),
        mipMs: +mipMs.toFixed(3),
        outlineMs: +outlineMs.toFixed(3),
        timed,
        mainMs: +counterTotal(timed).toFixed(3),
        records
    };
};


let simpleNormalizedSvgForScan = null;

const buildPaths = {
    base: '/base-web/render',
    opt: '/opt-web/render'
};

// Prepares every project with one renderer copy. The runner asks for the copies in separate
// browser processes: embedded raster drawings are cached by the browser, and two copies in one
// process do not rasterize cold in the same state.
window.assetPrepare = async (ids, side) => {
    simpleNormalizedSvgForScan = (await import(`${buildPaths.opt}/svg/simple-svg.js`)).simpleNormalizedSvg;
    const build = await makeBuild(buildPaths[side]);
    const projects = [];
    for (const id of ids) {
        const info = await fetchProject(id);
        info.id = id;
        const result = await prepare(build, info);
        result.id = id;
        projects.push(result);
    }
    return projects;
};
