// SPDX-License-Identifier: GPL-3.0-only
// Fast SVGSkin hydration + background pre-hydration + Blob/data-URI loading for scratch-render.
// Eliminates blank pen.stamp / sequential SVG frame misses and unresolved Promise leaks while
// preserving TurboWarp SVG normalization for complex vector art and custom fonts.

import {loadSvgString, serializeSvgToString} from '@turbowarp/scratch-svg-renderer';
import getRenderFonts from './render-fonts.js';
import {perfSpan} from './perf-marks.js';

const SVG_OPEN_RE = /<svg\b[^>]*>/i;
const VIEWBOX_RE = /\bviewBox\s*=\s*["']\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[,\s]+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[,\s]+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[,\s]+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*["']/i;
const IMAGE_TAG_RE = /<image\b[^>]*>/gi;
const DATA_HREF_RE = /\b(?:xlink:)?href\s*=\s*["'](data:image\/(?:png|jpeg|jpg|webp|gif);base64,[^"']+)["']/i;
const COMPLEX_SVG_RE = /<(?:text|tspan|textPath|use|style|script|foreignObject|path|rect|circle|ellipse|polygon|polyline|line|filter|clipPath|mask|pattern)\b/i;
const TRANSFORM_RE = /\btransform\s*=/i;
const VISUAL_ATTR_RE = /\b(?:opacity|style|preserveAspectRatio|visibility|filter|clip-path|mask)\s*=/i;
// Identity attributes emitted by Paper.js / Scratch Paint on wrapper <g>/<image> nodes.
const NOOP_STYLE_RE = /\bstyle\s*=\s*["']\s*mix-blend-mode\s*:\s*normal\s*;?\s*["']/gi;
const NOOP_SCALE_ONE_RE = /\btransform\s*=\s*["']\s*scale\(\s*1(?:\.0+)?\s*[,\s]\s*1(?:\.0+)?\s*\)\s*["']/gi;
const ATTR_NUM = (tag, name) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)(?:px)?\\s*["']`, 'i').exec(tag);
    return m ? Number(m[1]) : null;
};

function fastParseViewBox(svgData) {
    if (typeof svgData !== 'string') return null;
    const head = svgData.length > 4096 ? svgData.slice(0, 4096) : svgData;
    const tagMatch = SVG_OPEN_RE.exec(head);
    if (!tagMatch) return null;
    const vbMatch = VIEWBOX_RE.exec(tagMatch[0]);
    if (!vbMatch) return null;
    const x = Number(vbMatch[1]);
    const y = Number(vbMatch[2]);
    const width = Number(vbMatch[3]);
    const height = Number(vbMatch[4]);
    if (!Number.isFinite(x) || !Number.isFinite(y) ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width < 0 || height < 0) {
        return null;
    }
    return {x, y, width, height};
}

const PIXELATED_STYLE = 'image-rendering: optimizespeed; image-rendering: pixelated;';
const SVG_DIM_ATTR_RE = (name) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i');
const STYLE_ATTR_RE = /\bstyle\s*=\s*(["'])([\s\S]*?)\1/i;

// Lightweight normalization for single-<image> SVGs on the raw-svg-blob fast path:
// 1) Ensures <svg> has explicit numeric width/height matching viewBox (without them,
//    SVGSkin.createMIP(2) at DPR=2 clips/scales the SVG incorrectly and breaks touching color).
// 2) Injects `@turbowarp/scratch-svg-renderer`'s pixelated image-rendering style onto <image>.
// Returns null if the markup is unusual so caller falls back to full loadSvgString normalization.
function normalizeRawSingleImageSvg(svgData, vb) {
    const svgMatch = SVG_OPEN_RE.exec(svgData);
    if (!svgMatch) return null;
    let svgOpen = svgMatch[0];
    const hasWidth = SVG_DIM_ATTR_RE('width').exec(svgOpen);
    const hasHeight = SVG_DIM_ATTR_RE('height').exec(svgOpen);
    // If width or height uses percentage/em/etc. (not plain number / px), defer to full loadSvgString.
    const isPlainNumOrPx = m => /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:px)?\s*$/i.test(m[1]);
    if ((hasWidth && !isPlainNumOrPx(hasWidth)) || (hasHeight && !isPlainNumOrPx(hasHeight))) {
        return null;
    }
    let extraAttrs = '';
    if (!hasWidth) extraAttrs += ` width="${vb.width}"`;
    if (!hasHeight) extraAttrs += ` height="${vb.height}"`;
    if (extraAttrs) {
        const selfClose = svgOpen.endsWith('/>');
        svgOpen = selfClose
            ? `${svgOpen.slice(0, -2)}${extraAttrs}/>`
            : `${svgOpen.slice(0, -1)}${extraAttrs}>`;
    }
    let out = svgData.slice(0, svgMatch.index) + svgOpen + svgData.slice(svgMatch.index + svgMatch[0].length);

    IMAGE_TAG_RE.lastIndex = 0;
    const imgMatch = IMAGE_TAG_RE.exec(out);
    if (!imgMatch) return null;
    let imgTag = imgMatch[0];
    const styleMatch = STYLE_ATTR_RE.exec(imgTag);
    if (styleMatch) {
        if (!/image-rendering\s*:/i.test(styleMatch[2])) {
            const quote = styleMatch[1];
            const replacement = `style=${quote}${PIXELATED_STYLE} ${styleMatch[2]}${quote}`;
            imgTag = imgTag.slice(0, styleMatch.index) + replacement + imgTag.slice(styleMatch.index + styleMatch[0].length);
        }
    } else {
        const selfClose = imgTag.endsWith('/>');
        imgTag = selfClose
            ? `${imgTag.slice(0, -2)} style="${PIXELATED_STYLE}"/>`
            : `${imgTag.slice(0, -1)} style="${PIXELATED_STYLE}">`;
    }
    return out.slice(0, imgMatch.index) + imgTag + out.slice(imgMatch.index + imgMatch[0].length);
}

// Fast-path detector for SVGs that only wrap a single embedded raster <image xlink:href="data:image/...">
// (e.g. CharFX / video-to-SVG frames). Bypasses synchronous DOMParser + XMLSerializer completely.
function detectSingleImageWrapper(svgData, vb) {
    if (!vb || typeof svgData !== 'string') return null;
    if (COMPLEX_SVG_RE.test(svgData)) return null;
    IMAGE_TAG_RE.lastIndex = 0;
    const first = IMAGE_TAG_RE.exec(svgData);
    if (!first) return null;
    if (IMAGE_TAG_RE.exec(svgData)) return null; // more than one <image>
    const imageTag = first[0];
    const hrefMatch = DATA_HREF_RE.exec(imageTag);
    if (!hrefMatch) return null;

    // Direct raster data-URI decode when there are no non-identity transforms/visual modifiers
    // and <image> matches the viewBox. Strip only the data URI body before checking attributes
    // so scanning stays O(markup) instead of O(base64 payload).
    const markupOnly = `${svgData.slice(0, first.index)}${imageTag.replace(hrefMatch[1], '')}${svgData.slice(first.index + imageTag.length)}`
        .replace(NOOP_STYLE_RE, '')
        .replace(NOOP_SCALE_ONE_RE, '');
    if (!TRANSFORM_RE.test(markupOnly) && !VISUAL_ATTR_RE.test(markupOnly)) {
        const ix = ATTR_NUM(imageTag, 'x') ?? 0;
        const iy = ATTR_NUM(imageTag, 'y') ?? 0;
        const iw = ATTR_NUM(imageTag, 'width');
        const ih = ATTR_NUM(imageTag, 'height');
        const xOk = Math.abs(ix - vb.x) < 0.01;
        const yOk = Math.abs(iy - vb.y) < 0.01;
        const wOk = iw === null || Math.abs(iw - vb.width) < 0.01;
        const hOk = ih === null || Math.abs(ih - vb.height) < 0.01;
        if (xOk && yOk && wOk && hOk) {
            return {mode: 'direct-data-uri', dataUri: hrefMatch[1], vb};
        }
    }
    // Otherwise still bypass DOMParser + XMLSerializer by feeding the SVG blob directly.
    return {mode: 'raw-svg-blob', vb};
}

let patchedProto = null;

export function installFastSvgSkin(renderer) {
    const hydrating = new Set();
    const pendingSkins = new Set();
    let attachedVm = null;
    let detached = false;
    // True from the start of installing a project until its first stage draw has been launched:
    // parsing hidden costumes while the project is still being installed only delays that draw.
    let bgSuppressed = false;
    let idleScheduled = false;
    let idleHandle = null;
    let bgQueue = [];
    let bgCursor = 0;
    let bgGen = 0;
    let prioritizingRun = false;
    const IDLE_MAX_IN_FLIGHT = 64;
    const IDLE_BATCH_SIZE = 32;
    const RUN_MAX_SKINS = 64;
    const RUN_WAVE_SIZE = 16;
    const RUN_FAST_RASTER_MAX_SKINS = 320;
    const RUN_FAST_RASTER_WAVE_SIZE = 32;

    const isVmRunning = () => Boolean(attachedVm?.runtime?.threads?.length > 0 || attachedVm?.blood?.running);
    const isBgPaused = () => prioritizingRun || isVmRunning();

    const cancelBg = () => {
        bgGen++;
        bgQueue = [];
        bgCursor = 0;
        if (idleHandle !== null) {
            if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle);
            else clearTimeout(idleHandle);
            idleHandle = null;
        }
        idleScheduled = false;
    };

    const scheduleBgDrain = (urgent = false) => {
        if (detached || idleScheduled) return;
        // Pause low-priority background DOMParser hydration while VM threads are actively running,
        // while Green Flag startup priming is in progress, or until the project being installed has
        // finished installing: the visible costumes are hydrated on demand by the first draw.
        if (!urgent && (bgSuppressed || isBgPaused())) return;
        if (bgCursor >= bgQueue.length && pendingSkins.size === 0) return;
        idleScheduled = true;
        const run = () => {
            idleScheduled = false;
            idleHandle = null;
            if (!urgent && (bgSuppressed || isBgPaused())) return;
            drainBgBatch(IDLE_BATCH_SIZE);
        };
        idleHandle = setTimeout(run, 0);
    };

    const hydrateSkin = skin => {
        if (!skin || !skin._rwPendingSvg) return false;
        const start = performance.now();
        skin._rwHydrate();
        perfSpan('svg-hydrate-sync', start);
        return true;
    };

    const drainBgBatch = batchSize => {
        if (bgSuppressed || isBgPaused()) return;
        let started = 0;
        while (started < batchSize && hydrating.size < IDLE_MAX_IN_FLIGHT && bgCursor < bgQueue.length) {
            const skin = bgQueue[bgCursor++];
            if (skin && skin._rwPendingSvg) {
                hydrateSkin(skin);
                started++;
            }
        }
        if (bgCursor >= bgQueue.length) {
            bgQueue = [];
            bgCursor = 0;
            for (const skin of pendingSkins) {
                if (started >= batchSize || hydrating.size >= IDLE_MAX_IN_FLIGHT) break;
                if (skin._rwPendingSvg) {
                    hydrateSkin(skin);
                    started++;
                }
            }
        }
        if (!bgSuppressed && !isBgPaused() && (bgCursor < bgQueue.length || pendingSkins.size > 0)) {
            scheduleBgDrain(false);
        }
    };

    const analyzePending = pending => {
        if (!pending._rwAnalysis) {
            const vb = fastParseViewBox(pending.svgData);
            pending._rwAnalysis = {
                vb,
                wrapper: vb ? detectSingleImageWrapper(pending.svgData, vb) : null,
            };
        }
        return pending._rwAnalysis;
    };

    const isFastDirectRasterPending = skin => {
        const pending = skin?._rwPendingSvg;
        if (!pending) return false;
        if (skin._renderer?.customFonts && Object.keys(skin._renderer.customFonts).length > 0) return false;
        return analyzePending(pending).wrapper?.mode === 'direct-data-uri';
    };

    const hydrateNeighbors = skin => {
        const meta = skin._rwCostumeMeta;
        if (!meta) return;
        const costumes = meta.target?.sprite?.costumes;
        if (!costumes || costumes.length <= 1) return;
        if (prioritizingRun) return;
        const len = costumes.length;
        const base = meta.index;
        if (isVmRunning()) {
            // Sliding lookahead (+1..+16, -1) during live playback ONLY for fast direct-data-uri
            // single-<image> pen_stamp frames (e.g. CharFX's 299 sequential raster frames):
            // zero DOMParser, zero SVG Blobs, zero main-thread stalls, and ~0% blank stamps.
            // Complex vector SVGs (e.g. Somato Labyrinth) are never eagerly prefetched mid-playback.
            if (!meta.isPen || skin._rwLiveNeighborsDone) return;
            const LIVE_PREFETCH_CAP = 24;
            let anyPendingRemaining = false;
            for (let offset = 1; offset <= 32; offset++) {
                const idx = (base + offset) % len;
                const neighborId = costumes[idx]?.skinId;
                if (neighborId == null) continue;
                const neighbor = renderer._allSkins[neighborId];
                if (!neighbor || !neighbor._rwPendingSvg) continue;
                if (!isFastDirectRasterPending(neighbor)) continue;
                if (hydrating.size >= LIVE_PREFETCH_CAP) {
                    anyPendingRemaining = true;
                    break;
                }
                hydrateSkin(neighbor);
            }
            if (!anyPendingRemaining) {
                const prevIdx = (base - 1 + len) % len;
                const prevSkin = renderer._allSkins[costumes[prevIdx]?.skinId];
                if (prevSkin && prevSkin._rwPendingSvg && isFastDirectRasterPending(prevSkin)
                    && hydrating.size < LIVE_PREFETCH_CAP) {
                    hydrateSkin(prevSkin);
                }
                skin._rwLiveNeighborsDone = true;
            }
            return;
        }
        if (skin._rwNeighborsGen === bgGen) return;
        skin._rwNeighborsGen = bgGen;
        const toFront = [];
        for (const offset of [1, 2, 3, 4, -1]) {
            const idx = ((base + offset) % len + len) % len;
            const neighborId = costumes[idx]?.skinId;
            if (neighborId == null) continue;
            const neighbor = renderer._allSkins[neighborId];
            if (neighbor && neighbor._rwPendingSvg) {
                toFront.push(neighbor);
            }
        }
        if (toFront.length > 0) {
            bgQueue = [...toFront, ...bgQueue.slice(bgCursor)];
            bgCursor = 0;
            scheduleBgDrain(false);
        }
    };

    // Discover SVGSkin.prototype cleanly without importing private scratch-render paths.
    if (!patchedProto) {
        const probeId = renderer.createSVGSkin('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>', [0, 0]);
        const probeSkin = renderer._allSkins[probeId];
        const proto = probeSkin ? Object.getPrototypeOf(probeSkin) : null;
        renderer.destroySkin(probeId);
        if (!proto || typeof proto.setSVG !== 'function') return;
        patchedProto = proto;

        const origSetSVG = proto.setSVG;
        const origGetTexture = proto.getTexture;
        const origCreateMIP = proto.createMIP;
        const origUpdateSilhouette = proto.updateSilhouette;
        const origDispose = proto.dispose;

        if (typeof origCreateMIP === 'function') {
            proto.createMIP = function (scale) {
                if (this._rwDirectRaster && this._context) {
                    const prev = this._context.imageSmoothingEnabled;
                    this._context.imageSmoothingEnabled = false;
                    try {
                        return origCreateMIP.call(this, scale);
                    } finally {
                        this._context.imageSmoothingEnabled = prev;
                    }
                }
                return origCreateMIP.call(this, scale);
            };
        }

        const revokeBlob = skin => {
            if (skin._rwBlobUrl) {
                URL.revokeObjectURL(skin._rwBlobUrl);
                skin._rwBlobUrl = null;
            }
        };

        const cancelPendingLoad = skin => {
            skin._rwHydrateGen = (skin._rwHydrateGen || 0) + 1;
            if (skin._svgImage) {
                skin._svgImage.onload = null;
                skin._svgImage.onerror = null;
            }
            revokeBlob(skin);
            if (skin._rwFinishLoad) {
                const finish = skin._rwFinishLoad;
                skin._rwFinishLoad = null;
                finish();
            }
        };

        // Counts as one load in flight from the start of the font download until the image is ready, so
        // the green flag waits for it and the background drain does not pick the skin up again.
        const hydrateWithFonts = (skin, svgData, rotationCenter, pending) => {
            cancelPendingLoad(skin);
            skin._rwPendingSvg = null;
            skin._renderer?._rwPendingSkins?.delete(skin);
            skin._svgImageLoaded = false;
            const tracker = skin._renderer?._rwHydrating;
            const gen = skin._rwHydrateGen;
            let resolveLoad;
            const loadPromise = new Promise(resolve => {
                resolveLoad = resolve;
            });
            const finishLoad = () => {
                tracker?.delete(loadPromise);
                resolveLoad();
                skin._renderer?._rwOnHydrateComplete?.();
            };
            skin._rwFinishLoad = finishLoad;
            skin._rwLoadPromise = loadPromise;
            tracker?.add(loadPromise);
            getRenderFonts.load().then(() => {
                if (skin._rwHydrateGen !== gen) return; // replaced or disposed; already finished
                skin._rwFinishLoad = null;
                skin._rwLoadPromise = null;
                try {
                    hydrateNow(skin, svgData, rotationCenter, pending);
                } catch {
                    revokeBlob(skin);
                    origSetSVG.call(skin, svgData, rotationCenter);
                }
                Promise.resolve(skin._rwLoadPromise).then(finishLoad);
            });
        };

        const hydrateNow = (skin, svgData, rotationCenter, pending = null) => {
            // The built-in fonts live in a lazy chunk; an SVG that names a font has to wait for it.
            if (!getRenderFonts.loaded() && getRenderFonts.needsFonts(svgData)) {
                hydrateWithFonts(skin, svgData, rotationCenter, pending);
                return;
            }
            cancelPendingLoad(skin);
            skin._rwPendingSvg = null;
            skin._renderer?._rwPendingSkins?.delete(skin);
            skin._svgImageLoaded = false;
            skin._rwDirectRaster = false;

            const hasCustomFonts = Boolean(
                skin._renderer?.customFonts && Object.keys(skin._renderer.customFonts).length > 0
            );
            const wrapper = hasCustomFonts || !pending ? null : analyzePending(pending).wrapper;

            let x;
            let y;
            let width;
            let height;
            let imageSrc;
            let usedFastWrapper = false;

            if (wrapper && wrapper.mode === 'direct-data-uri') {
                ({x, y, width, height} = wrapper.vb);
                imageSrc = wrapper.dataUri;
                skin._rwDirectRaster = true;
                usedFastWrapper = true;
            } else if (wrapper && wrapper.mode === 'raw-svg-blob') {
                const normalized = normalizeRawSingleImageSvg(svgData, wrapper.vb);
                if (normalized !== null) {
                    ({x, y, width, height} = wrapper.vb);
                    const blobUrl = URL.createObjectURL(new Blob([normalized], {type: 'image/svg+xml'}));
                    skin._rwBlobUrl = blobUrl;
                    imageSrc = blobUrl;
                    usedFastWrapper = true;
                } else {
                    const svgTag = loadSvgString(svgData);
                    const svgText = serializeSvgToString(svgTag, skin._renderer.customFonts);
                    ({x, y, width, height} = svgTag.viewBox.baseVal);
                    const blobUrl = URL.createObjectURL(new Blob([svgText], {type: 'image/svg+xml'}));
                    skin._rwBlobUrl = blobUrl;
                    imageSrc = blobUrl;
                }
            } else {
                const svgTag = loadSvgString(svgData);
                const svgText = serializeSvgToString(svgTag, skin._renderer.customFonts);
                ({x, y, width, height} = svgTag.viewBox.baseVal);
                const blobUrl = URL.createObjectURL(new Blob([svgText], {type: 'image/svg+xml'}));
                skin._rwBlobUrl = blobUrl;
                imageSrc = blobUrl;
            }

            const invalidSize = !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0;
            if (invalidSize) {
                revokeBlob(skin);
                skin._size[0] = 0;
                skin._size[1] = 0;
                Object.getPrototypeOf(proto).setEmptyImageData.call(skin);
                skin._svgImageLoaded = true;
                skin._rwLoadPromise = Promise.resolve();
                return;
            }
            skin._size[0] = width;
            skin._size[1] = height;

            const gen = (skin._rwHydrateGen || 0) + 1;
            skin._rwHydrateGen = gen;

            const tracker = skin._renderer?._rwHydrating;
            let resolved = false;
            let resolveLoad;
            const loadPromise = new Promise(resolve => {
                resolveLoad = resolve;
            });
            const finishLoad = () => {
                if (resolved) return;
                resolved = true;
                tracker?.delete(loadPromise);
                if (skin._rwFinishLoad === finishLoad) skin._rwFinishLoad = null;
                resolveLoad();
                skin._renderer?._rwOnHydrateComplete?.();
            };
            skin._rwFinishLoad = finishLoad;
            skin._rwLoadPromise = loadPromise;
            tracker?.add(loadPromise);

            // Fallback to upstream origSetSVG while keeping loadPromise pending until the
            // fallback _svgImage finishes decoding (prevents premature _rwPrioritizeRunSkins
            // resolution and blank Frame-0 pen_stamp).
            const fallbackToOrigSetSVG = () => {
                skin._rwDirectRaster = false;
                try {
                    origSetSVG.call(skin, svgData, rotationCenter);
                } catch {
                    finishLoad();
                    return;
                }
                if (skin._svgImageLoaded || !skin._svgImage) {
                    finishLoad();
                    return;
                }
                const origOnload = skin._svgImage.onload;
                const origOnerror = skin._svgImage.onerror;
                skin._svgImage.onload = (...args) => {
                    try {
                        origOnload?.apply(skin._svgImage, args);
                    } finally {
                        finishLoad();
                    }
                };
                skin._svgImage.onerror = (...args) => {
                    try {
                        origOnerror?.apply(skin._svgImage, args);
                    } finally {
                        finishLoad();
                    }
                };
            };

            skin._svgImage.onload = () => {
                if (skin._rwHydrateGen !== gen) {
                    finishLoad();
                    return;
                }
                revokeBlob(skin);
                // SVGSkin.createMIP uses 2-arg drawImage(img, 0, 0); if the embedded raster's
                // natural dimensions differ from the SVG viewBox (scaled <image>), fall back to
                // SVG blob rendering so the browser scales it to the exact viewBox size.
                if (wrapper?.mode === 'direct-data-uri'
                    && (Math.abs(skin._svgImage.naturalWidth - width) > 0.5
                        || Math.abs(skin._svgImage.naturalHeight - height) > 0.5)) {
                    fallbackToOrigSetSVG();
                    return;
                }
                if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
                    skin._size[0] = 0;
                    skin._size[1] = 0;
                    Object.getPrototypeOf(proto).setEmptyImageData.call(skin);
                    skin._svgImageLoaded = true;
                    finishLoad();
                    return;
                }
                const maxDimension = Math.ceil(Math.max(width, height));
                const rendererMax = skin._renderer.maxTextureDimension;
                skin._maxTextureScale = 1;
                if (maxDimension > 0) {
                    let testScale = 2;
                    for (; maxDimension * testScale <= rendererMax; testScale *= 2) {
                        skin._maxTextureScale = testScale;
                    }
                }
                skin.resetMIPs();
                const rc = typeof rotationCenter === 'undefined' ?
                    skin.calculateRotationCenter() : rotationCenter;
                skin._rotationCenter[0] = rc[0] - x;
                skin._rotationCenter[1] = rc[1] - y;
                skin._svgImageLoaded = true;
                skin.emitWasAltered();
                finishLoad();
            };
            skin._svgImage.onerror = () => {
                if (skin._rwHydrateGen !== gen) {
                    finishLoad();
                    return;
                }
                revokeBlob(skin);
                // If direct/raw fast-path failed on an unusual SVG, fall back to full normalization.
                if (usedFastWrapper) {
                    fallbackToOrigSetSVG();
                    return;
                }
                finishLoad();
            };
            skin._svgImage.src = imageSrc;
        };

        proto._rwHydrate = function () {
            const pending = this._rwPendingSvg;
            if (!pending) return;
            try {
                hydrateNow(this, pending.svgData, pending.rotationCenter, pending);
            } catch {
                this._rwPendingSvg = null;
                this._renderer?._rwPendingSkins?.delete(this);
                revokeBlob(this);
                origSetSVG.call(this, pending.svgData, pending.rotationCenter);
            }
        };
        proto._rwCancelLoad = cancelPendingLoad;

        proto.setSVG = function (svgData, rotationCenter) {
            cancelPendingLoad(this);
            this._rwPendingSvg = null;
            this._rwNeighborsGen = -1;
            this._rwLiveNeighborsDone = false;
            this._renderer?._rwPendingSkins?.delete(this);
            this._svgImageLoaded = false;

            const vb = fastParseViewBox(svgData);
            if (vb && !(this._renderer?.customFonts && Object.keys(this._renderer.customFonts).length > 0)) {
                this._size[0] = vb.width;
                this._size[1] = vb.height;
                const rc = typeof rotationCenter === 'undefined' ?
                    [vb.width / 2, vb.height / 2] : rotationCenter;
                this._rotationCenter[0] = rc[0] - vb.x;
                this._rotationCenter[1] = rc[1] - vb.y;
                this._rwPendingSvg = {svgData, rotationCenter};
                this._renderer?._rwPendingSkins?.add(this);
                this._renderer?._rwScheduleBg?.();
                return;
            }
            try {
                hydrateNow(this, svgData, rotationCenter);
            } catch {
                revokeBlob(this);
                origSetSVG.call(this, svgData, rotationCenter);
            }
        };

        proto.getTexture = function (scale) {
            if (this._rwPendingSvg) this._rwHydrate();
            this._renderer?._rwHydrateNeighbors?.(this);
            return origGetTexture.call(this, scale);
        };

        proto.updateSilhouette = function (scale) {
            if (this._rwPendingSvg) this._rwHydrate();
            return origUpdateSilhouette.call(this, scale);
        };

        proto.dispose = function () {
            cancelPendingLoad(this);
            this._rwPendingSvg = null;
            this._rwCostumeMeta = null;
            this._rwNeighborsGen = -1;
            this._rwLiveNeighborsDone = false;
            this._renderer?._rwPendingSkins?.delete(this);
            return origDispose.call(this);
        };
    }

    const indexTargets = vm => {
        if (!vm?.runtime?.targets) return {currentSkins: [], penOrdered: [], priority: [], rest: []};
        const currentSkins = [];
        const penGroups = [];
        const priority = [];
        const rest = [];
        const seen = new Set();
        const addSkin = (skin, target, index, bucket, isPen) => {
            if (!skin) return;
            skin._rwCostumeMeta = {target, index, isPen};
            if (!skin._rwPendingSvg || seen.has(skin)) return;
            seen.add(skin);
            bucket.push(skin);
        };

        for (const target of vm.runtime.targets) {
            if (!target.isOriginal) continue;
            const costumes = target.sprite?.costumes || [];
            const blocks = target.blocks?._blocks || {};
            let usesPenStamp = false;
            let usesAnim = false;
            for (const id in blocks) {
                const op = blocks[id]?.opcode;
                if (op === 'pen_stamp') {
                    usesPenStamp = true;
                } else if (op === 'looks_nextcostume' || op === 'looks_switchcostumeto') {
                    usesAnim = true;
                }
            }
            // Always prioritize each target's currently selected costume first.
            const cur = target.currentCostume ?? 0;
            if (costumes[cur]) {
                addSkin(renderer._allSkins[costumes[cur].skinId], target, cur, currentSkins, usesPenStamp);
            }
            if (usesPenStamp) {
                const group = [];
                for (let i = 0; i < costumes.length; i++) {
                    if (i === cur) continue;
                    addSkin(renderer._allSkins[costumes[i].skinId], target, i, group, true);
                }
                if (group.length > 0) penGroups.push(group);
            } else {
                const bucket = (target.visible || usesAnim) ? priority : rest;
                for (let i = 0; i < costumes.length; i++) {
                    if (i === cur) continue;
                    addSkin(renderer._allSkins[costumes[i].skinId], target, i, bucket, false);
                }
            }
        }
        // Interleave pen targets round-robin so multi-sprite pen projects (e.g. GalakU with 3 pen sprites)
        // prime the opening costumes of every pen target fairly instead of starving later targets.
        const penOrdered = [];
        let maxLen = 0;
        for (let g = 0; g < penGroups.length; g++) {
            if (penGroups[g].length > maxLen) maxLen = penGroups[g].length;
        }
        for (let i = 0; i < maxLen; i++) {
            for (let g = 0; g < penGroups.length; g++) {
                if (i < penGroups[g].length) penOrdered.push(penGroups[g][i]);
            }
        }
        return {currentSkins, penOrdered, priority, rest};
    };

    renderer._rwHydrating = hydrating;
    renderer._rwPendingSkins = pendingSkins;
    renderer._rwIsVmRunning = isVmRunning;
    renderer._rwHydrateNeighbors = hydrateNeighbors;
    renderer._rwScheduleBg = () => scheduleBgDrain(false);
    renderer._rwOnHydrateComplete = () => {
        if (!bgSuppressed && !isBgPaused() && hydrating.size < IDLE_MAX_IN_FLIGHT &&
            (bgCursor < bgQueue.length || pendingSkins.size > 0)) {
            scheduleBgDrain(false);
        }
    };
    let runStopListener = null;
    renderer._rwDetachVm = () => {
        detached = true;
        if (attachedVm?.runtime?.off && runStopListener) {
            attachedVm.runtime.off('PROJECT_RUN_STOP', runStopListener);
        }
        runStopListener = null;
        attachedVm = null;
        cancelBg();
        const skins = renderer._allSkins;
        if (skins) {
            for (const skin of Object.values(skins)) {
                if (!skin) continue;
                skin._rwCancelLoad?.();
                skin._rwPendingSvg = null;
            }
        }
        hydrating.clear();
        pendingSkins.clear();
    };
    renderer._rwAttachVm = vm => {
        if (attachedVm === vm) return;
        renderer._rwDetachVm?.();
        detached = false;
        attachedVm = vm;
        runStopListener = () => {
            if (!isBgPaused() && (bgCursor < bgQueue.length || pendingSkins.size > 0)) {
                scheduleBgDrain(false);
            }
        };
        vm?.runtime?.on?.('PROJECT_RUN_STOP', runStopListener);
    };
    renderer._rwResetPrehydrate = () => {
        prioritizingRun = false;
        bgSuppressed = true;
        cancelBg();
        hydrating.clear();
        pendingSkins.clear();
    };
    renderer._rwStartBackgroundPrehydrate = (vm = attachedVm) => {
        bgSuppressed = false;
        cancelBg();
        const {currentSkins, penOrdered, priority, rest} = indexTargets(vm);
        bgQueue = [...currentSkins, ...penOrdered, ...priority, ...rest];
        bgCursor = 0;
        if (!isBgPaused() && (bgQueue.length > 0 || pendingSkins.size > 0)) {
            scheduleBgDrain(false);
        }
    };
    renderer._rwPrioritizeRunSkins = async (vm = attachedVm, maxWaitMs = 400) => {
        prioritizingRun = true;
        cancelBg();
        try {
            const deadline = performance.now() + Math.max(0, maxWaitMs);
            const {currentSkins, penOrdered, priority, rest} = indexTargets(vm);
            const startupQueue = [];
            const queued = new Set();
            const pushUnique = skin => {
                if (!skin || !skin._rwPendingSvg || queued.has(skin)) return;
                queued.add(skin);
                startupQueue.push(skin);
            };
            for (let i = 0; i < currentSkins.length; i++) pushUnique(currentSkins[i]);
            let fastRasterCount = 0;
            for (let i = 0; i < penOrdered.length; i++) {
                const skin = penOrdered[i];
                const isFast = isFastDirectRasterPending(skin);
                if (isFast) {
                    if (fastRasterCount < RUN_FAST_RASTER_MAX_SKINS) {
                        pushUnique(skin);
                        fastRasterCount++;
                    }
                } else if (startupQueue.length - fastRasterCount < RUN_MAX_SKINS) {
                    pushUnique(skin);
                }
            }
            const mostlyFastRaster = fastRasterCount > 0 && fastRasterCount * 2 >= startupQueue.length;
            const waveSize = mostlyFastRaster ? RUN_FAST_RASTER_WAVE_SIZE : RUN_WAVE_SIZE;

            // Park remaining skins in bgQueue for idle / PROJECT_RUN_STOP drain — never stall gameplay.
            const remainingPen = penOrdered.filter(skin => skin._rwPendingSvg && !queued.has(skin));
            bgQueue = [...remainingPen, ...priority, ...rest];
            bgCursor = 0;

            const waitWithBudget = async promises => {
                const remainingMs = deadline - performance.now();
                if (promises.length === 0 || remainingMs <= 0) return false;
                let timedOut = false;
                await Promise.race([
                    Promise.allSettled(promises),
                    new Promise(resolve => setTimeout(() => {
                        timedOut = true;
                        resolve();
                    }, remainingMs)),
                ]);
                return !timedOut;
            };

            // Give any already-in-flight idle decodes a brief window to settle so we don't stack
            // new waves on top of stale decoder work.
            if (hydrating.size > 0) {
                const preBudget = Math.min(120, Math.max(0, deadline - performance.now()));
                if (preBudget > 0) {
                    await Promise.race([
                        Promise.allSettled([...hydrating]),
                        new Promise(resolve => setTimeout(resolve, preBudget)),
                    ]);
                }
            }

            // Pump startupQueue in bounded waves (RUN_WAVE_SIZE) so mega-projects (500-1000+ SVGs)
            // never block the main thread or leak hundreds of in-flight <img> decodes into playback,
            // while small/medium pen sprites (Frame-0 9-cell pen_stamp, Somato Labyrinth) finish 100%.
            let cursor = 0;
            let waveNum = 0;
            while (cursor < startupQueue.length) {
                if (waveNum > 0 && performance.now() >= deadline - 25) break;
                const slots = waveNum === 0
                    ? waveSize
                    : Math.max(0, waveSize - hydrating.size);
                if (slots === 0) {
                    const ok = await waitWithBudget([...hydrating]);
                    if (!ok) break;
                    continue;
                }
                const wave = [];
                const end = Math.min(startupQueue.length, cursor + slots);
                for (; cursor < end; cursor++) {
                    const skin = startupQueue[cursor];
                    if (skin._rwPendingSvg) {
                        hydrateSkin(skin);
                        if (skin._rwLoadPromise) wave.push(skin._rwLoadPromise);
                    }
                }
                waveNum++;
                if (wave.length > 0) {
                    const ok = await waitWithBudget(wave);
                    if (!ok) break;
                }
            }
            if (cursor < startupQueue.length) {
                const unstarted = [];
                for (; cursor < startupQueue.length; cursor++) {
                    if (startupQueue[cursor]._rwPendingSvg) unstarted.push(startupQueue[cursor]);
                }
                if (unstarted.length > 0) {
                    bgQueue = [...unstarted, ...bgQueue];
                    bgCursor = 0;
                }
            }
        } finally {
            prioritizingRun = false;
        }
    };
    renderer._rwWaitHydratingSkins = async (timeoutMs = 2000) => {
        if (hydrating.size === 0) return;
        const pending = Promise.allSettled([...hydrating]);
        await Promise.race([
            pending,
            new Promise(resolve => setTimeout(resolve, timeoutMs)),
        ]);
    };
}
