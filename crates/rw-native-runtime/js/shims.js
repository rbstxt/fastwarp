// Minimal browser-shim globals for running TurboWarp's scratch-vm inside embedded V8.
// Licensed under GPL-3.0-only (FastWarp).
(function installNativeShims(g) {
    'use strict';

    g.globalThis = g;
    g.self = g;
    g.window = g;

    // -------------------------------------------------------------------------
    // performance.now()
    // -------------------------------------------------------------------------
    const timeOrigin = Date.now();
    g.performance = {
        timeOrigin,
        now() {
            return g.__rw_now_ms();
        },
        mark() {},
        measure() {},
        clearMarks() {},
        clearMeasures() {},
    };

    // -------------------------------------------------------------------------
    // console
    // -------------------------------------------------------------------------
    function formatArg(v) {
        if (typeof v === 'string') return v;
        if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
        try {
            return JSON.stringify(v);
        } catch {
            return String(v);
        }
    }
    function logAt(level, args) {
        const parts = new Array(args.length);
        for (let i = 0; i < args.length; i++) parts[i] = formatArg(args[i]);
        g.__rw_console(level, parts.join(' '));
    }
    const timersMap = new Map();
    g.console = {
        debug(...args) { logAt(0, args); },
        log(...args) { logAt(1, args); },
        info(...args) { logAt(1, args); },
        warn(...args) { logAt(2, args); },
        error(...args) { logAt(3, args); },
        assert(cond, ...args) {
            if (!cond) logAt(3, ['Assertion failed:', ...args]);
        },
        time(label = 'default') { timersMap.set(label, g.__rw_now_ms()); },
        timeEnd(label = 'default') {
            const start = timersMap.get(label);
            timersMap.delete(label);
            if (start !== undefined) logAt(1, [`${label}: ${(g.__rw_now_ms() - start).toFixed(2)}ms`]);
        },
    };

    // -------------------------------------------------------------------------
    // Timers: setTimeout / setInterval / requestAnimationFrame / queueMicrotask
    // -------------------------------------------------------------------------
    const timerCallbacks = new Map();

    function scheduleTimer(callback, delayMs, args, repeat) {
        if (typeof callback !== 'function') {
            throw new TypeError('Timer callback must be a function');
        }
        const ms = Number.isFinite(Number(delayMs)) ? Math.max(0, Number(delayMs)) : 0;
        const id = g.__rw_set_timer(ms, Boolean(repeat));
        timerCallbacks.set(id, {callback, args, repeat: Boolean(repeat)});
        return id;
    }

    function cancelTimer(id) {
        const num = Number(id);
        if (!Number.isFinite(num)) return;
        timerCallbacks.delete(num);
        g.__rw_clear_timer(num);
    }

    g.__rw_fire_timer = function __rw_fire_timer(id) {
        const entry = timerCallbacks.get(id);
        if (!entry) return;
        if (!entry.repeat) {
            timerCallbacks.delete(id);
        }
        entry.callback.apply(g, entry.args);
    };

    g.setTimeout = function setTimeout(callback, delay = 0, ...args) {
        return scheduleTimer(callback, delay, args, false);
    };
    g.clearTimeout = cancelTimer;
    g.setInterval = function setInterval(callback, delay = 0, ...args) {
        return scheduleTimer(callback, Math.max(1, Number(delay) || 0), args, true);
    };
    g.clearInterval = cancelTimer;
    g.requestAnimationFrame = function requestAnimationFrame(callback) {
        return scheduleTimer(() => callback(g.__rw_now_ms()), 16, [], false);
    };
    g.cancelAnimationFrame = cancelTimer;
    if (typeof g.queueMicrotask !== 'function') {
        g.queueMicrotask = function queueMicrotask(fn) {
            Promise.resolve().then(fn);
        };
    }

    // -------------------------------------------------------------------------
    // TextEncoder / TextDecoder (Rust UTF-8 backed)
    // -------------------------------------------------------------------------
    class TextEncoder {
        get encoding() { return 'utf-8'; }
        encode(input = '') {
            return g.__rw_utf8_encode(String(input));
        }
        encodeInto(source, destination) {
            const encoded = this.encode(source);
            const len = Math.min(encoded.length, destination.length);
            destination.set(encoded.subarray(0, len));
            return {read: source.length, written: len};
        }
    }

    class TextDecoder {
        constructor(label = 'utf-8', options = {}) {
            this.encoding = String(label || 'utf-8').toLowerCase();
            this.fatal = Boolean(options.fatal);
            this.ignoreBOM = Boolean(options.ignoreBOM);
        }
        decode(input) {
            if (input === undefined || input === null) return '';
            let bytes;
            if (input instanceof Uint8Array) {
                bytes = input;
            } else if (ArrayBuffer.isView(input)) {
                bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            } else if (input instanceof ArrayBuffer) {
                bytes = new Uint8Array(input);
            } else {
                throw new TypeError('TextDecoder.decode expects an ArrayBuffer or ArrayBufferView');
            }
            return g.__rw_utf8_decode(bytes);
        }
    }
    g.TextEncoder = TextEncoder;
    g.TextDecoder = TextDecoder;

    // -------------------------------------------------------------------------
    // atob / btoa (Rust base64 backed)
    // -------------------------------------------------------------------------
    g.btoa = function btoa(str) {
        return g.__rw_b64_encode(String(str));
    };
    g.atob = function atob(b64) {
        return g.__rw_b64_decode(String(b64));
    };

    // -------------------------------------------------------------------------
    // crypto.getRandomValues / crypto.randomUUID
    // -------------------------------------------------------------------------
    g.crypto = {
        getRandomValues(typedArray) {
            if (!ArrayBuffer.isView(typedArray)) {
                throw new TypeError('Expected an ArrayBufferView');
            }
            const view = new Uint8Array(
                typedArray.buffer,
                typedArray.byteOffset,
                typedArray.byteLength,
            );
            g.__rw_random_bytes(view);
            return typedArray;
        },
        randomUUID() {
            const bytes = new Uint8Array(16);
            g.__rw_random_bytes(bytes);
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        },
    };

    // -------------------------------------------------------------------------
    // Event / CustomEvent / EventTarget
    // -------------------------------------------------------------------------
    class Event {
        constructor(type, init = {}) {
            this.type = String(type);
            this.bubbles = Boolean(init.bubbles);
            this.cancelable = Boolean(init.cancelable);
            this.defaultPrevented = false;
            this.target = null;
            this.currentTarget = null;
            this.timeStamp = g.__rw_now_ms();
        }
        preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
        stopPropagation() {}
        stopImmediatePropagation() {}
    }

    class CustomEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.detail = init.detail !== undefined ? init.detail : null;
        }
    }

    class EventTarget {
        constructor() {
            this._listeners = new Map();
        }
        addEventListener(type, listener) {
            if (typeof listener !== 'function' && !(listener && typeof listener.handleEvent === 'function')) {
                return;
            }
            let set = this._listeners.get(type);
            if (!set) {
                set = new Set();
                this._listeners.set(type, set);
            }
            set.add(listener);
        }
        removeEventListener(type, listener) {
            const set = this._listeners.get(type);
            if (set) set.delete(listener);
        }
        dispatchEvent(event) {
            const set = this._listeners.get(event.type);
            if (!set) return true;
            event.target = this;
            event.currentTarget = this;
            for (const listener of Array.from(set)) {
                if (typeof listener === 'function') listener.call(this, event);
                else listener.handleEvent(event);
            }
            return !event.defaultPrevented;
        }
    }
    g.Event = Event;
    g.CustomEvent = CustomEvent;
    g.EventTarget = EventTarget;

    // -------------------------------------------------------------------------
    // URL / URLSearchParams
    // -------------------------------------------------------------------------
    class URLSearchParams {
        constructor(init = '') {
            this._pairs = [];
            if (typeof init === 'string') {
                const s = init.startsWith('?') ? init.slice(1) : init;
                if (s.length > 0) {
                    for (const part of s.split('&')) {
                        const eq = part.indexOf('=');
                        if (eq === -1) {
                            this._pairs.push([decodeURIComponent(part.replace(/\+/g, ' ')), '']);
                        } else {
                            this._pairs.push([
                                decodeURIComponent(part.slice(0, eq).replace(/\+/g, ' ')),
                                decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')),
                            ]);
                        }
                    }
                }
            } else if (Array.isArray(init)) {
                for (const pair of init) this._pairs.push([String(pair[0]), String(pair[1])]);
            } else if (init && typeof init === 'object') {
                for (const key of Object.keys(init)) this._pairs.push([key, String(init[key])]);
            }
        }
        append(k, v) { this._pairs.push([String(k), String(v)]); }
        delete(k) { this._pairs = this._pairs.filter(([key]) => key !== String(k)); }
        get(k) {
            const found = this._pairs.find(([key]) => key === String(k));
            return found ? found[1] : null;
        }
        getAll(k) { return this._pairs.filter(([key]) => key === String(k)).map(([, v]) => v); }
        has(k) { return this._pairs.some(([key]) => key === String(k)); }
        set(k, v) {
            this.delete(k);
            this._pairs.push([String(k), String(v)]);
        }
        toString() {
            return this._pairs
                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
                .join('&');
        }
        [Symbol.iterator]() { return this._pairs[Symbol.iterator](); }
    }

    const blobUrls = new Map();
    let nextBlobId = 1;
    class URL {
        constructor(input, base) {
            let raw = String(input);
            if (base !== undefined && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
                const b = new URL(String(base));
                if (raw.startsWith('/')) {
                    raw = `${b.origin}${raw}`;
                } else {
                    const dir = b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
                    raw = `${b.origin}${dir}${raw}`;
                }
            }
            const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
            if (!m) throw new TypeError(`Invalid URL: ${input}`);
            this.protocol = m[1].toLowerCase();
            this.host = m[2] || '';
            const colon = this.host.lastIndexOf(':');
            if (colon !== -1) {
                this.hostname = this.host.slice(0, colon);
                this.port = this.host.slice(colon + 1);
            } else {
                this.hostname = this.host;
                this.port = '';
            }
            this.pathname = m[3] || '/';
            this.search = m[4] || '';
            this.hash = m[5] || '';
            this.searchParams = new URLSearchParams(this.search);
            this.origin = this.host ? `${this.protocol}//${this.host}` : 'null';
        }
        get href() {
            const q = this.searchParams.toString();
            const search = q ? `?${q}` : '';
            const authority = this.host ? `//${this.host}` : '';
            return `${this.protocol}${authority}${this.pathname}${search}${this.hash}`;
        }
        toString() { return this.href; }
        static createObjectURL(blob) {
            const url = `blob:rustwarp/${nextBlobId++}`;
            blobUrls.set(url, blob);
            return url;
        }
        static revokeObjectURL(url) { blobUrls.delete(url); }
    }
    g.URL = URL;
    g.URLSearchParams = URLSearchParams;

    // -------------------------------------------------------------------------
    // Minimal DOM / navigator / location stubs
    // -------------------------------------------------------------------------
    g.navigator = {
        userAgent: 'FastWarp-Native/0.1 (V8)',
        language: 'en-US',
        languages: ['en-US', 'en'],
        hardwareConcurrency: 4,
    };
    g.location = {
        href: 'https://rustwarp.local/',
        origin: 'https://rustwarp.local',
        protocol: 'https:',
        host: 'rustwarp.local',
        hostname: 'rustwarp.local',
        port: '',
        pathname: '/',
        search: '',
        hash: '',
    };

    const docEvents = new EventTarget();
    g.document = {
        hidden: false,
        visibilityState: 'visible',
        documentElement: {lang: 'en', dir: 'ltr', style: {}},
        body: {appendChild() {}, removeChild() {}, style: {}},
        addEventListener: docEvents.addEventListener.bind(docEvents),
        removeEventListener: docEvents.removeEventListener.bind(docEvents),
        dispatchEvent: docEvents.dispatchEvent.bind(docEvents),
        createElement(tag) {
            return {
                tagName: String(tag).toUpperCase(),
                style: {},
                width: 480,
                height: 360,
                getContext() { return null; },
                addEventListener() {},
                removeEventListener() {},
                setAttribute() {},
                getBoundingClientRect() { return {left: 0, top: 0, width: 480, height: 360}; },
            };
        },
        createElementNS(_ns, tag) { return this.createElement(tag); },
    };

    const winEvents = new EventTarget();
    g.addEventListener = winEvents.addEventListener.bind(winEvents);
    g.removeEventListener = winEvents.removeEventListener.bind(winEvents);
    g.dispatchEvent = winEvents.dispatchEvent.bind(winEvents);

    // -------------------------------------------------------------------------
    // Minimal ImageData polyfill (used by scratch-vm video IO and bitmap skins)
    // -------------------------------------------------------------------------
    if (typeof g.ImageData !== 'function') {
        class ImageData {
            constructor(a, b, c) {
                if (typeof a === 'number') {
                    this.width = a | 0;
                    this.height = b | 0;
                    this.data = new Uint8ClampedArray(this.width * this.height * 4);
                } else if (ArrayBuffer.isView(a)) {
                    this.data = a instanceof Uint8ClampedArray
                        ? a
                        : new Uint8ClampedArray(a.buffer, a.byteOffset, a.byteLength);
                    this.width = b | 0;
                    this.height = c !== undefined ? (c | 0) : Math.floor(this.data.length / (4 * Math.max(1, this.width)));
                } else {
                    throw new TypeError('Invalid ImageData constructor arguments');
                }
            }
        }
        g.ImageData = ImageData;
    }

    // -------------------------------------------------------------------------
    // Rust-backed StageRenderer (rw-stage-render via __rw_stage_* V8 callbacks)
    // -------------------------------------------------------------------------
    const FLAT_OP = {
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
    };

    const EFFECT_INDEX = {
        color: 0,
        fisheye: 1,
        whirl: 2,
        pixelate: 3,
        mosaic: 4,
        brightness: 5,
        ghost: 6,
    };

    const GROUP_INDEX = {
        background: 0,
        video: 1,
        pen: 2,
        sprite: 3,
    };

    const EFFECT_NAMES = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];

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

    function parseBitmapArgs(a0, a1, a2, a3, a4, a5) {
        // Direct RGBA overload: (rgbaView, width, height, resolution, centerX, centerY)
        if (ArrayBuffer.isView(a0) && typeof a1 === 'number' && typeof a2 === 'number') {
            const bytes = new Uint8Array(a0.buffer, a0.byteOffset, a0.byteLength);
            const width = a1 >>> 0;
            const height = a2 >>> 0;
            const resolution = typeof a3 === 'number' && a3 > 0 ? (a3 >>> 0) : 1;
            const [hasCenter, cx, cy] = parseRotationCenter(a4, a5);
            return {bytes, width, height, resolution, hasCenter, cx, cy};
        }
        // Standard scratch-render overload: (imageData, costumeResolution, rotationCenter)
        const resolution = typeof a1 === 'number' && a1 > 0 ? (a1 >>> 0) : 1;
        const [hasCenter, cx, cy] = parseRotationCenter(a2, a3);
        if (a0 && ArrayBuffer.isView(a0.data) && typeof a0.width === 'number' && typeof a0.height === 'number') {
            const bytes = new Uint8Array(a0.data.buffer, a0.data.byteOffset, a0.data.byteLength);
            return {bytes, width: a0.width >>> 0, height: a0.height >>> 0, resolution, hasCenter, cx, cy};
        }
        return {bytes: new Uint8Array(4), width: 1, height: 1, resolution, hasCenter, cx, cy};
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

    class RustStageRenderer {
        constructor() {
            this._listeners = new Map();
            this._batchBuf = new Float32Array(256);
            this._batchLen = 0;
            this._offscreenTouching = false;
            this.useHighQualityRender = false;
            this.canvas = {width: 480, height: 360, clientWidth: 480, clientHeight: 360};
            this._allDrawables = Object.create(null);
        }

        get offscreenTouching() {
            return this._offscreenTouching;
        }

        set offscreenTouching(value) {
            this._offscreenTouching = Boolean(value);
            g.__rw_stage_set_offscreen_touching(this._offscreenTouching);
        }

        _ensureBatch(extra) {
            const needed = this._batchLen + extra;
            if (needed <= this._batchBuf.length) return;
            let cap = this._batchBuf.length;
            while (cap < needed) cap *= 2;
            const next = new Float32Array(cap);
            next.set(this._batchBuf.subarray(0, this._batchLen));
            this._batchBuf = next;
        }

        flushBatch() {
            if (this._batchLen === 0) return 0;
            const slice = this._batchBuf.subarray(0, this._batchLen);
            this._batchLen = 0;
            return g.__rw_stage_apply_batch(slice);
        }

        applyBatch(commands) {
            if (commands instanceof Float32Array) {
                this.flushBatch();
                return g.__rw_stage_apply_batch(commands);
            }
            if (!Array.isArray(commands)) return 0;
            for (let i = 0; i < commands.length; i++) {
                const cmd = commands[i];
                if (!cmd) continue;
                switch (cmd.op || cmd.type) {
                case 'position':
                case 'updatePosition':
                    this.updateDrawablePosition(cmd.drawableId, cmd.position);
                    break;
                case 'direction':
                case 'updateDirection':
                    this.updateDrawableDirection(cmd.drawableId, cmd.direction);
                    break;
                case 'scale':
                case 'updateScale':
                    this.updateDrawableScale(cmd.drawableId, cmd.scale);
                    break;
                case 'directionScale':
                case 'updateDirectionScale':
                    this.updateDrawableDirectionScale(cmd.drawableId, cmd.direction, cmd.scale);
                    break;
                case 'effect':
                case 'updateEffect':
                    this.updateDrawableEffect(cmd.drawableId, cmd.effect, cmd.value);
                    break;
                case 'clearEffects':
                    this._ensureBatch(2);
                    this._batchBuf[this._batchLen++] = FLAT_OP.CLEAR_EFFECTS;
                    this._batchBuf[this._batchLen++] = cmd.drawableId;
                    break;
                case 'visible':
                case 'updateVisible':
                    this.updateDrawableVisible(cmd.drawableId, cmd.visible);
                    break;
                case 'skinId':
                case 'updateSkinId':
                    this.updateDrawableSkinId(cmd.drawableId, cmd.skinId);
                    break;
                case 'properties':
                case 'updateProperties':
                    this.updateDrawableProperties(cmd.drawableId, cmd.properties || cmd.props);
                    break;
                case 'order':
                case 'setDrawableOrder':
                    this._ensureBatch(6);
                    this._batchBuf[this._batchLen++] = FLAT_OP.SET_DRAWABLE_ORDER;
                    this._batchBuf[this._batchLen++] = cmd.drawableId;
                    this._batchBuf[this._batchLen++] = cmd.order;
                    this._batchBuf[this._batchLen++] = GROUP_INDEX[cmd.group] ?? 3;
                    this._batchBuf[this._batchLen++] = cmd.isRelative ? 1 : 0;
                    this._batchBuf[this._batchLen++] = cmd.minInGroup !== undefined && cmd.minInGroup !== null ? cmd.minInGroup : -1;
                    break;
                case 'penClear':
                    this.penClear(cmd.penSkinId);
                    break;
                case 'penPoint':
                    this.penPoint(cmd.penSkinId, cmd.attrs, cmd.x, cmd.y);
                    break;
                case 'penLine':
                    this.penLine(cmd.penSkinId, cmd.attrs, cmd.x0, cmd.y0, cmd.x1, cmd.y1);
                    break;
                case 'penStamp':
                    this.penStamp(cmd.penSkinId, cmd.drawableId);
                    break;
                default:
                    break;
                }
            }
            return this.flushBatch();
        }

        on(event, fn) {
            let set = this._listeners.get(event);
            if (!set) { set = new Set(); this._listeners.set(event, set); }
            set.add(fn);
        }
        off(event, fn) { this._listeners.get(event)?.delete(fn); }
        emit(event, ...args) {
            const set = this._listeners.get(event);
            if (!set) return;
            for (const fn of set) fn(...args);
        }

        setLayerGroupOrdering(groupOrdering) {
            this.flushBatch();
            if (Array.isArray(groupOrdering)) {
                g.__rw_stage_set_layer_group_ordering(groupOrdering);
            }
        }
        setPrivateSkinAccess(allow) {
            g.__rw_stage_set_private_skin_access(Boolean(allow));
        }
        setUseHighQualityRender(enabled) {
            this.useHighQualityRender = Boolean(enabled);
            g.__rw_stage_set_use_high_quality_render(this.useHighQualityRender);
            this.emit('UseHighQualityRenderChanged', this.useHighQualityRender);
        }
        setBackgroundColor(r, gCol, b, a = 1) {
            g.__rw_stage_set_background_color(r, gCol, b, a);
        }
        setStageSize(xLeft, xRight, yBottom, yTop) {
            this.flushBatch();
            g.__rw_stage_set_stage_size(xLeft, xRight, yBottom, yTop);
            const w = Math.abs(xRight - xLeft);
            const h = Math.abs(yTop - yBottom);
            this.canvas.width = w;
            this.canvas.height = h;
            this.canvas.clientWidth = w;
            this.canvas.clientHeight = h;
        }
        getNativeSize() {
            return g.__rw_stage_get_native_size();
        }
        resize(w, h) {
            this.canvas.width = w;
            this.canvas.height = h;
            this.canvas.clientWidth = w;
            this.canvas.clientHeight = h;
        }
        draw() {
            this.flushBatch();
            g.__rw_stage_draw();
        }

        // Lifecycle
        createDrawable(group) {
            this.flushBatch();
            const id = g.__rw_stage_create_drawable(String(group || 'sprite'));
            if (id >= 0) {
                this._allDrawables[id] = {id, group: String(group || 'sprite')};
            }
            return id;
        }
        destroyDrawable(id, group) {
            this.flushBatch();
            const gName = group || this._allDrawables[id]?.group || 'sprite';
            delete this._allDrawables[id];
            return g.__rw_stage_destroy_drawable(id, gName);
        }
        markDrawableAsNoninteractive(id) {
            g.__rw_stage_mark_drawable_noninteractive(id);
        }
        updateDrawableOrder(id, order, group, optIsRelative, optMin) {
            return this.setDrawableOrder(id, order, group, optIsRelative, optMin);
        }
        setDrawableOrder(id, order, group, optIsRelative = false, optMin = -1) {
            this.flushBatch();
            const minVal = optMin === undefined || optMin === null ? -1 : Number(optMin);
            return g.__rw_stage_set_drawable_order(
                id,
                Number(order),
                String(group || this._allDrawables[id]?.group || 'sprite'),
                Boolean(optIsRelative),
                minVal,
            );
        }
        getDrawableOrder(id) {
            this.flushBatch();
            return g.__rw_stage_get_drawable_order(id);
        }

        // Properties (queued into flat Float32Array batch)
        updateDrawableSkinId(id, skinId) {
            if (skinId === null || skinId === undefined) return;
            this._ensureBatch(3);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_SKIN_ID;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = skinId;
        }
        updateDrawablePosition(id, position) {
            if (!position) return;
            this._ensureBatch(4);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_POSITION;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = Number(position[0]) || 0;
            this._batchBuf[this._batchLen++] = Number(position[1]) || 0;
        }
        updateDrawableDirection(id, direction) {
            this._ensureBatch(3);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_DIRECTION;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = Number(direction);
        }
        updateDrawableScale(id, scale) {
            if (!scale) return;
            this._ensureBatch(4);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_SCALE;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = Number(scale[0]);
            this._batchBuf[this._batchLen++] = Number(scale[1]);
        }
        updateDrawableDirectionScale(id, direction, scale) {
            if (!scale) return;
            this._ensureBatch(5);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_DIRECTION_SCALE;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = Number(direction);
            this._batchBuf[this._batchLen++] = Number(scale[0]);
            this._batchBuf[this._batchLen++] = Number(scale[1]);
        }
        updateDrawableVisible(id, visible) {
            this._ensureBatch(3);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_VISIBLE;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = visible ? 1 : 0;
        }
        updateDrawableEffect(id, effectName, value) {
            const idx = EFFECT_INDEX[String(effectName).toLowerCase()];
            if (idx === undefined) return;
            this._ensureBatch(4);
            this._batchBuf[this._batchLen++] = FLAT_OP.UPDATE_EFFECT;
            this._batchBuf[this._batchLen++] = id;
            this._batchBuf[this._batchLen++] = idx;
            this._batchBuf[this._batchLen++] = Number(value) || 0;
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

        // Skins
        createSVGSkin(svgString, centerOrX, optCenterY) {
            const [hasCenter, cx, cy] = parseRotationCenter(centerOrX, optCenterY);
            return g.__rw_stage_create_svg_skin(String(svgString), hasCenter, cx, cy);
        }
        updateSVGSkin(skinId, svgString, centerOrX, optCenterY) {
            this.flushBatch();
            const [hasCenter, cx, cy] = parseRotationCenter(centerOrX, optCenterY);
            g.__rw_stage_update_svg_skin(skinId, String(svgString), hasCenter, cx, cy);
        }
        createBitmapSkin(a0, a1, a2, a3, a4, a5) {
            const p = parseBitmapArgs(a0, a1, a2, a3, a4, a5);
            return g.__rw_stage_create_bitmap_skin(
                p.bytes, p.width, p.height, p.resolution, p.hasCenter, p.cx, p.cy,
            );
        }
        updateBitmapSkin(skinId, a0, a1, a2, a3, a4, a5) {
            this.flushBatch();
            const p = parseBitmapArgs(a0, a1, a2, a3, a4, a5);
            g.__rw_stage_update_bitmap_skin(
                skinId, p.bytes, p.width, p.height, p.resolution, p.hasCenter, p.cx, p.cy,
            );
        }
        createTextSkin(type, text, pointsLeft) {
            return g.__rw_stage_text_skin(null, type, text, pointsLeft);
        }
        updateTextSkin(id, type, text, pointsLeft) {
            this.flushBatch();
            g.__rw_stage_text_skin(id, type, text, pointsLeft);
        }
        createPenSkin() {
            return g.__rw_stage_create_pen_skin();
        }
        destroySkin(id) {
            this.flushBatch();
            g.__rw_stage_destroy_skin(id);
        }
        markSkinAsPrivate(id) {
            g.__rw_stage_mark_skin_private(id);
        }
        getSkinSize(id) {
            return g.__rw_stage_get_skin_size(id);
        }
        getCurrentSkinSize(drawableId) {
            this.flushBatch();
            return g.__rw_stage_get_current_skin_size(drawableId);
        }
        getSkinRotationCenter(id) {
            return g.__rw_stage_get_skin_rotation_center(id);
        }
        // True when the skin's silhouette is entirely transparent (a costume that failed to
        // rasterize). Used by the native verification harness.
        skinIsBlank(id) {
            return g.__rw_stage_skin_is_blank(id);
        }

        // Pen operations (queued in order with sprite transforms!)
        penClear(penSkinId) {
            this._ensureBatch(2);
            this._batchBuf[this._batchLen++] = FLAT_OP.PEN_CLEAR;
            this._batchBuf[this._batchLen++] = penSkinId;
        }
        penPoint(penSkinId, attrs, x, y) {
            const [r, gr, b, a, diameter] = parsePenAttrs(attrs);
            this._ensureBatch(9);
            this._batchBuf[this._batchLen++] = FLAT_OP.PEN_POINT;
            this._batchBuf[this._batchLen++] = penSkinId;
            this._batchBuf[this._batchLen++] = r;
            this._batchBuf[this._batchLen++] = gr;
            this._batchBuf[this._batchLen++] = b;
            this._batchBuf[this._batchLen++] = a;
            this._batchBuf[this._batchLen++] = diameter;
            this._batchBuf[this._batchLen++] = Number(x) || 0;
            this._batchBuf[this._batchLen++] = Number(y) || 0;
        }
        penLine(penSkinId, attrs, x0, y0, x1, y1) {
            const [r, gr, b, a, diameter] = parsePenAttrs(attrs);
            this._ensureBatch(11);
            this._batchBuf[this._batchLen++] = FLAT_OP.PEN_LINE;
            this._batchBuf[this._batchLen++] = penSkinId;
            this._batchBuf[this._batchLen++] = r;
            this._batchBuf[this._batchLen++] = gr;
            this._batchBuf[this._batchLen++] = b;
            this._batchBuf[this._batchLen++] = a;
            this._batchBuf[this._batchLen++] = diameter;
            this._batchBuf[this._batchLen++] = Number(x0) || 0;
            this._batchBuf[this._batchLen++] = Number(y0) || 0;
            this._batchBuf[this._batchLen++] = Number(x1) || 0;
            this._batchBuf[this._batchLen++] = Number(y1) || 0;
        }
        penStamp(penSkinId, drawableId) {
            this._ensureBatch(3);
            this._batchBuf[this._batchLen++] = FLAT_OP.PEN_STAMP;
            this._batchBuf[this._batchLen++] = penSkinId;
            this._batchBuf[this._batchLen++] = drawableId;
        }

        // Synchronous Queries (always flush pending batch first)
        getBounds(id) {
            this.flushBatch();
            return g.__rw_stage_get_bounds(id);
        }
        getBoundsForBubble(id) {
            this.flushBatch();
            return g.__rw_stage_get_bounds_for_bubble(id);
        }
        getTightBoundingBox(id) {
            return this.getBounds(id);
        }
        getFencedPositionOfDrawable(id, position) {
            this.flushBatch();
            const x = Array.isArray(position) ? Number(position[0]) : 0;
            const y = Array.isArray(position) ? Number(position[1]) : 0;
            return g.__rw_stage_get_fenced_position(id, x, y);
        }
        getFencePosition(id, position) {
            return this.getFencedPositionOfDrawable(id, position);
        }
        isTouchingDrawables(id, candidateIds) {
            this.flushBatch();
            return g.__rw_stage_is_touching_drawables(id, candidateIds ?? null);
        }
        isTouchingColor(id, rgb, optMaskRgb) {
            this.flushBatch();
            const r = rgb ? (Number(rgb[0]) || 0) : 0;
            const gr = rgb ? (Number(rgb[1]) || 0) : 0;
            const b = rgb ? (Number(rgb[2]) || 0) : 0;
            const hasMask = Array.isArray(optMaskRgb) && optMaskRgb.length >= 3;
            const mr = hasMask ? (Number(optMaskRgb[0]) || 0) : 0;
            const mg = hasMask ? (Number(optMaskRgb[1]) || 0) : 0;
            const mb = hasMask ? (Number(optMaskRgb[2]) || 0) : 0;
            return g.__rw_stage_is_touching_color(id, r, gr, b, hasMask, mr, mg, mb);
        }
        colorTouchingColor(id, rgb, maskRgb) {
            return this.isTouchingColor(id, rgb, maskRgb);
        }
        drawableTouching(id, centerX, centerY, touchWidth = 1, touchHeight = 1) {
            this.flushBatch();
            const cw = this.canvas.clientWidth || this.canvas.width || 480;
            const ch = this.canvas.clientHeight || this.canvas.height || 360;
            return g.__rw_stage_drawable_touching(id, cw, ch, centerX, centerY, touchWidth, touchHeight);
        }
        pick(centerX, centerY, touchWidth = 1, touchHeight = 1, candidateIds = null) {
            this.flushBatch();
            const cw = this.canvas.clientWidth || this.canvas.width || 480;
            const ch = this.canvas.clientHeight || this.canvas.height || 360;
            return g.__rw_stage_pick(cw, ch, centerX, centerY, touchWidth, touchHeight, candidateIds ?? null);
        }
    }

    // -------------------------------------------------------------------------
    // scratch-audio SoundBank.js:112-168. Each sound has one player shared by
    // the original sprite and its clones, and only its current owner can stop it.
    class NativeSoundPlayer {
        constructor(engine, id, buffer) {
            this.engine = engine;
            this.id = id;
            this.buffer = buffer;
            this.voiceId = null;
            this.targetId = null;
            this.completion = Promise.resolve();
        }
        play(targetId) {
            this.stop();
            this.targetId = targetId;
            this.voiceId = g.__rw_audio_play_sound(this.id, targetId);
            this.completion = this.engine.waitForVoice(this.voiceId, targetId);
        }
        stop() { this.engine.stopVoice(this.voiceId); }
        finished() { return this.completion; }
    }

    class NativeSoundBank {
        constructor(engine) {
            this.engine = engine;
            this.players = new Map();
        }
        addSoundPlayer(player) { this.players.set(player.id, player); }
        getSoundPlayer(id) { return this.players.get(id) || null; }
        removeSoundPlayer(id) {
            const player = this.players.get(id);
            if (!player) return;
            player.stop();
            this.players.delete(id);
            g.__rw_audio_unload_sound(id);
        }
        playSound(target, id) {
            const player = this.getSoundPlayer(id);
            if (!player) return Promise.resolve();
            this.setEffects(target);
            player.play(target.id);
            return player.finished();
        }
        stop(target, id) {
            const player = this.getSoundPlayer(id);
            if (player?.targetId === target.id) player.stop();
        }
        stopAllSounds(target) {
            if (target) {
                this.engine.stopTargetSounds(target.id);
            } else {
                for (const player of this.players.values()) player.stop();
            }
        }
        dispose() {
            for (const id of this.players.keys()) this.removeSoundPlayer(id);
        }
        setEffects(target) {
            const {pitch = 0, pan = 0} = target.soundEffects ?? {};
            g.__rw_audio_set_target_volume(target.id, target.volume);
            if (pitch === 0 && pan === 0) {
                g.__rw_audio_clear_target_effects(target.id);
            } else {
                g.__rw_audio_set_target_effect(target.id, 'pitch', pitch);
                g.__rw_audio_set_target_effect(target.id, 'pan', pan);
            }
        }
    }

    class NativeAudioEngine {
        constructor() {
            this.nextSoundId = 0;
            this.voices = new Map();
            this.pollTimer = null;
        }
        createBank() { return new NativeSoundBank(this); }
        async decodeSoundPlayer(sound) {
            const id = `sound-${++this.nextSoundId}`;
            const data = sound.data instanceof Uint8Array ? sound.data : new Uint8Array(sound.data?.buffer);
            const [sampleRate, numberOfChannels, length, duration] =
                g.__rw_audio_decode_sound(id, data, sound.dataFormat ?? '');
            return new NativeSoundPlayer(this, id, {sampleRate, numberOfChannels, length, duration});
        }
        waitForVoice(id, targetId) {
            if (id == null || !g.__rw_audio_is_voice_playing(id)) return Promise.resolve();
            return new Promise(resolve => {
                this.voices.set(id, {targetId, resolve});
                if (this.pollTimer === null) {
                    this.pollTimer = setInterval(() => this.pollVoices(), 16);
                }
            });
        }
        completeVoice(id) {
            const voice = this.voices.get(id);
            if (voice) {
                this.voices.delete(id);
                voice.resolve();
            }
            if (this.voices.size === 0 && this.pollTimer !== null) {
                clearInterval(this.pollTimer);
                this.pollTimer = null;
            }
        }
        pollVoices() {
            for (const id of this.voices.keys()) {
                if (!g.__rw_audio_is_voice_playing(id)) this.completeVoice(id);
            }
        }
        stopVoice(id) {
            if (id == null || !this.voices.has(id)) return;
            g.__rw_audio_stop_voice(id);
            this.completeVoice(id);
        }
        stopTargetSounds(targetId) {
            g.__rw_audio_stop_target_sounds(targetId);
            for (const [id, voice] of this.voices) {
                if (voice.targetId === targetId) this.completeVoice(id);
            }
        }
        stopAllSounds() {
            g.__rw_audio_stop_all_sounds();
            for (const id of this.voices.keys()) this.completeVoice(id);
        }
        getLoudness() { return g.__rw_audio_get_loudness(); }
    }

    // The scratch-vm costume loader passes a Blob with one encoded asset to
    // createImageBitmap. The returned image carries straight-alpha RGBA.
    g.Blob = class NativeBlob {
        constructor(parts) {
            this.parts = parts;
        }
    };

    function unpackBitmap(decoded) {
        if (!decoded) throw new Error('Could not decode or resize bitmap costume');
        const [width, height, data] = decoded;
        return new ImageData(data, width, height);
    }

    g.createImageBitmap = async blob => {
        const [part] = blob.parts;
        const bytes = ArrayBuffer.isView(part) ? part : new Uint8Array(part);
        return unpackBitmap(g.__rw_decode_bitmap(bytes));
    };

    // The VM calls toDataURL on a resized canvas to replace a 1x bitmap asset.
    class NativeBitmapCanvas {
        constructor(image) {
            Object.assign(this, image);
        }
        toDataURL() {
            const url = g.__rw_encode_png_data_url(this.data, this.width, this.height);
            if (!url) throw new Error('Could not encode bitmap costume as PNG');
            return url;
        }
    }
    g.HTMLCanvasElement = NativeBitmapCanvas;

    class HeadlessBitmapAdapter {
        resize(image, width, height) {
            const resized = unpackBitmap(g.__rw_resize_bitmap(image.data, image.width, image.height, width, height));
            return new NativeBitmapCanvas({width, height, data: resized.data});
        }
        convertDataURIToBinary(dataUrl) {
            const bytes = g.__rw_decode_data_url(dataUrl);
            if (!bytes) throw new Error('Could not decode bitmap data URL');
            return bytes;
        }
    }

    g.__rw_RustStageRenderer = RustStageRenderer;
    g.__rw_HeadlessRenderer = RustStageRenderer;
    g.__rw_NativeAudioEngine = NativeAudioEngine;
    g.__rw_HeadlessBitmapAdapter = HeadlessBitmapAdapter;
})(globalThis);
