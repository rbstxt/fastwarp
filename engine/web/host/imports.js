//# allFunctionsCalledOnLoad
// Implementations of every h.* host import used by compiled projects.

import {systemClock} from './runtime.js';

const wrapClamp = (n, min, max) => {
    const range = max - min + 1;
    return min + ((((n - min) % range) + range) % range);
};
const TEXT = -6n; // the top 16 bits of a text, 0xFFFA, as the signed number wasm passes
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const KEY_NAMES = new Set(['any', 'space', 'left arrow', 'up arrow', 'right arrow', 'down arrow', 'enter', 'backspace', 'delete', 'shift', 'caps lock', 'scroll lock', 'control', 'escape', 'insert', 'home', 'end', 'page up', 'page down']);
const keyArgToScratch = value => {
    if (typeof value === 'number') {
        if (value >= 48 && value <= 90) return String.fromCharCode(value);
        switch (value) {
        case 32: return 'space';
        case 37: return 'left arrow';
        case 38: return 'up arrow';
        case 39: return 'right arrow';
        case 40: return 'down arrow';
        }
    }
    value = String(value);
    if (value.length > 1 && KEY_NAMES.has(value)) return value;
    if (value.length > 1) value = value[0];
    if (value === ' ') return 'space';
    if (value === '\r') return 'enter';
    if (value === '\u001b') return 'escape';
    return value.toUpperCase();
};

// Days since 2000 by the clock itself. Loops that last for a while ask for them at every turn, and compiled code
// reaches a builtin like Date.now faster than a function around it: this is () => (Date.now() - 946684800000) / 86400000.
const systemDays = () => {
    const section = (id, ...bytes) => [id, bytes.length, ...bytes];
    const number = value => [0x44, ...new Uint8Array(new Float64Array([value]).buffer)];
    const code = [0, 0x10, 0, ...number(946684800000), 0xa1, ...number(86400000), 0xa3, 0x0b];
    const module = new WebAssembly.Module(new Uint8Array([
        0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...section(1, 1, 0x60, 0, 1, 0x7c), ...section(2, 1, 1, 0x64, 1, 0x6e, 0, 0), ...section(3, 1, 0),
        ...section(7, 1, 1, 0x64, 0, 1), ...section(10, 1, code.length, ...code)
    ]));
    return new WebAssembly.Instance(module, {d: {n: Date.now}}).exports.d;
};

export function createHostImports (runtime) {
    const V = runtime.values;
    const rt = runtime.rt;
    const env = runtime.env;
    const js = bits => V.bitsToJS(bits);
    // Texts written in the project stay where they are, unlike those made while it runs.
    const written = new Map();
    let lastBits = 0n, lastText = '0';
    const str = bits => {
        if (bits === lastBits) return lastText;
        if ((bits >> 48n) !== TEXT) return String(js(bits));
        const ptr = Number(bits & 0xffffffffn), known = written.get(ptr);
        if (known !== undefined) {
            lastBits = bits;
            return lastText = known;
        }
        const text = V.readString(ptr);
        if (ptr >= runtime.image.from && ptr < runtime.image.to) written.set(ptr, text);
        return text;
    };
    const target = ptr => runtime.targetFromPtr(ptr | 0);
    const unheard = []; // the scripts that a message without receivers starts
    // Volume and sound effect blocks return Promise.resolve() in scratch-vm, which costs one
    // frame. Without the misc limits they only ask for a redraw.
    const nextFrame = () => {
        if (runtime.miscLimits) return runtime.allocateHandle({sleepUntil: -Infinity});
        runtime.requestRedraw();
        return 0;
    };
    const findSoundIndex = (targetObject, name) => {
        const sounds = targetObject.getSounds();
        if (!sounds.length) return -1;
        for (let i = 0; i < sounds.length; i++) if (sounds[i].name === name) return i;
        const oneIndexed = parseInt(name, 10);
        if (!Number.isNaN(oneIndexed)) return wrapClamp(oneIndexed - 1, 0, sounds.length - 1);
        return -1;
    };

    return {
        now: () => runtime.warpNow(),
        // Procedures whose results may be kept are timed with this, now and then.
        clock: env.perfNow || (() => performance.now()),
        days: env.now === systemClock ? systemDays() : () => (env.now() - 946684800000) / 86400000,
        // The builtins themselves, not wrappers: V8 then compiles these calls directly.
        sin: Math.sin, cos: Math.cos, asin: Math.asin, acos: Math.acos, atan: Math.atan,
        ln: Math.log, log10: Math.log10, exp: Math.exp, pow: Math.pow,
        // scratch-vm MathUtil.tan: reduce the angle, special-case the asymptotes,
        // and leave the exact parseFloat(...toFixed(10)) rounding to the caller.
        tan: angle => {
            angle %= 360;
            switch (angle) {
            case -270: case 90: return Infinity;
            case -90: case 270: return -Infinity;
            }
            return Math.tan((Math.PI * angle) / 180);
        },
        random: () => runtime.random(),

        key: value => runtime.input.isKeyDown(keyArgToScratch(js(value))) ? 1 : 0,

        broadcast: (ptr, value, wait) => {
            const name = str(value);
            if ((value >> 48n) === TEXT) {
                const at = Number(value & 0xffffffffn);
                if (at >= runtime.image.from && at < runtime.image.to) runtime.scheduler.know(value, runtime.planFor('broadcast', name) || unheard);
            }
            const started = runtime.startHats('broadcast', name, null, !wait);
            return wait ? runtime.scheduler.waitFor(started) : 0;
        },
        // Only for what the host itself has to look at; compiled code sees to threads.
        busy: handle => runtime.handleBusy(handle | 0),

        ask: (ptr, value) => {
            const t = target(ptr);
            if (!t) return 0;
            const ask = runtime.enqueueAsk(t, str(value));
            return runtime.allocateHandle({ask});
        },

        clone: (ptr, value) => {
            const name = str(value);
            const cloneSource = name === '_myself_' ? target(ptr) : runtime.getSpriteTargetByName(name);
            if (cloneSource) cloneSource.makeClone();
        },
        clone_myself: ptr => {
            const self = target(ptr);
            if (self) self.makeClone();
        },
        clone_at: index => {
            runtime.syncClones();
            const source = runtime.originalTargets[index | 0];
            if (source) source.makeClone();
        },
        delete_clone: ptr => {
            runtime.syncClones();
            const place = runtime.scheduler.activePlace;
            const t = place && place.target && place.target.ptr === (ptr >>> 0) ? place.target : target(ptr);
            if (!t || t.disposed || t.isOriginal) return 0;
            runtime.disposeTarget(t, place);
            // A script that has restarted itself is no longer among those that end here: it goes on until it waits.
            return place && !place.inThreads ? 0 : 1;
        },
        stop_others: ptr => {
            const t = target(ptr);
            if (t) runtime.stopForTarget(t, runtime.scheduler.activePlace);
        },
        stop_all: () => runtime.stopAll(true),

        touching: (ptr, value) => runtime.touchingObject(target(ptr), str(value)) ? 1 : 0,
        // For both color questions: rt_saw has noted which color is asked for.
        touching_color: ptr => {
            const {renderer} = runtime;
            if (!renderer || !renderer.touchingColor) return 0;
            runtime.syncClones();
            runtime.flushPenForReadback();
            return renderer.touchingColor(runtime.memory, runtime.cmdPtr, ptr >>> 0, runtime.targetPointersBackToFront()) ? 1 : 0;
        },

        distance: (ptr, value) => {
            const t = target(ptr);
            if (!t || t.isStage) return 10000;
            const name = str(value);
            let x, y;
            if (name === '_mouse_') {
                x = runtime.input.mouseX;
                y = runtime.input.mouseY;
            } else {
                const other = runtime.getSpriteTargetByName(name);
                if (!other) return 10000;
                x = other.x;
                y = other.y;
            }
            const dx = t.x - x, dy = t.y - y;
            return Math.sqrt(dx * dx + dy * dy);
        },

        goto: (ptr, value) => {
            const t = target(ptr);
            if (!t) return;
            const place = runtime.placeOf(str(value));
            if (place) rt.rt_goto(t.ptr, place[0], place[1]);
        },

        towards: (ptr, value) => {
            const t = target(ptr);
            if (!t) return;
            const name = str(value);
            if (name === '_random_') {
                rt.rt_dir(t.ptr, Math.round(runtime.random() * 360) - 180);
                return;
            }
            let x, y;
            if (name === '_mouse_') {
                x = runtime.input.mouseX;
                y = runtime.input.mouseY;
            } else {
                const other = runtime.getSpriteTargetByName(name);
                if (!other) return;
                x = other.x;
                y = other.y;
            }
            const dx = x - t.x, dy = y - t.y;
            rt.rt_dir(t.ptr, 90 - Math.atan2(dy, dx) * 180 / Math.PI);
        },

        backdrop: (ptr, value, wait) => {
            const stage = runtime.getTargetForStage();
            if (!stage) return 0;
            const requested = js(value);
            if (typeof requested === 'string' && stage.getCostumeIndexByName(requested) === -1) {
                const count = stage.getCostumes().length;
                if (requested === 'next backdrop') {
                    rt.rt_costume_index(stage.ptr, stage.costumeIndex + 1);
                } else if (requested === 'previous backdrop') {
                    rt.rt_costume_index(stage.ptr, stage.costumeIndex - 1);
                } else if (requested === 'random backdrop' && count > 1) {
                    let index = Math.floor(runtime.random() * (count - 1));
                    if (index >= stage.costumeIndex) index++;
                    rt.rt_costume_index(stage.ptr, index);
                } else if (requested !== 'next costume' && requested !== 'previous costume') { // names for sprites only
                    rt.rt_costume(stage.ptr, value);
                }
            } else {
                rt.rt_costume(stage.ptr, value);
            }
            const costume = stage.currentCostume || {};
            const started = runtime.startHats('backdrop', costume.name || '', null, !wait);
            return wait ? runtime.scheduler.waitFor(started) : 0;
        },

        sound: (ptr, value, wait) => {
            const t = target(ptr);
            if (!t || !runtime.audio) return 0;
            const index = findSoundIndex(t, js(value));
            if (index < 0) return 0;
            const player = runtime.audio.play(t, t.infoIndex, index);
            if (!player) return 0;
            player.waiting = !!wait;
            return wait ? runtime.allocateHandle({player}) : 0;
        },
        sound_stop: () => {
            if (runtime.audio) runtime.audio.stopAll();
        },
        sound_effect: (ptr, which, value, change) => {
            const t = target(ptr);
            if (!t) return 0;
            const name = (which | 0) === 0 ? 'pitch' : 'pan';
            const effects = t.ownSoundEffects();
            let next = +value + (change ? effects[name] : 0);
            const limits = runtime.miscLimits ?
                (name === 'pitch' ? [-360, 360] : [-100, 100]) :
                (name === 'pitch' ? [-1000, 1000] : [-100, 100]);
            effects[name] = clamp(next, limits[0], limits[1]);
            if (runtime.audio) runtime.audio.updateTarget(t);
            return nextFrame();
        },
        sound_effects_clear: ptr => {
            const t = target(ptr);
            if (t && runtime.audio) runtime.audio.clearEffects(t);
        },
        volume: (ptr, value, change) => {
            const t = target(ptr);
            if (!t) return 0;
            const next = clamp((change ? t.volume : 0) + +value, 0, 100);
            t.setVolume(next);
            if (runtime.audio) runtime.audio.updateTarget(t);
            return nextFrame();
        },

        of: (objectValue, propertyValue, ptr) => {
            const objectName = str(objectValue);
            const property = str(propertyValue);
            const object = objectName === '_stage_' ? runtime.getTargetForStage() : runtime.getSpriteTargetByName(objectName);
            const self = target(ptr);
            let result = 0;
            if (object) {
                if (object.isStage) {
                    if (property === 'background #' || property === 'backdrop #') result = object.costumeIndex + 1;
                    else if (property === 'backdrop name') result = object.currentCostume.name || '';
                    else if (property === 'volume') result = object.volume;
                    else {
                        const variable = object.variableByName(property);
                        if (variable) result = object.readVariable(variable);
                    }
                } else {
                    if (property === 'x position') result = object.x;
                    else if (property === 'y position') result = object.y;
                    else if (property === 'direction') result = object.direction;
                    else if (property === 'costume #') result = object.costumeIndex + 1;
                    else if (property === 'costume name') result = object.currentCostume.name || '';
                    else if (property === 'size') result = object.size;
                    else if (property === 'volume') result = object.volume;
                    else {
                        const variable = object.variableByName(property);
                        if (variable) result = object.readVariable(variable);
                    }
                }
            } else if (self) {
                result = 0;
            }
            return V.jsToBits(result);
        },

        layer: (ptr, mode, amount) => runtime.layer(target(ptr), mode | 0, +amount),
        monitor: (ptr, idValue, visible) => {
            if (runtime.monitors && runtime.monitors.setVisible) runtime.monitors.setVisible(str(idValue), !!visible);
        },
        say: (ptr, value, think) => {
            const t = target(ptr);
            if (!t) return;
            const raw = js(value);
            let text = raw;
            if (typeof raw === 'number' && Math.abs(raw) >= 0.01 && raw % 1 !== 0) text = raw.toFixed(2);
            runtime.say(t, String(text).substr(0, 330), !!think);
        },
        drag: (ptr, draggable) => {
            const t = target(ptr);
            if (t) t.setDraggable(!!draggable);
        },
        current: which => {
            const date = new Date();
            switch (which | 0) {
            case 0: return date.getFullYear();
            case 1: return date.getMonth() + 1;
            case 2: return date.getDate();
            case 3: return date.getDay() + 1;
            case 4: return date.getHours();
            case 5: return date.getMinutes();
            case 6: return date.getSeconds();
            }
            return 0;
        },
        timer_reset: () => runtime.resetProjectTimer(),
        // Only "say for 2 seconds" and its like sleep, right after they said it.
        sleep: seconds => {
            const sleepUntil = runtime.dateNow() + Math.max(0, +seconds * 1000), thread = runtime.scheduler.activeThread;
            if (thread) runtime.unsayAt(thread.target, sleepUntil);
            return runtime.allocateHandle({sleepUntil});
        },
        unsay: () => {}, // unsayAt has seen to it
        last_key: () => V.allocateString(runtime.input.lastKeyPressed || ''),
        loudness: () => runtime.audio ? runtime.audio.getLoudness() : -1,
        online: () => runtime.env.online() ? 1 : 0,
        user_id: () => runtime.rt.rt_undefined ? runtime.rt.rt_undefined() : V.allocateString('undefined'),
        ext: (ptr, kind, a, b) => runtime.extensions.value(ptr, kind, a, b),
        ext_do: (ptr, kind, a, b) => runtime.extensions.run(ptr, kind, a, b)
    };
}

export default createHostImports;
