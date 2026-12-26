//# allFunctionsCalledOnLoad
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// The blocks of Scratch's extensions, ported from TurboWarp/scratch-vm (src/extensions). Their
// numbers are given out in engine/compiler/front.blood.
/* global BW_MUSIC */

import {TargetOffset, LEGACY_PEN_MARK} from './targets.js';

const packSource = () => {
    const packed = typeof BW_MUSIC === 'object' && BW_MUSIC;
    if (typeof BW_MUSIC === 'string') return BW_MUSIC;
    if (packed && typeof packed.load === 'function') return packed.load();
    return '/web/host/music.pack';
};
const MOST_SOUNDS = 30;
const SPEECH = 'https://synthesis-service.scratch.mit.edu/synth';
const SPEECH_TIME = 10000;
const VOICES = {ALTO: ['female', 1], TENOR: ['male', 1], SQUEAK: ['female', 1.19], GIANT: ['male', 0.84], KITTEN: ['female', 1.41]};
// Language, what the service calls it, and whether it knows only one voice there.
const LANGUAGES = {
    ar: ['arb', 1], 'zh-cn': ['cmn-CN', 1], da: ['da-DK'], nl: ['nl-NL'], en: ['en-US'], fr: ['fr-FR'], de: ['de-DE'], hi: ['hi-IN', 1],
    is: ['is-IS'], it: ['it-IT'], ja: ['ja-JP'], ko: ['ko-KR', 1], nb: ['nb-NO', 1], pl: ['pl-PL'], 'pt-br': ['pt-BR'], pt: ['pt-PT'],
    ro: ['ro-RO', 1], ru: ['ru-RU'], es: ['es-ES'], 'es-419': ['es-US'], sv: ['sv-SE', 1], tr: ['tr-TR', 1], cy: ['cy-GB', 1]
};

// The debugger's blocks, and how many lines of theirs the console gets per frame. A project that prints in a loop
// would freeze the page otherwise: until something is drawn, a loop goes round as often as fits in a frame.
const LOG = 48;
const LEVELS = ['log', 'warn', 'error'];
const MOST_LINES = 100;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wrap = (v, count) => v - (Math.floor(v / count) * count);
const mix = (a, b, share) => a.map((x, i) => ((1 - share) * x) + (share * b[i]));

// As scratch-vm's util/color.js does it.
const pureHue = degrees => {
    const h = ((degrees % 360) + 360) % 360, i = Math.floor(h / 60), f = (h / 60) - i, q = 1 - f, t = 1 - (1 - f);
    return [[1, t, 0], [q, 1, 0], [0, 1, t], [0, q, 1], [t, 0, 1], [1, 0, q]][i].map(x => Math.floor(x * 255));
};
const toHsv = ([r, g, b]) => {
    r /= 255; g /= 255; b /= 255;
    const low = Math.min(r, g, b), high = Math.max(r, g, b);
    if (low === high) return [0, 0, high];
    const f = r === low ? g - b : g === low ? b - r : r - g, i = r === low ? 3 : g === low ? 5 : 1;
    return [((i - (f / (high - low))) * 60) % 360, (high - low) / high, high];
};

export class Extensions {
    constructor (runtime) {
        this.runtime = runtime;
        const stage = (runtime.info.targets || []).find(target => target.isStage);
        this.tempo = stage && Number.isFinite(+stage.tempo) ? +stage.tempo : 60;
        this.language = null;
        this.glideTo = null;
        this.pack = null;
        this.decoded = new Map();
        this.sounding = 0;
        this.counter = 0;
        this.lines = 0;
    }

    get audio () {
        const {audio} = this.runtime;
        return audio && !audio.headless ? audio : null;
    }

    // Per sprite, and copied to its clones by HostTarget.makeClone.
    state (target) {
        if (!target.extensionState) {
            target.extensionState = {instrument: 0, shade: 50, voice: 'ALTO'};
            target.markSlow();
        }
        return target.extensionState;
    }

    setTempo (tempo) { this.tempo = clamp(tempo, 20, 500); }

    value (ptr, kind, a, b) {
        const {runtime} = this, V = runtime.values, target = runtime.targetFromPtr(ptr >>> 0);
        switch (kind) {
        case 40: return V.jsToBits(this.counter);
        case 41: return runtime.rt.rt_undefined ? runtime.rt.rt_undefined() : V.allocateString('undefined');
        case 32: return V.jsToBits(this.tempo);
        case 33: {
            const code = typeof navigator === 'object' && navigator.language || 'en';
            try { return V.jsToBits(new Intl.DisplayNames([code], {type: 'language'}).of(code.split('-')[0])); } catch (_) { return V.jsToBits(code); }
        }
        // Glide to a menu's place. Without such a sprite it goes nowhere, at once.
        case 34:
            this.glideTo = runtime.placeOf(String(V.bitsToJS(a)));
            return this.glideTo ? b : V.jsToBits(0);
        case 35: return V.jsToBits(this.glideTo ? this.glideTo[0] : target.x);
        case 37: return a;
        case 36: return V.jsToBits(this.glideTo ? this.glideTo[1] : target.y);
        case 38: return V.jsToBits(runtime.videoSensing ? runtime.videoSensing.videoOn(ptr, a, b) : -1);
        case 39: return V.jsToBits(runtime.videoSensing ? runtime.videoSensing.whenMotionGreaterThan(ptr, a) : false);
        }
        return V.jsToBits(0);
    }

    /** Carries out a block; the answer is a handle to wait for, or 0. */
    run (ptr, kind, a, b) {
        const {runtime} = this, rt = runtime.rt, V = runtime.values, num = rt.rt_num, target = runtime.targetFromPtr(ptr >>> 0);
        if (!target) return 0;
        if (kind >= LOG) { this.log(kind - LOG, a, target); return 0; }
        const number = num(a);
        const state = this.state(target);
        switch (kind) {
        case 10: if (runtime.videoSensing) runtime.videoSensing.videoToggle(a); return 0;
        case 11: if (runtime.videoSensing) runtime.videoSensing.setVideoTransparency(a); return 0;
        case 0: this.setTempo(number); return 0;
        case 1: this.setTempo(this.tempo + number); return 0;
        case 2: this.setInstrument(state, Math.round(number) - 1); return 0;
        case 3: this.music().then(info => this.setInstrument(state, (info.midiInstruments[Math.round(number) - 1] || 0) - 1), () => {}); return 0;
        case 4: this.consumeLegacyPen(target, state); this.legacyPen(target, state, number / 2, false); return 0;
        case 5: this.consumeLegacyPen(target, state); this.legacyPen(target, state, number / 2, true); return 0;
        case 6: this.consumeLegacyPen(target, state); state.shade = wrap(number % 200, 200); this.legacyPen(target, state, 0, true); return 0;
        case 7: this.consumeLegacyPen(target, state); state.shade = wrap((state.shade + number) % 200, 200); this.legacyPen(target, state, 0, true); return 0;
        case 8: this.setVoice(state, V.bitsToJS(a)); return 0;
        case 9: this.setLanguage(String(V.bitsToJS(a)).toLowerCase()); return 0;
        case 16: case 17: {
            const seconds = this.seconds(num(b));
            this.drum(target, Math.round(number), kind === 17);
            return this.rest(seconds);
        }
        case 18: {
            const seconds = this.seconds(num(b));
            if (!seconds) return 0;
            this.note(target, state.instrument, clamp(number, 0, 130), seconds);
            return this.rest(seconds);
        }
        case 19: return this.rest(this.seconds(number));
        case 20: return this.speak(target, state, String(V.bitsToJS(a)));
        case 12: this.counter++; return 0;
        case 13: this.counter = 0; return 0;
        case 14: case 15: {
            const name = V.bitsToJS(a);
            let which = -1;
            if (name === 'color') which = 0;
            else if (name === 'saturation') which = 1;
            else if (name === 'brightness') which = 2;
            else if (name === 'transparency') which = 3;
            if (which >= 0) {
                const value = num(b);
                if (kind === 14) rt.rt_pen_param(ptr, which, value);
                else rt.rt_pen_param_change(ptr, which, value);
            }
            return 0;
        }
        }
        return 0;
    }

    // `env.log(level, value, target)` gets every line instead of the console, if there is one.
    log (level, bits, target) {
        const {env, values} = this.runtime;
        if (env.log) env.log(LEVELS[level], values.bitsToJS(bits), target);
        else if (this.lines++ < MOST_LINES) console[LEVELS[level]](String(values.bitsToJS(bits)));
    }

    endFrame () {
        if (this.lines > MOST_LINES) console.warn(`[FastWarp] ${this.lines - MOST_LINES} more lines in this frame`);
        this.lines = 0;
    }

    // Scratch-vm stores legacy _shade = brightness / 2 when "set pen color to" runs. rt_pen_color
    // leaves that colour and a mark on the target; take it before a Scratch 2 shade block uses it.
    consumeLegacyPen (target, state) {
        const values = this.runtime.values, {ptr} = target;
        const word = values.readU32(ptr + TargetOffset.penSet);
        if ((word >>> 24) !== LEGACY_PEN_MARK) return;
        const rgb = word & 0xffffff;
        state.shade = Math.max((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255) / 255 * 100 / 2;
        values.writeU32(ptr + TargetOffset.penSet, 0);
    }

    // Scratch 2's pen hue and shade, which set saturation and brightness as well.
    legacyPen (target, state, hue, change) {
        const {rt, values} = this.runtime, {ptr} = target;
        // Besides the hue, this has rt work out the parameters if a color was set in between.
        rt.rt_pen_param_change(ptr, 0, change ? hue : 0);
        if (!change) {
            rt.rt_pen_param(ptr, 0, hue);
            rt.rt_pen_param(ptr, 3, 0);
        }
        const shade = state.shade > 100 ? 200 - state.shade : state.shade;
        const pure = pureHue(values.readF64(ptr + 136) * 360 / 100);
        const [h, s, v] = toHsv(shade < 50 ? mix([0, 0, 0], pure, (10 + shade) / 60) : mix(pure, [255, 255, 255], (shade - 50) / 60));
        rt.rt_pen_param(ptr, 0, 100 * h / 360);
        rt.rt_pen_param(ptr, 1, 100 * s);
        rt.rt_pen_param(ptr, 2, 100 * v);
    }

    seconds (beats) { return 60 / this.tempo * clamp(beats, 0, 100); }

    // Waits end between frames, up to a frame late. The next note then counts from when this one
    // should have ended, or a tune would drag; Scratch hides it by asking again and again.
    rest (seconds) {
        const {runtime} = this, thread = runtime.scheduler.activeThread, now = runtime.dateNow();
        const last = thread && thread.lastRest;
        const from = last && last.endedAt === runtime.currentMSecs && runtime.scheduler.inRealTime ? last.sleepUntil : now;
        const handle = {sleepUntil: from + (seconds * 1000), rest: true, endedAt: 0};
        if (thread) thread.lastRest = handle;
        return runtime.allocateHandle(handle);
    }

    /** The table of sounds, fetched when first asked for. */
    music () {
        return this.pack ||= Promise.resolve().then(packSource).then(url => fetch(url)).then(async response => {
            if (!response.ok) throw new Error(`${response.status} music.pack`);
            const bytes = await response.arrayBuffer(), start = 4 + new DataView(bytes).getUint32(0, true);
            const info = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, start - 4)));
            info.bytes = ([at, length]) => new Uint8Array(bytes, start + at, length);
            return info;
        }).catch(error => {
            console.warn(String(error));
            throw error;
        });
    }

    buffer (info, place) {
        let found = this.decoded.get(place[0]);
        if (!found) this.decoded.set(place[0], found = this.audio.decodeBuffer(info.bytes(place)));
        return found;
    }

    setInstrument (state, index) {
        state.instrument = wrap(index, 21) || 0;
        // Ready before its first note.
        if (this.audio) this.music().then(info => { for (const place of info.instruments[state.instrument].files) this.buffer(info, place); }).catch(() => {});
    }

    drum (target, number, midi) {
        this.sound(target, info => {
            const {drums, midiDrums} = info, index = midi ? midiDrums[number - 35] ?? 2 : number - 1;
            return {place: drums[wrap(index, drums.length) || 0], rate: 1, release: 0};
        }, Infinity);
    }

    note (target, instrument, note, seconds) {
        this.sound(target, info => {
            const {notes, files, release} = info.instruments[instrument];
            let i = notes.length - 1;
            while (i > 0 && note < notes[i]) i--;
            return {place: files[i], rate: Math.pow(2, (note - notes[i]) / 12), release};
        }, seconds);
    }

    // `seconds` of the sound that `choose` picks, joining in later if it is not decoded yet.
    async sound (target, choose, seconds) {
        const {audio} = this;
        if (!audio || this.sounding > MOST_SOUNDS) return;
        const asked = audio.now(), volume = target.volume / 100;
        this.sounding++;
        let source = null;
        try {
            const info = await this.music(), {place, rate, release} = choose(info), buffer = await this.buffer(info, place);
            const late = (audio.now() - asked) / 1000, context = audio.ensureContext();
            if (context && !buffer.headless && !this.runtime.disposed && late < Math.min(seconds, buffer.duration / rate)) {
                const gain = context.createGain(), end = context.currentTime + seconds - late;
                source = context.createBufferSource();
                source.buffer = buffer;
                source.playbackRate.value = rate;
                gain.gain.setValueAtTime(volume, context.currentTime);
                source.connect(gain);
                gain.connect(audio.output || context.destination);
                source.onended = () => {
                    this.sounding--;
                    gain.disconnect();
                };
                source.start(0, late > 0.02 ? late * rate : 0);
                if (seconds !== Infinity) {
                    gain.gain.setValueAtTime(volume, end);
                    gain.gain.linearRampToValueAtTime(0.0001, end + release);
                    source.stop(end + release);
                }
            }
        } catch (_) {
            // Without its sounds a project still keeps time.
        }
        if (!source) this.sounding--;
    }

    setVoice (state, voice) {
        const names = Object.keys(VOICES), number = parseInt(voice, 10);
        const name = Number.isNaN(number) ? voice : names[wrap(number - 1, names.length)];
        if (names.includes(name)) state.voice = name;
    }

    setLanguage (code) {
        if (LANGUAGES[code]) this.language = code;
        else if (LANGUAGES[code.split('-')[0]]) this.language = code.split('-')[0];
    }

    speak (target, state, words) {
        const {audio, runtime} = this;
        if (!audio) return 0;
        if (!this.language) {
            this.setLanguage(typeof navigator === 'object' && navigator.language ? navigator.language.toLowerCase() : 'en');
            this.language ||= 'en';
        }
        let [locale, oneVoice] = LANGUAGES[this.language], [gender, rate] = VOICES[state.voice];
        if (oneVoice) {
            gender = 'female';
            if (state.voice === 'TENOR') rate = 0.89;
            if (state.voice === 'GIANT') rate = 0.79;
        }
        if (state.voice === 'KITTEN') {
            words = words.replace(/\S+/g, 'meow');
            locale = 'en-US';
        }
        const player = {target, key: null, sound: null, source: null, fixed: true, waiting: true, done: false, stopped: false, finished: () => player.done};
        audio.players.add(player);
        (async () => {
            const url = `${SPEECH}?locale=${locale}&gender=${gender}&text=${encodeURIComponent(words.substring(0, 128))}`;
            const response = await fetch(url, {signal: AbortSignal.timeout(SPEECH_TIME)});
            if (!response.ok) throw new Error(`speech: ${response.status}`);
            const buffer = await audio.decodeBuffer(new Uint8Array(await response.arrayBuffer()));
            const context = audio.ensureContext();
            if (player.stopped || !context || buffer.headless) return true;
            const source = player.source = context.createBufferSource(), gain = context.createGain();
            source.buffer = buffer;
            source.playbackRate.value = rate;
            gain.gain.value = 2.5;
            source.connect(gain);
            gain.connect(audio.output || context.destination);
            source.onended = () => {
                player.done = true;
                audio.players.delete(player);
            };
            source.start();
            return false;
        })().catch(error => {
            console.warn(String(error));
            return true;
        }).then(over => {
            if (!over) return;
            player.done = true;
            audio.players.delete(player);
        });
        return runtime.allocateHandle({player});
    }
}

export default Extensions;
