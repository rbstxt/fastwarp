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
    texSubImage: 0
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
        textureWidth: variant ? variant.width : 0,
        textureHeight: variant ? variant.height : 0,
        textureHash: await sha256(texture),
        sourceSrcHash: costume && costume.source && costume.source.src ? await sha256(new TextEncoder().encode(costume.source.src)) : null,
        silhouetteWidth: silhouette ? silhouette._width : 0,
        silhouetteHeight: silhouette ? silhouette._height : 0,
        silhouetteHash: await sha256(silhouette && silhouette._colorData)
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

    let mipMs = 0, outlineMs = 0;
    const records = [];
    for (const [globalId, description] of descriptions.entries()) {
        const costume = renderer.costumes.costumes[globalId];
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
        mipMs: +mipMs.toFixed(3),
        outlineMs: +outlineMs.toFixed(3),
        timed,
        mainMs: +counterTotal(timed).toFixed(3),
        records
    };
};


const sameNumber = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const compareRecords = (base, opt) => {
    const mismatches = [];
    const count = Math.max(base.length, opt.length);
    for (let i = 0; i < count; i++) {
        const a = base[i], b = opt[i];
        const bad = [];
        if (!a || !b) bad.push('missing');
        else {
            if ((a.metrics || []).length !== (b.metrics || []).length || !(a.metrics || []).every((x, j) => sameNumber(x, b.metrics[j]))) bad.push('metrics');
            for (const key of ['type', 'loaded', 'textureWidth', 'textureHeight', 'textureHash', 'sourceSrcHash', 'silhouetteWidth', 'silhouetteHeight', 'silhouetteHash']) {
                if (!sameNumber(a[key], b[key])) bad.push(key);
            }
        }
        if (bad.length) mismatches.push({costume: i, bad, md5ext: (a || b).md5ext, features: (a || b).features, base: a && {
            metrics: a.metrics, textureWidth: a.textureWidth, textureHeight: a.textureHeight,
            textureHash: a.textureHash && a.textureHash.slice(0, 16), sourceSrcHash: a.sourceSrcHash && a.sourceSrcHash.slice(0, 16), silhouetteWidth: a.silhouetteWidth,
            silhouetteHeight: a.silhouetteHeight, silhouetteHash: a.silhouetteHash && a.silhouetteHash.slice(0, 16)
        }, opt: b && {
            metrics: b.metrics, textureWidth: b.textureWidth, textureHeight: b.textureHeight,
            textureHash: b.textureHash && b.textureHash.slice(0, 16), sourceSrcHash: b.sourceSrcHash && b.sourceSrcHash.slice(0, 16), silhouetteWidth: b.silhouetteWidth,
            silhouetteHeight: b.silhouetteHeight, silhouetteHash: b.silhouetteHash && b.silhouetteHash.slice(0, 16)
        }});
    }
    return mismatches;
};

const withoutRecords = result => Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'records'));

let simpleNormalizedSvgForScan = null;

const buildPaths = {
    base: '/base-web/render',
    opt: '/opt-web/render'
};

window.assetCompare = async ids => {
    simpleNormalizedSvgForScan = (await import(`${buildPaths.opt}/svg/simple-svg.js`)).simpleNormalizedSvg;
    const builds = {
        base: await makeBuild(buildPaths.base),
        opt: await makeBuild(buildPaths.opt)
    };
    const projects = [];
    const totals = {
        projects: 0,
        costumes: 0,
        equalProjects: 0,
        mismatchedCostumes: 0,
        base: {mainMs: 0, elapsed: 0, addElapsed: 0, openElapsed: 0, mipMs: 0, outlineMs: 0, timed: {}},
        opt: {mainMs: 0, elapsed: 0, addElapsed: 0, openElapsed: 0, mipMs: 0, outlineMs: 0, timed: {}}
    };
    for (const id of ids) {
        const info = await fetchProject(id);
        info.id = id;
        const base = await prepare(builds.base, info);
        const opt = await prepare(builds.opt, info);
        const mismatches = compareRecords(base.records, opt.records);
        projects.push({
            id,
            costumes: base.costumes,
            equal: mismatches.length === 0,
            mismatches,
            base: withoutRecords(base),
            opt: withoutRecords(opt)
        });
        totals.projects++;
        totals.costumes += base.costumes;
        totals.equalProjects += mismatches.length === 0 ? 1 : 0;
        totals.mismatchedCostumes += mismatches.length;
        for (const side of ['base', 'opt']) {
            const result = side === 'base' ? base : opt, total = totals[side];
            for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'mipMs', 'outlineMs']) total[key] += result[key];
            for (const [key, value] of Object.entries(result.timed)) total.timed[key] = (total.timed[key] || 0) + value;
        }
    }
    for (const side of ['base', 'opt']) {
        for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'mipMs', 'outlineMs']) totals[side][key] = +totals[side][key].toFixed(3);
        for (const key in totals[side].timed) totals[side].timed[key] = +totals[side].timed[key].toFixed(3);
    }
    totals.ratios = {
        main: totals.opt.mainMs / totals.base.mainMs,
        elapsed: totals.opt.elapsed / totals.base.elapsed,
        mip: totals.opt.mipMs / totals.base.mipMs,
        outline: totals.opt.outlineMs / totals.base.outlineMs
    };
    return {projects, totals};
};
