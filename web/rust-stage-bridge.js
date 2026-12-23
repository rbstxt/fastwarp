// Web opt-in `?renderer=rust` bridge matching TurboWarp scratch-render's RenderWebGL interface.
// Batches per-frame property & pen updates into a flat Float32Array command queue whose opcodes
// match `crates/rw-stage-render/src/batch.rs` 1:1 for zero-overhead wasm dispatch.
//
// License: GPL-3.0-only (FastWarp).

/**
 * Flat Float32Array command opcodes matching `crates/rw-stage-render/src/batch.rs::flat_op`.
 */
export const FLAT_OP = Object.freeze({
    UPDATE_POSITION: 1,
    UPDATE_DIRECTION: 2,
    UPDATE_SCALE: 3,
    UPDATE_DIRECTION_SCALE: 4,
    UPDATE_EFFECT: 5,
    CLEAR_EFFECTS: 6,
    UPDATE_VISIBLE: 7,
    UPDATE_SKIN_ID: 8,
    SET_DRAWABLE_ORDER: 9,
    PEN_CLEAR: 10,
    PEN_POINT: 11,
    PEN_LINE: 12,
    PEN_STAMP: 13,
});

/**
 * Compact numeric effect IDs matching `crates/rw-stage-render/src/effects.rs::GraphicEffect::index`.
 */
export const EFFECT_INDEX = Object.freeze({
    color: 0,
    fisheye: 1,
    whirl: 2,
    pixelate: 3,
    mosaic: 4,
    brightness: 5,
    ghost: 6,
});

export const EFFECT_NAMES = Object.freeze([
    'color',
    'fisheye',
    'whirl',
    'pixelate',
    'mosaic',
    'brightness',
    'ghost',
]);

/**
 * Compact numeric layer-group IDs matching `DEFAULT_LAYER_GROUPS` in `crates/rw-stage-render`.
 */
export const GROUP_INDEX = Object.freeze({
    background: 0,
    video: 1,
    pen: 2,
    sprite: 3,
});

const GROUP_NAMES = ['background', 'video', 'pen', 'sprite'];

/**
 * Reusable growable Float32Array queue for per-frame batched renderer commands.
 */
export class FlatCommandBuffer {
    constructor(initialCapacity = 512) {
        this._buf = new Float32Array(initialCapacity);
        this._len = 0;
    }

    get length() {
        return this._len;
    }

    get isEmpty() {
        return this._len === 0;
    }

    _ensure(extra) {
        const needed = this._len + extra;
        if (needed <= this._buf.length) return;
        let cap = this._buf.length;
        while (cap < needed) cap *= 2;
        const next = new Float32Array(cap);
        next.set(this._buf.subarray(0, this._len));
        this._buf = next;
    }

    pushPosition(drawableId, x, y) {
        this._ensure(4);
        this._buf[this._len++] = FLAT_OP.UPDATE_POSITION;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = x;
        this._buf[this._len++] = y;
    }

    pushDirection(drawableId, direction) {
        this._ensure(3);
        this._buf[this._len++] = FLAT_OP.UPDATE_DIRECTION;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = direction;
    }

    pushScale(drawableId, sx, sy) {
        this._ensure(4);
        this._buf[this._len++] = FLAT_OP.UPDATE_SCALE;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = sx;
        this._buf[this._len++] = sy;
    }

    pushDirectionScale(drawableId, direction, sx, sy) {
        this._ensure(5);
        this._buf[this._len++] = FLAT_OP.UPDATE_DIRECTION_SCALE;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = direction;
        this._buf[this._len++] = sx;
        this._buf[this._len++] = sy;
    }

    pushEffect(drawableId, effectIndex, value) {
        this._ensure(4);
        this._buf[this._len++] = FLAT_OP.UPDATE_EFFECT;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = effectIndex;
        this._buf[this._len++] = value;
    }

    pushClearEffects(drawableId) {
        this._ensure(2);
        this._buf[this._len++] = FLAT_OP.CLEAR_EFFECTS;
        this._buf[this._len++] = drawableId;
    }

    pushVisible(drawableId, visible) {
        this._ensure(3);
        this._buf[this._len++] = FLAT_OP.UPDATE_VISIBLE;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = visible ? 1 : 0;
    }

    pushSkinId(drawableId, skinId) {
        this._ensure(3);
        this._buf[this._len++] = FLAT_OP.UPDATE_SKIN_ID;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = skinId;
    }

    pushSetDrawableOrder(drawableId, order, groupIndex, isRelative, minInGroup) {
        this._ensure(6);
        this._buf[this._len++] = FLAT_OP.SET_DRAWABLE_ORDER;
        this._buf[this._len++] = drawableId;
        this._buf[this._len++] = order;
        this._buf[this._len++] = groupIndex;
        this._buf[this._len++] = isRelative ? 1 : 0;
        this._buf[this._len++] = minInGroup;
    }

    pushPenClear(penSkinId) {
        this._ensure(2);
        this._buf[this._len++] = FLAT_OP.PEN_CLEAR;
        this._buf[this._len++] = penSkinId;
    }

    pushPenPoint(penSkinId, r, g, b, a, diameter, x, y) {
        this._ensure(9);
        this._buf[this._len++] = FLAT_OP.PEN_POINT;
        this._buf[this._len++] = penSkinId;
        this._buf[this._len++] = r;
        this._buf[this._len++] = g;
        this._buf[this._len++] = b;
        this._buf[this._len++] = a;
        this._buf[this._len++] = diameter;
        this._buf[this._len++] = x;
        this._buf[this._len++] = y;
    }

    pushPenLine(penSkinId, r, g, b, a, diameter, x0, y0, x1, y1) {
        this._ensure(11);
        this._buf[this._len++] = FLAT_OP.PEN_LINE;
        this._buf[this._len++] = penSkinId;
        this._buf[this._len++] = r;
        this._buf[this._len++] = g;
        this._buf[this._len++] = b;
        this._buf[this._len++] = a;
        this._buf[this._len++] = diameter;
        this._buf[this._len++] = x0;
        this._buf[this._len++] = y0;
        this._buf[this._len++] = x1;
        this._buf[this._len++] = y1;
    }

    pushPenStamp(penSkinId, drawableId) {
        this._ensure(3);
        this._buf[this._len++] = FLAT_OP.PEN_STAMP;
        this._buf[this._len++] = penSkinId;
        this._buf[this._len++] = drawableId;
    }

    /**
     * Return a view of the queued commands and reset the buffer cursor.
     */
    drain() {
        const view = this._buf.subarray(0, this._len);
        this._len = 0;
        return view;
    }
}

function parseRotationCenter(centerOrX, optCenterY) {
    if (Array.isArray(centerOrX) && centerOrX.length >= 2) {
        return [true, Number(centerOrX[0]) || 0, Number(centerOrX[1]) || 0];
    }
    if (typeof centerOrX === 'number' && Number.isFinite(centerOrX) &&
        typeof optCenterY === 'number' && Number.isFinite(optCenterY)) {
        return [true, centerOrX, optCenterY];
    }
    return [false, 0, 0];
}

function parsePenAttrs(attrs) {
    const c = attrs && Array.isArray(attrs.color4f) ? attrs.color4f : [0, 0, 1, 1];
    const diameter = attrs && Number.isFinite(attrs.diameter) ? attrs.diameter : 1;
    return [
        Number(c[0]) || 0,
        Number(c[1]) || 0,
        Number(c[2]) || 0,
        c[3] !== undefined ? Number(c[3]) : 1,
        diameter,
    ];
}

function parseSvgMetadata(svgString) {
    const vbMatch = /viewBox\s*=\s*["']([^"']+)["']/i.exec(svgString);
    if (vbMatch) {
        const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
        if (parts.length >= 4 && parts.every(Number.isFinite)) {
            return {vbX: parts[0], vbY: parts[1], width: Math.max(0, parts[2]), height: Math.max(0, parts[3])};
        }
    }
    const wMatch = /\bwidth\s*=\s*["']([\d.]+)/i.exec(svgString);
    const hMatch = /\bheight\s*=\s*["']([\d.]+)/i.exec(svgString);
    const width = wMatch ? Number(wMatch[1]) || 0 : 0;
    const height = hMatch ? Number(hMatch[1]) || 0 : 0;
    return {vbX: 0, vbY: 0, width, height};
}

function extractRgbaFromBitmapSource(source) {
    if (!source) {
        return {rgba: new Uint8Array(4), width: 1, height: 1};
    }
    if (source.data && ArrayBuffer.isView(source.data) && source.width && source.height) {
        return {
            rgba: new Uint8Array(source.data.buffer, source.data.byteOffset, source.data.byteLength),
            width: source.width >>> 0,
            height: source.height >>> 0,
        };
    }
    if (typeof document !== 'undefined' && source.width && source.height) {
        const w = Math.max(1, Math.round(source.width));
        const h = Math.max(1, Math.round(source.height));
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d', {willReadFrequently: true});
        if (ctx) {
            ctx.drawImage(source, 0, 0, w, h);
            const imgData = ctx.getImageData(0, 0, w, h);
            return {
                rgba: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
                width: w,
                height: h,
            };
        }
    }
    return {rgba: new Uint8Array(4), width: 1, height: 1};
}

function resolveWasmStageInstance(wasmBackend, xLeft, xRight, yBottom, yTop) {
    if (!wasmBackend) return null;
    try {
        if (typeof wasmBackend.apply_flat_commands === 'function') {
            return wasmBackend;
        }
        if (typeof wasmBackend.WasmStageRenderer === 'function') {
            return new wasmBackend.WasmStageRenderer(xLeft, xRight, yBottom, yTop);
        }
        if (typeof wasmBackend.createStageRenderer === 'function') {
            return wasmBackend.createStageRenderer(xLeft, xRight, yBottom, yTop);
        }
        if (typeof wasmBackend === 'function') {
            return new wasmBackend(xLeft, xRight, yBottom, yTop);
        }
    } catch (error) {
        console.warn('[FastWarp] Failed to instantiate wasm stage renderer backend:', error);
    }
    return null;
}

/**
 * Replay a flat Float32Array batch into a fallback `scratch-render` RenderWebGL instance
 * when the Rust wasm stage module is not yet bound on `window.__rwStageWasm`.
 */
function replayFlatBatchToFallback(fallback, buf) {
    if (!fallback || !buf || buf.length === 0) return 0;
    let i = 0;
    let count = 0;
    const len = buf.length;
    while (i < len) {
        const op = buf[i] | 0;
        switch (op) {
        case FLAT_OP.UPDATE_POSITION:
            if (i + 4 > len) return count;
            fallback.updateDrawablePosition(buf[i + 1] | 0, [buf[i + 2], buf[i + 3]]);
            i += 4;
            break;
        case FLAT_OP.UPDATE_DIRECTION:
            if (i + 3 > len) return count;
            fallback.updateDrawableDirection(buf[i + 1] | 0, buf[i + 2]);
            i += 3;
            break;
        case FLAT_OP.UPDATE_SCALE:
            if (i + 4 > len) return count;
            fallback.updateDrawableScale(buf[i + 1] | 0, [buf[i + 2], buf[i + 3]]);
            i += 4;
            break;
        case FLAT_OP.UPDATE_DIRECTION_SCALE:
            if (i + 5 > len) return count;
            fallback.updateDrawableDirectionScale(buf[i + 1] | 0, buf[i + 2], [buf[i + 3], buf[i + 4]]);
            i += 5;
            break;
        case FLAT_OP.UPDATE_EFFECT: {
            if (i + 4 > len) return count;
            const name = EFFECT_NAMES[buf[i + 2] | 0];
            if (name) fallback.updateDrawableEffect(buf[i + 1] | 0, name, buf[i + 3]);
            i += 4;
            break;
        }
        case FLAT_OP.CLEAR_EFFECTS:
            if (i + 2 > len) return count;
            for (let e = 0; e < EFFECT_NAMES.length; e++) {
                fallback.updateDrawableEffect(buf[i + 1] | 0, EFFECT_NAMES[e], 0);
            }
            i += 2;
            break;
        case FLAT_OP.UPDATE_VISIBLE:
            if (i + 3 > len) return count;
            fallback.updateDrawableVisible(buf[i + 1] | 0, buf[i + 2] !== 0);
            i += 3;
            break;
        case FLAT_OP.UPDATE_SKIN_ID:
            if (i + 3 > len) return count;
            fallback.updateDrawableSkinId(buf[i + 1] | 0, buf[i + 2] | 0);
            i += 3;
            break;
        case FLAT_OP.SET_DRAWABLE_ORDER: {
            if (i + 6 > len) return count;
            const group = GROUP_NAMES[buf[i + 3] | 0] || 'sprite';
            const minInGroup = buf[i + 5] >= 0 ? (buf[i + 5] | 0) : undefined;
            fallback.setDrawableOrder(buf[i + 1] | 0, buf[i + 2], group, buf[i + 4] !== 0, minInGroup);
            i += 6;
            break;
        }
        case FLAT_OP.PEN_CLEAR:
            if (i + 2 > len) return count;
            fallback.penClear(buf[i + 1] | 0);
            i += 2;
            break;
        case FLAT_OP.PEN_POINT:
            if (i + 9 > len) return count;
            fallback.penPoint(
                buf[i + 1] | 0,
                {color4f: [buf[i + 2], buf[i + 3], buf[i + 4], buf[i + 5]], diameter: buf[i + 6]},
                buf[i + 7],
                buf[i + 8],
            );
            i += 9;
            break;
        case FLAT_OP.PEN_LINE:
            if (i + 11 > len) return count;
            fallback.penLine(
                buf[i + 1] | 0,
                {color4f: [buf[i + 2], buf[i + 3], buf[i + 4], buf[i + 5]], diameter: buf[i + 6]},
                buf[i + 7],
                buf[i + 8],
                buf[i + 9],
                buf[i + 10],
            );
            i += 11;
            break;
        case FLAT_OP.PEN_STAMP:
            if (i + 3 > len) return count;
            fallback.penStamp(buf[i + 1] | 0, buf[i + 2] | 0);
            i += 3;
            break;
        default:
            return count;
        }
        count++;
    }
    return count;
}

/**
 * `scratch-render`-compatible RenderWebGL adapter for `?renderer=rust`.
 *
 * Queues per-frame drawable/pen mutations into a flat `Float32Array` command buffer and
 * dispatches them in a single call into `WasmStageRenderer::apply_flat_commands` when
 * `window.__rwStageWasm` is bound (or safely replays to `fallbackRenderer` until bound).
 */
export class RustStageRendererAdapter {
    constructor({
        canvas = null,
        wasmBackend = null,
        fallbackRenderer = null,
        xLeft = -240,
        xRight = 240,
        yBottom = -180,
        yTop = 180,
    } = {}) {
        this.canvas = canvas || fallbackRenderer?.canvas || null;
        this._wasm = resolveWasmStageInstance(wasmBackend, xLeft, xRight, yBottom, yTop);
        this._fallback = fallbackRenderer || null;
        this._batch = new FlatCommandBuffer(512);
        this._listeners = new Map();
        this._nativeSize = [Math.abs(xRight - xLeft), Math.abs(yTop - yBottom)];
        this._offscreenTouching = Boolean(fallbackRenderer?.offscreenTouching);
        this.useHighQualityRender = Boolean(fallbackRenderer?.useHighQualityRender);
        this._present2d = null;
        this._presentImageData = null;

        if (fallbackRenderer?.overlayContainer) {
            this.overlayContainer = fallbackRenderer.overlayContainer;
        } else if (typeof document !== 'undefined') {
            const div = document.createElement('div');
            div.style.position = 'absolute';
            div.style.inset = '0';
            div.style.pointerEvents = 'none';
            this.overlayContainer = div;
        } else {
            this.overlayContainer = null;
        }
    }

    get isRustBackendActive() {
        return this._wasm !== null;
    }

    get gl() {
        return this._fallback?.gl ?? null;
    }

    get _allDrawables() {
        return this._fallback?._allDrawables ?? Object.create(null);
    }

    get offscreenTouching() {
        return this._offscreenTouching;
    }

    set offscreenTouching(value) {
        this._offscreenTouching = Boolean(value);
        if (this._wasm) this._wasm.set_offscreen_touching(this._offscreenTouching);
        if (this._fallback) this._fallback.offscreenTouching = this._offscreenTouching;
    }

    on(event, fn) {
        let set = this._listeners.get(event);
        if (!set) {
            set = new Set();
            this._listeners.set(event, set);
        }
        set.add(fn);
        this._fallback?.on?.(event, fn);
    }

    off(event, fn) {
        this._listeners.get(event)?.delete(fn);
        this._fallback?.off?.(event, fn);
    }

    emit(event, ...args) {
        const set = this._listeners.get(event);
        if (!set) return;
        for (const fn of set) fn(...args);
    }

    /**
     * Flush the queued flat `Float32Array` command batch to the active backend.
     */
    flushBatch() {
        if (this._batch.isEmpty) return 0;
        const view = this._batch.drain();
        if (this._wasm) {
            return this._wasm.apply_flat_commands(view);
        }
        if (this._fallback) {
            return replayFlatBatchToFallback(this._fallback, view);
        }
        return 0;
    }

    /**
     * Dispatch an external `Float32Array` command batch directly.
     */
    applyBatch(flatFloat32) {
        this.flushBatch();
        if (!(flatFloat32 instanceof Float32Array) || flatFloat32.length === 0) return 0;
        if (this._wasm) return this._wasm.apply_flat_commands(flatFloat32);
        if (this._fallback) return replayFlatBatchToFallback(this._fallback, flatFloat32);
        return 0;
    }

    // -------------------------------------------------------------------------
    // Stage configuration & presentation
    // -------------------------------------------------------------------------

    setLayerGroupOrdering(groupOrdering) {
        this.flushBatch();
        if (this._wasm) this._wasm.set_layer_group_ordering(groupOrdering);
        else this._fallback?.setLayerGroupOrdering(groupOrdering);
    }

    setPrivateSkinAccess(allow) {
        if (this._wasm) this._wasm.set_private_skin_access(Boolean(allow));
        else this._fallback?.setPrivateSkinAccess?.(Boolean(allow));
    }

    setUseHighQualityRender(enabled) {
        this.useHighQualityRender = Boolean(enabled);
        if (this._wasm) this._wasm.set_use_high_quality_render(this.useHighQualityRender);
        if (this._fallback?.setUseHighQualityRender) {
            this._fallback.setUseHighQualityRender(this.useHighQualityRender);
        } else {
            this.emit('UseHighQualityRenderChanged', this.useHighQualityRender);
        }
    }

    setBackgroundColor(r, g, b, a = 1) {
        if (this._wasm) this._wasm.set_background_color(r, g, b, a);
        else this._fallback?.setBackgroundColor?.(r, g, b, a);
    }

    setStageSize(xLeft, xRight, yBottom, yTop) {
        this.flushBatch();
        this._nativeSize = [Math.abs(xRight - xLeft), Math.abs(yTop - yBottom)];
        if (this._wasm) this._wasm.set_stage_size(xLeft, xRight, yBottom, yTop);
        else this._fallback?.setStageSize(xLeft, xRight, yBottom, yTop);
    }

    getNativeSize() {
        if (this._wasm) return Array.from(this._wasm.get_native_size());
        if (this._fallback) return this._fallback.getNativeSize();
        return this._nativeSize.slice();
    }

    resize(width, height) {
        if (this._wasm) {
            if (this.canvas) {
                const dpr = (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1;
                this.canvas.width = Math.max(1, Math.round(width * dpr));
                this.canvas.height = Math.max(1, Math.round(height * dpr));
            }
            return;
        }
        this._fallback?.resize(width, height);
    }

    draw() {
        this.flushBatch();
        if (this._wasm) {
            if (this.canvas && typeof this._wasm.render_to_rgba8 === 'function') {
                const [w, h] = this.getNativeSize();
                const rgba = this._wasm.render_to_rgba8(w, h);
                if (!this._present2d && typeof this.canvas.getContext === 'function') {
                    this._present2d = this.canvas.getContext('2d');
                }
                if (this._present2d && typeof ImageData === 'function') {
                    if (this.canvas.width !== w || this.canvas.height !== h) {
                        this.canvas.width = w;
                        this.canvas.height = h;
                    }
                    const clamped = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
                    this._presentImageData = new ImageData(clamped, w, h);
                    this._present2d.putImageData(this._presentImageData, 0, 0);
                }
            }
            return;
        }
        this._fallback?.draw();
    }

    // -------------------------------------------------------------------------
    // Drawable lifecycle
    // -------------------------------------------------------------------------

    createDrawable(group) {
        this.flushBatch();
        if (this._wasm) return this._wasm.create_drawable(String(group || 'sprite'));
        return this._fallback ? this._fallback.createDrawable(group) : -1;
    }

    destroyDrawable(id, group) {
        this.flushBatch();
        if (this._wasm) return this._wasm.destroy_drawable(id, String(group || 'sprite'));
        return this._fallback?.destroyDrawable(id, group);
    }

    setDrawableOrder(id, order, group, optIsRelative = false, optMin) {
        this.flushBatch();
        if (this._wasm) {
            const minVal = optMin === undefined || optMin === null ? -1 : Number(optMin);
            return this._wasm.set_drawable_order(
                id,
                Number(order),
                String(group || 'sprite'),
                Boolean(optIsRelative),
                minVal,
            );
        }
        return this._fallback ? this._fallback.setDrawableOrder(id, order, group, optIsRelative, optMin) : 0;
    }

    getDrawableOrder(id) {
        this.flushBatch();
        if (this._wasm) return this._wasm.get_drawable_order(id);
        return this._fallback ? this._fallback.getDrawableOrder(id) : -1;
    }

    markDrawableAsNoninteractive(id) {
        if (this._wasm) this._wasm.mark_drawable_as_noninteractive(id);
        else this._fallback?.markDrawableAsNoninteractive?.(id);
    }

    // -------------------------------------------------------------------------
    // Batched per-frame property & pen setters
    // -------------------------------------------------------------------------

    updateDrawableSkinId(id, skinId) {
        if (skinId === null || skinId === undefined) return;
        this._batch.pushSkinId(id, skinId);
    }

    updateDrawablePosition(id, position) {
        if (!position) return;
        this._batch.pushPosition(id, Number(position[0]) || 0, Number(position[1]) || 0);
    }

    updateDrawableDirection(id, direction) {
        this._batch.pushDirection(id, Number(direction));
    }

    updateDrawableScale(id, scale) {
        if (!scale) return;
        this._batch.pushScale(id, Number(scale[0]), Number(scale[1]));
    }

    updateDrawableDirectionScale(id, direction, scale) {
        if (!scale) return;
        this._batch.pushDirectionScale(id, Number(direction), Number(scale[0]), Number(scale[1]));
    }

    updateDrawableVisible(id, visible) {
        this._batch.pushVisible(id, Boolean(visible));
    }

    updateDrawableEffect(id, effectName, value) {
        const idx = EFFECT_INDEX[String(effectName).toLowerCase()];
        if (idx === undefined) return;
        this._batch.pushEffect(id, idx, Number(value) || 0);
    }

    updateDrawableProperties(id, props) {
        if (!props) return;
        if (props.skinId !== undefined) this.updateDrawableSkinId(id, props.skinId);
        if (props.position !== undefined) this.updateDrawablePosition(id, props.position);
        if (props.direction !== undefined && props.scale !== undefined) {
            this.updateDrawableDirectionScale(id, props.direction, props.scale);
        } else {
            if (props.direction !== undefined) this.updateDrawableDirection(id, props.direction);
            if (props.scale !== undefined) this.updateDrawableScale(id, props.scale);
        }
        if (props.visible !== undefined) this.updateDrawableVisible(id, props.visible);
        for (let i = 0; i < EFFECT_NAMES.length; i++) {
            const name = EFFECT_NAMES[i];
            if (props[name] !== undefined) {
                this.updateDrawableEffect(id, name, props[name]);
            }
        }
    }

    penClear(penSkinId) {
        this._batch.pushPenClear(penSkinId);
    }

    penPoint(penSkinId, attrs, x, y) {
        const [r, g, b, a, diameter] = parsePenAttrs(attrs);
        this._batch.pushPenPoint(penSkinId, r, g, b, a, diameter, Number(x) || 0, Number(y) || 0);
    }

    penLine(penSkinId, attrs, x0, y0, x1, y1) {
        const [r, g, b, a, diameter] = parsePenAttrs(attrs);
        this._batch.pushPenLine(
            penSkinId,
            r, g, b, a, diameter,
            Number(x0) || 0, Number(y0) || 0,
            Number(x1) || 0, Number(y1) || 0,
        );
    }

    penStamp(penSkinId, drawableId) {
        this._batch.pushPenStamp(penSkinId, drawableId);
    }

    // -------------------------------------------------------------------------
    // Skins
    // -------------------------------------------------------------------------

    createBitmapSkin(a0, a1, a2, a3, a4, a5) {
        if (this._wasm) {
            if (ArrayBuffer.isView(a0) && typeof a1 === 'number' && typeof a2 === 'number') {
                const rgba = new Uint8Array(a0.buffer, a0.byteOffset, a0.byteLength);
                const resolution = typeof a3 === 'number' && a3 > 0 ? (a3 >>> 0) : 1;
                const [hasCenter, cx, cy] = parseRotationCenter(a4, a5);
                return this._wasm.create_bitmap_skin(rgba, a1 >>> 0, a2 >>> 0, resolution, hasCenter, cx, cy);
            }
            const {rgba, width, height} = extractRgbaFromBitmapSource(a0);
            const resolution = typeof a1 === 'number' && a1 > 0 ? (a1 >>> 0) : 1;
            const [hasCenter, cx, cy] = parseRotationCenter(a2, a3);
            return this._wasm.create_bitmap_skin(rgba, width, height, resolution, hasCenter, cx, cy);
        }
        return this._fallback ? this._fallback.createBitmapSkin(a0, a1, a2) : -1;
    }

    updateBitmapSkin(skinId, a0, a1, a2, a3, a4, a5) {
        this.flushBatch();
        if (this._wasm) {
            if (ArrayBuffer.isView(a0) && typeof a1 === 'number' && typeof a2 === 'number') {
                const rgba = new Uint8Array(a0.buffer, a0.byteOffset, a0.byteLength);
                const resolution = typeof a3 === 'number' && a3 > 0 ? (a3 >>> 0) : 1;
                const [hasCenter, cx, cy] = parseRotationCenter(a4, a5);
                this._wasm.update_bitmap_skin(skinId, rgba, a1 >>> 0, a2 >>> 0, resolution, hasCenter, cx, cy);
                return;
            }
            const {rgba, width, height} = extractRgbaFromBitmapSource(a0);
            const resolution = typeof a1 === 'number' && a1 > 0 ? (a1 >>> 0) : 1;
            const [hasCenter, cx, cy] = parseRotationCenter(a2, a3);
            this._wasm.update_bitmap_skin(skinId, rgba, width, height, resolution, hasCenter, cx, cy);
            return;
        }
        this._fallback?.updateBitmapSkin(skinId, a0, a1, a2);
    }

    createSVGSkin(svgString, centerOrX, optCenterY) {
        const [hasCenter, cx, cy] = parseRotationCenter(centerOrX, optCenterY);
        if (this._wasm) {
            const meta = parseSvgMetadata(String(svgString));
            const w = Math.max(1, Math.round(meta.width));
            const h = Math.max(1, Math.round(meta.height));
            // Reserve skin immediately with metadata, then asynchronously rasterize via browser <img>.
            const skinId = this._wasm.create_svg_skin_from_rasterized(
                meta.width,
                meta.height,
                meta.vbX,
                meta.vbY,
                hasCenter,
                cx,
                cy,
                new Uint8Array(4),
                1,
                1,
                false,
                1.0,
            );
            this._rasterizeSvgAsync(skinId, String(svgString), meta, hasCenter, cx, cy, w, h);
            return skinId;
        }
        const center = hasCenter ? [cx, cy] : undefined;
        return this._fallback ? this._fallback.createSVGSkin(svgString, center) : -1;
    }

    updateSVGSkin(skinId, svgString, centerOrX, optCenterY) {
        this.flushBatch();
        const [hasCenter, cx, cy] = parseRotationCenter(centerOrX, optCenterY);
        if (this._wasm) {
            const meta = parseSvgMetadata(String(svgString));
            const w = Math.max(1, Math.round(meta.width));
            const h = Math.max(1, Math.round(meta.height));
            this._rasterizeSvgAsync(skinId, String(svgString), meta, hasCenter, cx, cy, w, h);
            return;
        }
        const center = hasCenter ? [cx, cy] : undefined;
        this._fallback?.updateSVGSkin(skinId, svgString, center);
    }

    _rasterizeSvgAsync(skinId, svgString, meta, hasCenter, cx, cy, w, h) {
        if (typeof Image !== 'function' || typeof document === 'undefined' || !this._wasm) return;
        const img = new Image();
        img.onload = () => {
            if (!this._wasm) return;
            const rw = Math.max(1, img.naturalWidth || w);
            const rh = Math.max(1, img.naturalHeight || h);
            const c = document.createElement('canvas');
            c.width = rw;
            c.height = rh;
            const ctx = c.getContext('2d', {willReadFrequently: true});
            if (!ctx) return;
            ctx.drawImage(img, 0, 0, rw, rh);
            const data = ctx.getImageData(0, 0, rw, rh).data;
            this._wasm.update_svg_skin_from_rasterized(
                skinId,
                meta.width || rw,
                meta.height || rh,
                meta.vbX,
                meta.vbY,
                hasCenter,
                cx,
                cy,
                new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
                rw,
                rh,
                false,
                1.0,
            );
        };
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgString)}`;
    }

    createTextSkin(type, text, pointsLeft) {
        if (this._wasm) {
            return this._wasm.create_bitmap_skin(new Uint8Array(4), 1, 1, 1, false, 0, 0);
        }
        return this._fallback ? this._fallback.createTextSkin(type, text, pointsLeft) : -1;
    }

    updateTextSkin(skinId, type, text, pointsLeft) {
        if (!this._wasm) this._fallback?.updateTextSkin(skinId, type, text, pointsLeft);
    }

    createPenSkin() {
        if (this._wasm) return this._wasm.create_pen_skin();
        return this._fallback ? this._fallback.createPenSkin() : -1;
    }

    destroySkin(id) {
        this.flushBatch();
        if (this._wasm) this._wasm.destroy_skin(id);
        else this._fallback?.destroySkin(id);
    }

    markSkinAsPrivate(id) {
        if (this._wasm) this._wasm.mark_skin_as_private(id);
        else this._fallback?.markSkinAsPrivate?.(id);
    }

    getSkinSize(id) {
        if (this._wasm) return Array.from(this._wasm.get_skin_size(id));
        return this._fallback ? this._fallback.getSkinSize(id) : [0, 0];
    }

    getCurrentSkinSize(drawableId) {
        this.flushBatch();
        if (this._wasm) return Array.from(this._wasm.get_current_skin_size(drawableId));
        return this._fallback ? this._fallback.getCurrentSkinSize(drawableId) : [0, 0];
    }

    getSkinRotationCenter(id) {
        if (this._wasm) return Array.from(this._wasm.get_skin_rotation_center(id));
        return this._fallback ? this._fallback.getSkinRotationCenter(id) : [0, 0];
    }

    // -------------------------------------------------------------------------
    // Synchronous queries (always flush queued batch first)
    // -------------------------------------------------------------------------

    getBounds(drawableId) {
        this.flushBatch();
        if (this._wasm) {
            const [left, right, bottom, top] = this._wasm.get_bounds(drawableId);
            return {left, right, bottom, top};
        }
        return this._fallback ? this._fallback.getBounds(drawableId) : {left: 0, right: 0, bottom: 0, top: 0};
    }

    getBoundsForBubble(drawableId) {
        this.flushBatch();
        if (this._wasm) {
            const [left, right, bottom, top] = this._wasm.get_bounds_for_bubble(drawableId);
            return {left, right, bottom, top};
        }
        return this._fallback ? this._fallback.getBoundsForBubble(drawableId) : this.getBounds(drawableId);
    }

    getTightBoundingBox(drawableId) {
        return this.getBounds(drawableId);
    }

    getFencedPositionOfDrawable(drawableId, position) {
        this.flushBatch();
        if (this._wasm) {
            const x = Array.isArray(position) ? Number(position[0]) : 0;
            const y = Array.isArray(position) ? Number(position[1]) : 0;
            return Array.from(this._wasm.get_fenced_position(drawableId, x, y));
        }
        return this._fallback ? this._fallback.getFencedPositionOfDrawable(drawableId, position) : position;
    }

    getFencePosition(drawableId, position) {
        return this.getFencedPositionOfDrawable(drawableId, position);
    }

    isTouchingDrawables(drawableId, candidateIds) {
        this.flushBatch();
        if (this._wasm) {
            const useCandidates = Array.isArray(candidateIds);
            const arr = useCandidates ? Int32Array.from(candidateIds) : new Int32Array(0);
            return Boolean(this._wasm.is_touching_drawables(drawableId, arr, useCandidates));
        }
        return this._fallback ? this._fallback.isTouchingDrawables(drawableId, candidateIds) : false;
    }

    isTouchingColor(drawableId, rgb, optMaskRgb) {
        this.flushBatch();
        if (this._wasm) {
            const r = rgb ? (Number(rgb[0]) || 0) : 0;
            const g = rgb ? (Number(rgb[1]) || 0) : 0;
            const b = rgb ? (Number(rgb[2]) || 0) : 0;
            const hasMask = Array.isArray(optMaskRgb) && optMaskRgb.length >= 3;
            const mr = hasMask ? (Number(optMaskRgb[0]) || 0) : 0;
            const mg = hasMask ? (Number(optMaskRgb[1]) || 0) : 0;
            const mb = hasMask ? (Number(optMaskRgb[2]) || 0) : 0;
            return Boolean(this._wasm.is_touching_color(drawableId, r, g, b, hasMask, mr, mg, mb));
        }
        return this._fallback ? this._fallback.isTouchingColor(drawableId, rgb, optMaskRgb) : false;
    }

    drawableTouching(drawableId, centerX, centerY, touchWidth = 1, touchHeight = 1) {
        this.flushBatch();
        if (this._wasm) {
            const cw = this.canvas?.clientWidth || this.canvas?.width || this._nativeSize[0];
            const ch = this.canvas?.clientHeight || this.canvas?.height || this._nativeSize[1];
            return Boolean(this._wasm.drawable_touching(drawableId, cw, ch, centerX, centerY, touchWidth, touchHeight));
        }
        return this._fallback
            ? this._fallback.drawableTouching(drawableId, centerX, centerY, touchWidth, touchHeight)
            : false;
    }

    pick(centerX, centerY, touchWidth = 1, touchHeight = 1, candidateIds) {
        this.flushBatch();
        if (this._wasm) {
            const cw = this.canvas?.clientWidth || this.canvas?.width || this._nativeSize[0];
            const ch = this.canvas?.clientHeight || this.canvas?.height || this._nativeSize[1];
            const useCandidates = Array.isArray(candidateIds);
            const arr = useCandidates ? Int32Array.from(candidateIds) : new Int32Array(0);
            return this._wasm.pick(cw, ch, centerX, centerY, touchWidth, touchHeight, arr, useCandidates);
        }
        return this._fallback
            ? this._fallback.pick(centerX, centerY, touchWidth, touchHeight, candidateIds)
            : -1;
    }

    // -------------------------------------------------------------------------
    // Editor & overlay helpers used by web/stage.js and web/host.js
    // -------------------------------------------------------------------------

    addOverlay(element, mode) {
        this._fallback?.addOverlay?.(element, mode);
    }

    removeOverlay(element) {
        this._fallback?.removeOverlay?.(element);
    }

    setCustomFonts(fontfaces) {
        return this._fallback?.setCustomFonts?.(fontfaces);
    }

    requestSnapshot(callback) {
        this.flushBatch();
        if (this._wasm && this.canvas && typeof this.canvas.toDataURL === 'function') {
            this.draw();
            callback(this.canvas.toDataURL());
            return;
        }
        this._fallback?.requestSnapshot?.(callback);
    }

    extractColor(x, y, radius = 20) {
        this.flushBatch();
        if (this._wasm) {
            const [nativeW, nativeH] = this.getNativeSize();
            const cw = this.canvas?.clientWidth || this.canvas?.width || nativeW;
            const ch = this.canvas?.clientHeight || this.canvas?.height || nativeH;
            const sx = nativeW * (x / cw - 0.5);
            const sy = nativeH * (0.5 - y / ch);
            const rgba = this._wasm.sample_stage_color(sx, sy);
            const side = Math.max(1, radius * 2);
            const data = new Uint8ClampedArray(side * side * 4);
            for (let i = 0; i < data.length; i += 4) {
                data[i] = rgba[0];
                data[i + 1] = rgba[1];
                data[i + 2] = rgba[2];
                data[i + 3] = rgba[3];
            }
            return {
                data,
                width: side,
                height: side,
                color: {r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3]},
            };
        }
        return this._fallback?.extractColor?.(x, y, radius);
    }

    extractDrawableScreenSpace(drawableId) {
        this.flushBatch();
        return this._fallback?.extractDrawableScreenSpace?.(drawableId) ?? null;
    }

    _rwAttachVm(vm) {
        this._fallback?._rwAttachVm?.(vm);
    }

    _rwPrioritizeRunSkins(vm, delay) {
        this._fallback?._rwPrioritizeRunSkins?.(vm, delay);
    }
}

/**
 * Returns true strictly when `?renderer=rust` is requested in the URL query string.
 */
export function isRustRendererRequested(search = typeof location !== 'undefined' ? location.search : '') {
    try {
        return new URLSearchParams(search).get('renderer') === 'rust';
    } catch {
        return false;
    }
}

/**
 * Opt-in Web hook called from `web/stage.js`.
 * Leaves default `scratch-render` 100% untouched unless `?renderer=rust` is set.
 */
export function attachRustStageRendererIfRequested(vm) {
    if (!isRustRendererRequested()) {
        return null;
    }
    const fallbackRenderer = vm?.renderer || null;
    const canvas = (typeof document !== 'undefined' ? document.getElementById('stage-canvas') : null)
        || fallbackRenderer?.canvas
        || null;
    const wasmBackend = typeof window !== 'undefined' ? window.__rwStageWasm : null;
    const [w, h] = fallbackRenderer?.getNativeSize?.() || [480, 360];

    const adapter = new RustStageRendererAdapter({
        canvas,
        wasmBackend,
        fallbackRenderer,
        xLeft: -w / 2,
        xRight: w / 2,
        yBottom: -h / 2,
        yTop: h / 2,
    });

    if (adapter.isRustBackendActive) {
        console.info('[FastWarp] ?renderer=rust active: bound RustStageRendererAdapter to window.__rwStageWasm.');
    } else {
        console.info(
            '[FastWarp] ?renderer=rust active: RustStageRendererAdapter attached with batched Float32Array queue ' +
            '(window.__rwStageWasm not bound yet; falling back safely to legacy renderer).',
        );
    }

    if (typeof vm?.attachRenderer === 'function') {
        vm.attachRenderer(adapter);
    }
    if (typeof window !== 'undefined') {
        window.__rwStageRenderer = adapter;
    }
    return adapter;
}
