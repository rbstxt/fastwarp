// MPL-2.0. Costume skin, SVG MIP and atlas logic ported from scratch-render BitmapSkin.js, SVGSkin.js and scratch-svg-renderer.
import {Silhouette} from './silhouette.js';
import {loadSvgString, serializeSvgToString, inlineSvgFonts} from './svg/load-svg.js';
import {findCover} from './cover.js';
import {fontsFor} from './fonts.js';
import {imageHeader} from './image-size.js';
import {createTexture, uploadTexture} from './gl.js';
import {fastViewBox} from './svg/fast-viewbox.js';
import {simpleNormalizedSvg} from './svg/simple-svg.js';

const INDEX_OFFSET = 8;
const PAD = 0;
// Images up to SHARED_SIZE use the fast fixed atlasCanvas; skinny/medium images up to
// pageSize with area <= SHARED_MAX_AREA (256K px) also pack into shared atlas pages so tall
// raycaster strips (e.g. 40x1076) don't fragment into dozens of standalone WebGL textures.
const SHARED_SIZE = 512;
const SHARED_MAX_AREA = 262144;
// Video memory for costume images. Movies can need gigabytes in total but little at a time, so
// what has not been drawn for longest is dropped and made again if it comes back.
const TEXTURE_BUDGET = (typeof navigator !== 'undefined' && navigator.deviceMemory >= 8 ? 512 : 256) * 0x100000;
const OUTLINE_ROOM = 8 << 20; // pixels, of four bytes each
// A drawing whose outline is at most this many pixels may have its next larger outline prepared too.
const EXTRA_OUTLINE = 262144;

const MISSING = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect x="1" y="1" width="38" height="38" fill="#ddd" stroke="#999"/><path d="M10 10 30 30M30 10 10 30" stroke="#999"/></svg>');

const hasExternalCssUrl = text => {
    if (/@\s*import\b/i.test(text)) return true;
    for (const match of text.matchAll(/url\(\s*([^)]*)\)/gi)) {
        const value = match[1].trim().replace(/^["']|["']$/g, '').replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
        if (!value.startsWith('#') && !value.startsWith('data:')) return true;
    }
    return false;
};

const imageSize = image => [
    image.naturalWidth || image.videoWidth || image.width,
    image.naturalHeight || image.videoHeight || image.height
];
// A picture still in memory: an Image, an ImageBitmap that was not closed, or a canvas.
const sourceReady = costume => {
    const source = costume.source;
    return !!source && (source.naturalWidth || source.videoWidth || source.width || 0) > 0;
};

class AtlasPage {
    constructor (gl, size) {
        this.gl = gl;
        this.size = size;
        this.texture = createTexture(gl, size, size, gl.LINEAR);
        this.free = [{x: 0, y: 0, w: size, h: size}];
        this.bytes = size * size * 4;
        this.lastUse = 0;
        this.variants = [];
    }
    find (w, h) {
        let best = -1, bestX = 0, bestY = 0, bestShort = Infinity, bestLong = Infinity;
        for (let i = 0; i < this.free.length; i++) {
            const r = this.free[i];
            if (w <= r.w && h <= r.h) {
                const leftoverX = r.w - w, leftoverY = r.h - h;
                const short = Math.min(leftoverX, leftoverY);
                const long = Math.max(leftoverX, leftoverY);
                if (short < bestShort || (short === bestShort && long < bestLong)) {
                    best = i; bestX = r.x; bestY = r.y; bestShort = short; bestLong = long;
                }
            }
        }
        if (best < 0) return null;
        return {x: bestX, y: bestY};
    }
    split (x, y, w, h) {
        const placed = {x, y, w, h};
        const next = [];
        for (const r of this.free) {
            const ix = Math.max(r.x, x), iy = Math.max(r.y, y);
            const ir = Math.min(r.x + r.w, x + w), ib = Math.min(r.y + r.h, y + h);
            if (ix >= ir || iy >= ib) {
                next.push(r);
                continue;
            }
            if (r.x < x) next.push({x: r.x, y: r.y, w: x - r.x, h: r.h});
            if (r.x + r.w > x + w) next.push({x: x + w, y: r.y, w: r.x + r.w - (x + w), h: r.h});
            if (r.y < y) next.push({x: r.x, y: r.y, w: r.w, h: y - r.y});
            if (r.y + r.h > y + h) next.push({x: r.x, y: y + h, w: r.w, h: r.y + r.h - (y + h)});
        }
        const pruned = [];
        for (let i = 0; i < next.length; i++) {
            const a = next[i];
            let contained = false;
            for (let j = 0; j < next.length; j++) {
                if (i === j) continue;
                const b = next[j];
                if (a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h) {
                    contained = true;
                    break;
                }
            }
            if (!contained && a.w > 0 && a.h > 0) pruned.push(a);
        }
        this.free = pruned;
        return placed;
    }
}

class TextureAtlas {
    constructor (gl, pageSize = 1024) {
        this.gl = gl;
        this.pageSize = pageSize;
        this.pages = [];
        this.copyCanvas = null;
    }
    insert (source, w, h, onSpare = null) {
        w = Math.max(1, Math.floor(w));
        h = Math.max(1, Math.floor(h));
        const cellW = w + PAD * 2, cellH = h + PAD * 2;
        if (cellW > this.pageSize || cellH > this.pageSize || cellW * cellH > SHARED_MAX_AREA) return null;
        let page = null, spot = null;
        for (const candidate of this.pages) {
            spot = candidate.find(cellW, cellH);
            if (spot) { page = candidate; break; }
        }
        if (!page) {
            // Progressive atlas page sizing: start at 512 (1 MB) so lightweight projects skip 16 MB
            // zero-fill GPU stalls on frame 0, then grow 1024 -> 2048 for texture-heavy projects.
            const want = this.pages.length === 0 ? 512 : this.pages.length === 1 ? 1024 : this.pageSize;
            const need = Math.max(want, cellW, cellH);
            const size = Math.min(this.pageSize, need <= 512 ? 512 : need <= 1024 ? 1024 : this.pageSize);
            if (onSpare) onSpare();
            page = new AtlasPage(this.gl, size);
            this.pages.push(page);
            spot = page.find(cellW, cellH);
        }
        page.split(spot.x, spot.y, cellW, cellH);
        const gl = this.gl;
        if (onSpare) onSpare();
        gl.bindTexture(gl.TEXTURE_2D, page.texture);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        let upload = source;
        if (!(source.width >= w && source.height >= h)) {
            if (!this.copyCanvas) this.copyCanvas = document.createElement('canvas');
            const canvas = this.copyCanvas;
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
            const context = canvas.getContext('2d');
            context.clearRect(0, 0, w, h);
            context.drawImage(source, 0, 0, w, h);
            upload = canvas;
        }
        gl.texSubImage2D(gl.TEXTURE_2D, 0, spot.x, spot.y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, upload);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        return {page, x: spot.x + PAD, y: spot.y + PAD};
    }
}

const decodeImage = async bytes => {
    const blob = new Blob([bytes]);
    if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
    const url = URL.createObjectURL(blob);
    try {
        return await new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error('Costume image decode failed'));
            image.src = url;
        });
    } finally {
        // The image keeps its own reference to the blob data while in use.
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }
};

const resizeNearest = (image, newWidth, newHeight) => {
    const widthCanvas = document.createElement('canvas');
    widthCanvas.width = newWidth;
    widthCanvas.height = image.height;
    let context = widthCanvas.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, widthCanvas.width, widthCanvas.height);
    const heightCanvas = document.createElement('canvas');
    heightCanvas.width = newWidth;
    heightCanvas.height = newHeight;
    context = heightCanvas.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(widthCanvas, 0, 0, heightCanvas.width, heightCanvas.height);
    return heightCanvas;
};

export class CostumeStore {
    constructor (gl, maxTextureDimension = 2048, projectFonts = null) {
        this.gl = gl;
        this.maxTextureDimension = maxTextureDimension;
        this.projectFonts = projectFonts;
        this.costumes = [];
        this.atlas = new TextureAtlas(gl, Math.min(2048, maxTextureDimension));
        // Everything that owns a texture: shared pages and single large images.
        this.holders = new Set();
        this.bytes = 0;
        this.time = 0;
        this.prepared = 0;
        // Costumes whose outlines may be asked for, the ones worn at the start first, and how many pixels
        // may still be kept for them. `outlineHints` maps a costume to the outline scale its sprite needs
        // at the start; `outlineReaders` holds the costumes of sprites that ask picture questions;
        // `outlined` holds the jobs, in the order they are prepared.
        this.outlined = null;
        this.outlineCursor = 0;
        this.outlineHints = null;
        this.outlineReaders = null;
        this.outlineExtrasUsed = 0;
        this.outlineExtraRoom = 0;
        this.outlineRoom = OUTLINE_ROOM;
        // Opening a drawing costs the browser some 2 ms, so a player that can wait for a picture opens
        // them when they are needed, and the rest while nothing else is going on.
        this.lazy = false;
        // When the project reads pictures, every costume is opened before its start; parsing the
        // drawings while they are added overlaps that work with the rest of the compile.
        this.eagerSvg = false;
        this.closed = new Set();
        this.unready = new Set();
        // Counts the changes to what a costume's outline is read from.
        this.outlines = 0;
        this.canvas = document.createElement('canvas');
        this.atlasCanvas = null;
        this.atlasCtx = null;
        this.normalizedSvgs = new Map();
        this.outlineWorker = null;
        this.outlineWorkerBad = false;
        this.outlineCallbacks = new Map();
        this.outlineMessage = 0;
        this.outlineJobs = new Set();
        this.outlineTail = null;
        this.outlineGeneration = 0;
        this.onSpare = null;
        this.onDeleteTexture = null;
        this.disposed = false;
        this.lost = false;
    }

    // Queries the renderer made for variants (the solid check) are ours to delete when the variant goes.
    dropQueries () {
        for (const holder of this.holders) {
            for (const variant of holder.variants) {
                if (variant._solidQuery) {
                    this.gl.deleteQuery(variant._solidQuery);
                    variant._solidQuery = null;
                }
            }
        }
    }

    // The context is lost: every texture went with it, and the variants that pointed at them are
    // dropped. The pictures in memory stay; variants are made again from them when next drawn.
    forgetGL () {
        this.lost = true;
        this.holders.clear();
        this.atlas.pages.length = 0;
        this.bytes = 0;
        for (const costume of this.costumes) {
            if (!costume) continue;
            costume.variants.clear();
            if (costume.varArr) costume.varArr.fill(null);
            costume.bitmapVariant = null;
            costume._lastVariant = null;
        }
    }

    // After a restore the pictures are still in memory, except the ones that were let go: those are
    // opened again from their bytes.
    restore () {
        this.forgetGL();
        this.lost = false;
        for (const costume of this.costumes) {
            if (!costume || !costume.imageLoaded) continue;
            if (!costume.width || !costume.height || sourceReady(costume)) continue;
            costume.opening = null;
            costume.imageLoaded = false;
            this.unready.add(costume);
            this.open(costume);
        }
    }

    _outlineChanged () {
        this.outlines++;
        if (this.onOutline) this.onOutline();
    }

    // Pictures drawn since the last call may still be waiting in a batch, so they are kept.
    nextPass () { this.time++; }

    // `region` is the part of the whole picture that `source` holds: left, top, and the whole size.
    _store (costume, level, source, width, height, region = [0, 0, width, height]) {
        const entry = this.atlas.insert(source, width, height, this.onSpare);
        let holder = entry && entry.page;
        if (!holder) {
            const gl = this.gl;
            if (this.onSpare) this.onSpare();
            const texture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            uploadTexture(gl, texture, source);
            holder = {texture, bytes: width * height * 4, lastUse: 0, variants: []};
        }
        if (!this.holders.has(holder)) {
            this.holders.add(holder);
            this.bytes += holder.bytes;
        }
        const size = entry ? entry.page.size : 0, [left, top, wholeWidth, wholeHeight] = region;
        const x = entry ? entry.x : 0, y = entry ? entry.y : 0, w = entry ? size : width, h = entry ? size : height;
        const variant = {
            texture: holder.texture, holder, costume, level, width, height,
            inAtlas: !!entry,
            partial: width !== wholeWidth || height !== wholeHeight,
            // Size of the whole texture, for sampling single texels.
            textureWidth: w, textureHeight: h,
            // Where the whole costume would lie in the texture, and the part that is really there.
            u: (x - left) / w, v: (y - top) / h, uw: wholeWidth / w, vh: wholeHeight / h,
            u0: (x + 0.5) / w, v0: (y + 0.5) / h, u1: (x + width - 0.5) / w, v1: (y + height - 0.5) / h
        };
        holder.variants.push(variant);
        holder.lastUse = this.time;
        costume.variants.set(level, variant);
        if (costume.varArr && level >= 0 && level < 16) costume.varArr[level] = variant;
        if (this.bytes > TEXTURE_BUDGET) this._evict();
        return variant;
    }

    _evict () {
        const old = [...this.holders].filter(holder => holder.lastUse < this.time).sort((a, b) => a.lastUse - b.lastUse);
        for (const holder of old) {
            if (this.bytes <= TEXTURE_BUDGET * 0.8) break;
            if (this.onDeleteTexture) this.onDeleteTexture(holder.texture);
            this.gl.deleteTexture(holder.texture);
            for (const variant of holder.variants) {
                if (variant._solidQuery) {
                    this.gl.deleteQuery(variant._solidQuery);
                    variant._solidQuery = null;
                }
                variant.costume.variants.delete(variant.level);
                if (variant.costume.varArr && variant.level >= 0 && variant.level < 16) variant.costume.varArr[variant.level] = null;
                variant.costume.bitmapVariant = null;
                variant.costume._lastVariant = null;
            }
            const page = this.atlas.pages.indexOf(holder);
            if (page !== -1) this.atlas.pages.splice(page, 1);
            this.holders.delete(holder);
            this.bytes -= holder.bytes;
        }
    }

    async addCostume (globalId, {bytes, dataFormat, cx, cy, res = 1, worn = false}) {
        const format = String(dataFormat || '').toLowerCase();
        const own = this.costumes;
        let costume;
        try {
            if (!bytes) throw new Error('asset missing');
            costume = await (format === 'svg' ? this._addSvg(bytes, cx, cy) : this._addBitmap(bytes, cx, cy, res));
        } catch (error) {
            // One broken image must not keep the rest of the project from running.
            console.warn(`costume ${globalId}: ${error.message}`);
            costume = await this._addSvg(MISSING, 20, 20);
        }
        if (own !== this.costumes) return costume;
        costume.id = globalId;
        costume.worn = worn;
        this.costumes[globalId] = costume;
        if (costume.imageLoaded) return this._metrics(costume);
        this.unready.add(costume);
        if (this.lazy) this.closed.add(costume);
        else this.open(costume);
        return this._metrics(costume);
    }

    _metrics (costume) {
        return {
            width: costume.width,
            height: costume.height,
            centerX: costume.centerX,
            centerY: costume.centerY
        };
    }

    /** Makes the picture of a costume ready to draw. The promise never fails. */
    open (costume) {
        this.closed.delete(costume);
        return costume.opening ||= costume.open().catch(error => console.warn(`costume ${costume.id}: ${error.message}`)).then(() => {
            costume.imageLoaded = true;
            this._outlineChanged();
            this.unready.delete(costume);
        });
    }

    /** Opens the next costumes nobody has asked for yet. Null when all are open. */
    openSome (count) {
        const work = [];
        for (const costume of this.closed) {
            if (work.length === count) break;
            work.push(this.open(costume));
        }
        return work.length ? Promise.all(work) : null;
    }

    /** Opens every costume there is. */
    openAll () { return Promise.all([...this.unready].map(costume => this.open(costume))); }

    async _addBitmap (bytes, cx, cy, res) {
        const known = imageHeader(bytes), image = known ? null : await decodeImage(bytes);
        const enlarged = res === 1 ? 2 : 1, effectiveRes = enlarged === 2 ? 2 : res || 2;
        const [pixelWidth, pixelHeight] = (known || imageSize(image)).map(size => size * enlarged);
        const costume = {
            type: 'bitmap',
            width: pixelWidth / effectiveRes,
            height: pixelHeight / effectiveRes,
            centerX: Math.fround(typeof cx === 'number' ? cx / (res || 2) : pixelWidth / effectiveRes / 2),
            centerY: Math.fround(typeof cy === 'number' ? cy / (res || 2) : pixelHeight / effectiveRes / 2),
            pixelWidth,
            pixelHeight,
            source: null,
            imageLoaded: false,
            variants: new Map(),
            silhouette: new Silhouette(),
            maxTextureScale: 1,
            open: async () => {
                const decoded = image || await decodeImage(bytes);
                costume.source = enlarged === 2 ? resizeNearest(decoded, pixelWidth, pixelHeight) : decoded;
                costume.silhouette.update(costume.source);
            }
        };
        if (!this.lazy || !known) await this.open(costume);
        return costume;
    }

    async _addSvg (bytes, cx, cy) {
        const text = new TextDecoder().decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
        // Most costumes have a complete viewBox on their root <svg>, which already fixes their
        // size, offset and centre. Those are parsed, normalized, serialized and encoded when the
        // costume is first opened (drawn, or opened by the idle loader) instead of for every
        // costume of the project during the compile.
        const fast = this.eagerSvg ? null : fastViewBox(text);
        if (fast) return this._svgCostume(text, cx, cy, fast, true);
        const normalized = await this._normalizeSvg(text);
        return this._svgCostume(normalized.text, cx, cy, normalized.viewBox, false);
    }

    _normalizeSvg (svgText) {
        let normalized = this.normalizedSvgs.get(svgText);
        if (!normalized) {
            normalized = (async () => {
                let simple = simpleNormalizedSvg(svgText), text, viewBox;
                if (simple) {
                    ({text, viewBox} = simple);
                } else {
                    const svgTag = loadSvgString(svgText, false);
                    text = serializeSvgToString(svgTag);
                    const {x, y, width, height} = svgTag.viewBox.baseVal;
                    viewBox = {x, y, width, height};
                }
                text = text.includes('font-family="') ? inlineSvgFonts(text, await fontsFor(text, this.projectFonts)) : text;
                return {text, viewBox};
            })();
            this.normalizedSvgs.set(svgText, normalized);
            // Shared by the costumes that open together. The texts are large, so none is kept for later.
            const forget = () => this.normalizedSvgs.delete(svgText);
            normalized.then(forget, forget);
        }
        return normalized;
    }

    _svgCostume (svgText, cx, cy, {x, y, width, height}, deferred) {
        const maxDimension = Math.ceil(Math.max(width, height));
        let maxTextureScale = 1, maxLevel = INDEX_OFFSET;
        for (let testScale = 2; maxDimension * testScale <= this.maxTextureDimension; testScale *= 2) {
            maxTextureScale = testScale;
            maxLevel++;
        }
        // scratch-render never gets as far as the center of a picture without an area, and the fence uses it.
        const empty = width === 0 || height === 0;
        const costume = {
            type: 'svg',
            width,
            height,
            centerX: empty ? 0 : Math.fround((typeof cx === 'number' ? cx : width / 2) - x),
            centerY: empty ? 0 : Math.fround((typeof cy === 'number' ? cy : height / 2) - y),
            pixelWidth: width,
            pixelHeight: height,
            source: new Image(),
            photo: deferred ? false : svgText.includes('<image'),
            imageLoaded: false,
            variants: new Map(),
            varArr: new Array(16).fill(null),
            silhouette: null,
            silhouetteScale: 0,
            largestMIPScale: 0,
            // Outlines prepared ahead of the question that will need them, by scale.
            prepared: null,
            maxTextureScale,
            maxLevel,
            sourceSize: svgText.length,
            // Not waited for: the size is already known.
            open: async () => {
                let text = svgText;
                if (deferred) {
                    try {
                        text = (await this._normalizeSvg(svgText)).text;
                    } catch (error) {
                        // Broken after its first tag: show the same picture as for a missing file.
                        console.warn(`costume ${costume.id}: ${error.message}`);
                        text = (await this._normalizeSvg(new TextDecoder().decode(MISSING))).text;
                    }
                    costume.photo = text.includes('<image');
                }
                await new Promise((resolve, reject) => {
                    let url = null, decoding = null;
                    costume.source.onload = () => {
                        const loaded = () => {
                            if (url) URL.revokeObjectURL(url);
                            resolve();
                        };
                        if (decoding) decoding.then(loaded, loaded);
                        else loaded();
                    };
                    costume.source.onerror = () => {
                        if (url) URL.revokeObjectURL(url);
                        reject(new Error('the drawing cannot be shown'));
                    };
                    // A blob URL carries this document's origin, unlike the opaque data URL
                    // scratch-render uses. SVG image resource and font lookup is sensitive to
                    // that context in Chromium. Keep drawings that can depend on either one on
                    // the original URL form.
                    const blobSafe = !/<\s*text[\s>]/.test(text) && !hasExternalCssUrl(text);
                    if (blobSafe && typeof Blob === 'function' && typeof URL !== 'undefined' && URL.createObjectURL) {
                        url = URL.createObjectURL(new Blob([text], {type: 'image/svg+xml'}));
                        costume.source.src = url;
                    } else {
                        costume.source.src = `data:image/svg+xml;utf8,${encodeURIComponent(text)}`;
                    }
                    // `load` means the bytes have arrived, not that the picture has been
                    // decoded. Ask for decoding while that load is still in flight; waiting for
                    // the load event first can make the request a no-op for a vector drawing.
                    if (costume.source.decode) decoding = costume.source.decode().catch(() => {});
                });
            }
        };
        return costume;
    }

    // Draws the whole costume, or only the texels of `region`. The canvas is shared: use the picture
    // before the next call.
    _rasterizeSvgMIP (costume, mipScale, region = null, forAtlas = false) {
        const w = Math.floor(region ? region[4] : costume.width * mipScale);
        const h = Math.floor(region ? region[5] : costume.height * mipScale);
        if (w <= 0 || h <= 0 || costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) return null;
        let canvas, context;
        if (forAtlas && w <= SHARED_SIZE && h <= SHARED_SIZE) {
            if (!this.atlasCanvas) {
                this.atlasCanvas = document.createElement('canvas');
                this.atlasCanvas.width = SHARED_SIZE;
                this.atlasCanvas.height = SHARED_SIZE;
                this.atlasCtx = this.atlasCanvas.getContext('2d');
            }
            canvas = this.atlasCanvas;
            context = this.atlasCtx;
            context.setTransform(1, 0, 0, 1, 0, 0);
            context.clearRect(0, 0, w, h);
        } else {
            canvas = this.canvas;
            canvas.width = w;
            canvas.height = h;
            context = canvas.getContext('2d');
        }
        context.setTransform(mipScale, 0, 0, mipScale, region ? -region[0] : 0, region ? -region[1] : 0);
        context.drawImage(costume.source, 0, 0);
        return canvas;
    }

    // Movies put one small drawing on a costume larger than the stage. Only the part with the
    // drawing needs a texture.
    _visibleRegion (costume, mipScale) {
        const width = Math.floor(costume.width * mipScale), height = Math.floor(costume.height * mipScale);
        if (width * height < 200000 || costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) return null;
        // Finding the part that shows draws the drawing a second time. While there is room, a texture
        // of at most a megapixel is cheaper to keep whole than to measure first.
        if (!costume.cover && width * height <= 1048576 && this.bytes < TEXTURE_BUDGET / 2) return null;
        const {box} = costume.cover ||= findCover(costume);
        if (!box.length) return [0, 0, width, height, 1, 1];
        const left = Math.floor(box[0] * width), top = Math.floor(box[1] * height);
        return [left, top, width, height, Math.ceil(box[2] * width) - left, Math.ceil(box[3] * height) - top];
    }

    _outlineWorkerAvailable () {
        return typeof Worker === 'function' && typeof OffscreenCanvas === 'function' &&
            typeof createImageBitmap === 'function' && !this.outlineWorkerBad;
    }

    _getOutlineWorker () {
        if (!this._outlineWorkerAvailable()) return null;
        if (this.outlineWorker) return this.outlineWorker;
        try {
            const worker = new Worker(new URL('./outline-worker.js', import.meta.url));
            worker.addEventListener('message', event => {
                const {id, ok, pixels, error} = event.data;
                const callback = this.outlineCallbacks.get(id);
                if (!callback) return;
                this.outlineCallbacks.delete(id);
                if (ok) callback.resolve(new Uint8ClampedArray(pixels));
                else callback.reject(new Error(error));
            });
            worker.addEventListener('error', () => {
                this.outlineWorkerBad = true;
                for (const callback of this.outlineCallbacks.values()) callback.reject(new Error('the outline worker stopped'));
                this.outlineCallbacks.clear();
            });
            this.outlineWorker = worker;
            return worker;
        } catch (error) {
            this.outlineWorkerBad = true;
            return null;
        }
    }

    _copyOutlineInWorker (bitmap, width, height, nearest) {
        const worker = this._getOutlineWorker();
        if (!worker) return Promise.reject(new Error('no outline worker'));
        return new Promise((resolve, reject) => {
            const id = ++this.outlineMessage;
            this.outlineCallbacks.set(id, {resolve, reject});
            try {
                worker.postMessage({id, bitmap, width, height, nearest}, [bitmap]);
            } catch (error) {
                this.outlineCallbacks.delete(id);
                reject(error);
            }
        });
    }

    // Rasterizes on the main thread exactly as the synchronous path does, then lets a worker do
    // the copy whose pixels are read back. The expensive GPU wait leaves the main thread. Each
    // picture still waits for the picture before it, as it did when the whole loop was synchronous:
    // embedded raster images decode while that work is in flight, and the order of canvas draws
    // cannot change their pixels.
    // Reads an outline ahead of the question that will need it: drawn and copied by the worker, kept by
    // its scale on the costume. A job whose outline was already made or that no longer fits the room
    // gives its pixels back.
    _prepareOutlineInWorker (costume, scale, pixels = 0) {
        const generation = this.outlineGeneration, nearest = !costume.photo, previous = this.outlineTail;
        const done = (async () => {
            try {
                if (previous) await previous;
                if (generation !== this.outlineGeneration) return this._refund(pixels);
                if (costume.silhouetteScale >= scale || (costume.prepared && costume.prepared.has(scale))) return this._refund(pixels);
                const width = Math.floor(costume.width * scale), height = Math.floor(costume.height * scale);
                const canvas = this._rasterizeSvgMIP(costume, scale);
                if (!canvas) return this._refund(pixels);
                const bitmap = await createImageBitmap(canvas);
                if (generation !== this.outlineGeneration) {
                    bitmap.close();
                    return this._refund(pixels);
                }
                const copied = await this._copyOutlineInWorker(bitmap, width, height, nearest);
                if (generation !== this.outlineGeneration || costume.silhouetteScale >= scale) return this._refund(pixels);
                const silhouette = new Silhouette();
                silhouette.updatePixels(width, height, copied);
                this._keepPrepared(costume, scale, silhouette, pixels);
            } catch (error) {
                // No worker, as in a page opened from a file: read it here, still before a sprite asks.
                if (generation === this.outlineGeneration && !(costume.silhouetteScale >= scale) &&
                    !(costume.prepared && costume.prepared.has(scale))) {
                    try { this._keepPrepared(costume, scale, this._outline(costume, scale), pixels); } catch (_) { this._refund(pixels); }
                } else this._refund(pixels);
            }
        })();
        this.outlineJobs.add(done);
        this.outlineTail = done;
        done.then(() => this.outlineJobs.delete(done));
    }

    _keepPrepared (costume, scale, silhouette, pixels) {
        if (!silhouette || costume.silhouetteScale >= scale || (costume.prepared && costume.prepared.has(scale))) return this._refund(pixels);
        if (!costume.prepared) costume.prepared = new Map();
        costume.prepared.set(scale, {silhouette, pixels});
    }

    _refund (pixels) {
        if (pixels) this.outlineRoom += pixels;
    }

    // Asks the worker for an outline a sprite needs now, so that a later question finds it ready. The
    // job itself gives the pixels back when the outline was made on the main thread in the meantime.
    _requestOutline (costume, scale) {
        if (!this.outlineHints || !this._outlineWorkerAvailable() || !costume.imageLoaded || this.outlineJobs.size > 4) return;
        if (costume.silhouetteScale >= scale || (costume.prepared && costume.prepared.has(scale))) return;
        if (costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) return;
        const width = Math.floor(costume.width * scale), height = Math.floor(costume.height * scale), pixels = width * height;
        if (width <= 0 || height <= 0 || pixels > this.outlineRoom) return;
        this.outlineRoom -= pixels;
        this._prepareOutlineInWorker(costume, scale, pixels);
    }

    finishOutlines () {
        return Promise.all([...this.outlineJobs]);
    }

    _stopOutlineWorker () {
        this.outlineGeneration++;
        for (const callback of this.outlineCallbacks.values()) callback.reject(new Error('the costume store was reset'));
        this.outlineCallbacks.clear();
        if (this.outlineWorker) this.outlineWorker.terminate();
        this.outlineWorker = null;
        this.outlineWorkerBad = false;
        this.outlineTail = null;
    }

    // Records the outline scale each target's current costume needs at the start, from its size. A sprite
    // larger than 100 % asks for a larger scale than the prepared one, so that scale is prepared instead.
    planOutlines (runtime) {
        if (!runtime || !runtime.targets) return;
        const hints = new Map(), readers = new Set();
        for (const target of runtime.targets) {
            if (target.isStage || !target.isOriginal) continue;
            const base = target.costumeBase;
            if (base === undefined) continue;
            if (target.info && target.info.readsPictures) {
                const count = target.info.costumes ? target.info.costumes.length : 0;
                for (let i = 0; i < count; i++) {
                    const c = this.costumes[(base + i) | 0];
                    if (c) readers.add(c);
                }
            }
            const costume = this.costumes[(base + target.costumeIndex) | 0];
            if (!costume || costume.type !== 'svg') continue;
            const size = target.size;
            if (!(size > 0) || !isFinite(size)) continue;
            const scale = Math.max(1, Math.pow(2, this._levelFor(costume, size, size) - INDEX_OFFSET));
            if (!isFinite(scale) || scale < 1) continue;
            const known = hints.get(costume);
            if (!(known >= scale)) hints.set(costume, scale);
        }
        this.outlineHints = hints;
        this.outlineReaders = readers;
    }

    // Reading an outline waits for everything the GPU was given before, which is least before the start.
    // Makes one more of the outlines that the project will ask for, or for a small drawing its next larger
    // scale too. False when none is left.
    prepareOutline () {
        if (!this.outlined) {
            const hints = this.outlineHints, readers = this.outlineReaders;
            const readerPrimary = [], otherPrimary = [], readerExtra = [], otherExtra = [];
            let readerPixels = 0;
            for (const costume of this.costumes) {
                if (!costume || costume.type === 'bitmap' || !costume.imageLoaded || costume.maxTextureScale < 1 ||
                    costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) continue;
                const reader = !!(readers && readers.has(costume)), hinted = hints && hints.get(costume);
                // A sprite larger than 100 % may shrink before its first question, so both its scale
                // and the full-size one are first outlines.
                const bases = hinted > 1 ? [1, hinted] : [1], scales = new Set(bases);
                for (const base of bases) {
                    const next = base * 2;
                    if (next > costume.maxTextureScale || scales.has(next)) continue;
                    const nw = Math.floor(costume.width * next), nh = Math.floor(costume.height * next);
                    if (nw > 0 && nh > 0 && nw * nh <= EXTRA_OUTLINE) scales.add(next);
                }
                for (const scale of scales) {
                    const w = Math.floor(costume.width * scale), h = Math.floor(costume.height * scale), pixels = w * h;
                    if (w <= 0 || h <= 0) continue;
                    const primary = bases.includes(scale);
                    const job = {costume, scale, pixels, worn: !!costume.worn, photo: !!costume.photo, primary, reader, extraReader: reader && !primary};
                    if (primary && reader && !costume.photo) readerPixels += pixels;
                    if (primary) (reader ? readerPrimary : otherPrimary).push(job);
                    else (reader ? readerExtra : otherExtra).push(job);
                }
            }
            // Sprites that ask picture questions first, with the next scales of their small drawings,
            // then the rest; worn small costumes lead, and photographs keep their order and come last:
            // drawing a photograph while another decodes can change its pixels.
            const byPixels = (a, b) => a.pixels - b.pixels || a.costume.id - b.costume.id || a.scale - b.scale;
            const primaryOrder = (a, b) => ((a.worn && a.pixels <= 131072 ? 0 : 1) - (b.worn && b.pixels <= 131072 ? 0 : 1)) || byPixels(a, b);
            const extraOrder = (a, b) => ((b.worn ? 1 : 0) - (a.worn ? 1 : 0)) || byPixels(a, b);
            readerPrimary.sort(primaryOrder); otherPrimary.sort(primaryOrder);
            readerExtra.sort(extraOrder); otherExtra.sort(byPixels);
            const photos = readerPrimary.concat(otherPrimary, readerExtra, otherExtra).filter(job => job.photo);
            photos.sort((a, b) => (b.worn - a.worn) || (a.costume.id - b.costume.id) || (a.scale - b.scale));
            this.outlined = readerPrimary.filter(job => !job.photo)
                .concat(readerExtra.filter(job => !job.photo), otherPrimary.filter(job => !job.photo), otherExtra.filter(job => !job.photo), photos);
            this.outlineCursor = 0;
            this.outlineExtrasUsed = 0;
            // Next scales of the sprites that ask may take at most half of what the first outlines leave.
            this.outlineExtraRoom = Math.floor(Math.max(0, OUTLINE_ROOM - readerPixels) / 2);
        }
        while (this.outlineCursor < this.outlined.length) {
            const job = this.outlined[this.outlineCursor++];
            const {costume, scale, pixels} = job;
            if (costume.silhouetteScale >= scale || (costume.prepared && costume.prepared.has(scale))) continue;
            if (!costume.imageLoaded || costume.maxTextureScale < 1 || costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) continue;
            if (job.extraReader && this.outlineExtrasUsed + pixels > this.outlineExtraRoom) continue;
            if (pixels > this.outlineRoom) continue;
            this.outlineRoom -= pixels;
            if (job.extraReader) this.outlineExtrasUsed += pixels;
            if (this._outlineWorkerAvailable()) this._prepareOutlineInWorker(costume, scale, pixels);
            else this._keepPrepared(costume, scale, this._outline(costume, scale), pixels);
            return true;
        }
        return false;
    }

    // Does one more piece of slow work ahead of its first use. False when none is left.
    prepareNext () {
        if (this.lost) return false;
        while (this.prepared < this.costumes.length) {
            const costume = this.costumes[this.prepared];
            // A photo inside a drawing is decoded again for every size.
            const level = costume && costume.photo && costume.imageLoaded && this.bytes < TEXTURE_BUDGET / 4 ? this._nextShared(costume) : 0;
            if (level) {
                this.variantFor(costume, 100 * level, 100 * level);
                return true;
            }
            this.prepared++;
            if (!costume || costume.type === 'bitmap' || costume.cover || !costume.imageLoaded) continue;
            if (costume.width * costume.height < 50000 || costume.source.naturalWidth <= 0 || costume.source.naturalHeight <= 0) continue;
            costume.cover = findCover(costume);
            return true;
        }
        return false;
    }

    // The largest size that fits a shared page and is not made yet, down to 1/32, or 0.
    _nextShared (costume) {
        const most = Math.max(costume.width, costume.height);
        for (let scale = costume.maxTextureScale; scale >= 1 / 32; scale /= 2) {
            const level = Math.log2(scale) + INDEX_OFFSET;
            if (most * scale <= SHARED_SIZE && !costume.variants.has(level) && !(costume.emptyMips && costume.emptyMips.has(level))) return scale;
        }
        return 0;
    }

    _levelFor (costume, scaleX, scaleY) {
        const ax = scaleX < 0 ? -scaleX : scaleX, ay = scaleY < 0 ? -scaleY : scaleY;
        const maxS = ax > ay ? ax : ay;
        const maxLevel = costume.maxLevel;
        if (maxS <= 100) {
            if (maxS > 50) return maxLevel < 8 ? maxLevel : 8;
            if (maxS > 25) return maxLevel < 7 ? maxLevel : 7;
            if (maxS > 12.5) return maxLevel < 6 ? maxLevel : 6;
            if (maxS > 6.25) return maxLevel < 5 ? maxLevel : 5;
        } else if (maxS <= 400) {
            const lvl = maxS <= 200 ? 9 : 10;
            return lvl < maxLevel ? lvl : maxLevel;
        }
        const requestedScale = Math.min(maxS * 0.01, costume.maxTextureScale);
        return Math.max(Math.ceil(Math.log2(requestedScale)) + INDEX_OFFSET, 0);
    }

    variantFor (costume, scaleX = 100, scaleY = 100) {
        if (!costume || this.lost) return null;
        if (costume.type === 'bitmap') {
            const cached = costume.bitmapVariant;
            if (cached) {
                cached.holder.lastUse = this.time;
                return cached;
            }
            if (!costume.source) return null;
            const variant = this._store(costume, 0, costume.source, costume.pixelWidth, costume.pixelHeight);
            costume.bitmapVariant = variant;
            return variant;
        }

        const level = this._levelFor(costume, scaleX, scaleY);
        const existing = (costume.varArr && level < 16) ? costume.varArr[level] : costume.variants.get(level);
        if (existing) {
            existing.holder.lastUse = this.time;
            return existing;
        }

        const mipScale = Math.pow(2, level - INDEX_OFFSET);
        if (!costume.imageLoaded || (costume.emptyMips && costume.emptyMips.has(level))) return null;
        const region = this._visibleRegion(costume, mipScale);
        const width = Math.floor(region ? region[4] : costume.width * mipScale);
        const height = Math.floor(region ? region[5] : costume.height * mipScale);
        const canvas = this._rasterizeSvgMIP(costume, mipScale, region, true);
        if (!canvas) {
            // Less than a pixel at this scale. Remember it: queries ask again for every pixel.
            (costume.emptyMips ||= new Set()).add(level);
            return null;
        }
        if (mipScale > costume.largestMIPScale) {
            costume.largestMIPScale = mipScale;
            this._outlineChanged();
        }
        return this._store(costume, level, canvas, width, height, region || undefined);
    }

    // As in SVGSkin, the outline comes from the largest picture asked for so far. A question makes no
    // texture: reading a canvas back waits for whatever the GPU was given before.
    outlineScale (costume, scaleX = 100, scaleY = 100) {
        if (costume.imageLoaded) {
            const scale = Math.pow(2, this._levelFor(costume, scaleX, scaleY) - INDEX_OFFSET);
            if (scale > costume.largestMIPScale && Math.floor(costume.width * scale) > 0 && Math.floor(costume.height * scale) > 0 &&
                costume.source.naturalWidth > 0 && costume.source.naturalHeight > 0) {
                costume.largestMIPScale = scale;
                this._outlineChanged();
                this._requestOutline(costume, scale);
            }
        }
        return costume.largestMIPScale;
    }

    // Drawing where the pixels are read would save the wait, but the browser then rounds edges differently, and
    // what a sprite touches would change with them.
    _outline (costume, scale) {
        const silhouette = new Silhouette();
        const canvas = this._rasterizeSvgMIP(costume, scale);
        // A vector-only canvas copied one-to-one keeps the same pixels with nearest-neighbour
        // sampling, and that copy is much cheaper than the smoothed one. Photographs inside a
        // drawing can round through either copy differently, so they keep the exact old path.
        if (!costume.photo) {
            silhouette.update(canvas, false, true);
        } else {
            silhouette.update(canvas);
        }
        silhouette.unlazy();
        return silhouette;
    }

    // Whether the outline covers a texel, from drawing only its neighbourhood where the pixels are read, which
    // does not wait for the GPU. Edges come out a little different there, so near one the answer is null, as it
    // is for a drawing made smaller, where the thinnest lines do not come out alike.
    glimpse (costume, x, y) {
        const scale = costume.largestMIPScale;
        if (costume.type === 'bitmap' || !costume.imageLoaded || scale < 1 || costume.silhouetteScale === scale ||
            (costume.prepared && costume.prepared.has(scale))) return null;
        if (costume.glimpseScale !== scale) {
            costume.glimpseScale = scale;
            costume.glimpses = new Map();
        }
        const known = costume.glimpses, key = `${x},${y}`, seen = known.get(key);
        if (seen !== undefined) return seen;
        // After a number of different texels the whole outline is cheaper than asking about more.
        if (known.size >= 32) return null;
        const width = Math.floor(costume.width * scale), height = Math.floor(costume.height * scale);
        // Two texels around the four that a question looks at, enlarged so that no line is too thin to show.
        const zoom = 8, side = 6 * zoom;
        if (!this.keyhole) {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = side;
            this.keyhole = canvas.getContext('2d', {willReadFrequently: true});
        }
        const context = this.keyhole;
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, side, side);
        context.setTransform(scale * zoom, 0, 0, scale * zoom, (2 - x) * zoom, (2 - y) * zoom);
        context.drawImage(costume.source, 0, 0);
        const {data} = context.getImageData(0, 0, side, side);
        // Half covered here is at least touched there.
        if (x >= 0 && y >= 0 && x < width && y < height) {
            let sum = 0;
            for (let row = 2 * zoom; row < 3 * zoom; row++) {
                for (let column = 2 * zoom; column < 3 * zoom; column++) sum += data[(((row * side) + column) * 4) + 3];
            }
            if (sum >= 128 * zoom * zoom) {
                known.set(key, true);
                return true;
            }
        }
        for (let at = 3; at < data.length; at += 4) if (data[at]) return null;
        known.set(key, false);
        return false;
    }

    // Read only when a project asks, because most costumes are only ever drawn.
    silhouetteFor (costume, scaleX = 100, scaleY = 100) {
        if (!costume || costume.type === 'bitmap') return costume ? costume.silhouette : null;
        const scale = this.outlineScale(costume, scaleX, scaleY);
        if (scale && costume.silhouetteScale !== scale) {
            let silhouette = null;
            const prepared = costume.prepared;
            if (prepared && prepared.size) {
                const known = prepared.get(scale);
                if (known) {
                    silhouette = known.silhouette;
                    prepared.delete(scale);
                }
                // Outlines only ever grow: smaller prepared scales will not be asked for.
                for (const [smaller, entry] of prepared) if (smaller < scale) {
                    prepared.delete(smaller);
                    this._refund(entry.pixels);
                }
                if (!prepared.size) costume.prepared = null;
            }
            costume.silhouette = silhouette || this._outline(costume, scale);
            costume.silhouetteScale = scale;
        }
        return costume.silhouette;
    }

    useNearest (costume, scaleX, scaleY, direction, effectsMask) {
        if (!costume) return true;
        if (costume.type === 'bitmap') return true;
        if ((effectsMask & ((1 << 1) | (1 << 2) | (1 << 3) | (1 << 4))) !== 0) return false;
        if (direction % 90 !== 0) return false;
        return Math.abs(scaleX) > 99 && Math.abs(scaleX) < 101 && Math.abs(scaleY) > 99 && Math.abs(scaleY) < 101;
    }

    dispose () {
        if (this.disposed) return;
        this.disposed = true;
        this._stopOutlineWorker();
        this.dropQueries();
        for (const holder of this.holders) {
            if (this.onDeleteTexture) this.onDeleteTexture(holder.texture);
            this.gl.deleteTexture(holder.texture);
        }
        this.holders.clear();
        // A decoded bitmap holds its pixels until it is closed, whatever the garbage collector does.
        for (const costume of this.costumes) {
            const source = costume && costume.source;
            if (!source) continue;
            if (typeof source.close === 'function') source.close();
            else if (costume.type === 'svg' && typeof source.removeAttribute === 'function') {
                source.onload = source.onerror = null;
                source.removeAttribute('src');
            }
        }
        this.atlas.pages.length = 0;
        this.atlas.copyCanvas = null;
        this.atlasCanvas = this.atlasCtx = null;
        this.normalizedSvgs.clear();
        this.keyhole = null;
        this.bytes = 0;
        this.costumes = [];
        this.closed.clear();
        this.unready.clear();
        this.prepared = 0;
        this.outlined = null;
        this.outlineCursor = 0;
        this.outlineHints = null;
        this.outlineReaders = null;
        this.outlineExtrasUsed = 0;
        this.outlineExtraRoom = 0;
        this.outlineRoom = OUTLINE_ROOM;
    }
}
