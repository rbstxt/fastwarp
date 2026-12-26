//# allFunctionsCalledOnLoad
import HostRuntime from './runtime.js';
import createHostImports from './imports.js';
import HostAudio from './audio.js';
import {readSB3} from './zip.js';
import {engine, openSource} from './net.js';
import {customFontSet} from '../render/fonts.js';

const utf8 = new TextEncoder();
const utf8decode = new TextDecoder();

// Scratch 2 files are JSON too, but list "children" where Scratch 3 lists "targets".
function checkProject (bytes) {
    let project;
    try { project = JSON.parse(utf8decode.decode(bytes)); } catch (_) {
        throw new Error('プロジェクトのデータが壊れているか、Scratch 1.4の形式です。');
    }
    if (!Array.isArray(project.targets)) {
        throw new Error('Scratch 2.0の形式です。Scratch 3.0で保存し直した作品だけ読み込めます。');
    }
    return project;
}

const moduleOf = async source => {
    source = await source;
    return source instanceof WebAssembly.Module ? source : WebAssembly.compile(source);
};

const instantiateWasm = async (source, imports = {}) => {
    const result = await WebAssembly.instantiate(await moduleOf(source), imports);
    return (result.instance || result).exports;
};

function writeBytes (memory, ptr, bytes) {
    new Uint8Array(memory.buffer).set(bytes, ptr);
}

function readBytes (memory, ptr, len) {
    return new Uint8Array(memory.buffer).slice(ptr, ptr + len);
}

function viewBytes (memory, ptr, len) {
    return new Uint8Array(memory.buffer, ptr, len);
}

function bwcMemory (bwc) {
    if (!bwc.memory) throw new Error('bwc.wasm does not export memory');
    return bwc.memory;
}

function decodeBwcResult (bwc, res) {
    const memory = bwcMemory(bwc);
    const dv = new DataView(memory.buffer);
    const words = [];
    for (let i = 0; i < 8; i++) words.push(dv.getUint32(res + i * 4, true));
    const [wasmPtr, wasmLen, imagePtr, imageLen, infoPtr, infoLen, errorPtr, errorLen] = words;
    return {
        wasm: readBytes(memory, wasmPtr, wasmLen),
        // Not a copy: compileProject moves it on at once and lets go of it, or it would keep the whole memory of the compiler.
        image: viewBytes(memory, imagePtr, imageLen),
        info: utf8decode.decode(readBytes(memory, infoPtr, infoLen)),
        error: utf8decode.decode(readBytes(memory, errorPtr, errorLen))
    };
}

function makeAssetFetcherSB3 (assets) {
    const cache = new Map();
    return name => {
        if (!cache.has(name)) {
            const getter = assets.get(name);
            if (!getter) throw new Error(`sb3 asset missing: ${name}`);
            cache.set(name, getter());
        }
        return cache.get(name);
    };
}

// (module (func (drop (i32x4.relaxed_trunc_f64x2_s_zero (v128.const i64x2 0 0))))): not every browser has these instructions.
const RELAXED = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 26, 1, 24, 0, 253, 12, ...new Array(16).fill(0), 253, 131, 2, 26, 11);
/** What the compiler may use here, as bwc_parse_for of root.blood takes it. */
export const features = () => (WebAssembly.validate(RELAXED) ? 1 : 0);

// The runtime starts the same way for a project compiled now and one compiled when it was
// packaged. In particular no allocation may happen before the static image's allocation: the
// compiled wasm contains addresses based on it.
const initializeRt = (rt, env) => {
    if (rt.rt_init) rt.rt_init();
    // The state behind "item random of list" (C_RNG in rt.blood); it must not be zero.
    const random = (env && env.random) || Math.random;
    new Uint32Array(rt.memory.buffer).set([(random() * 0x100000000) | 1, random() * 0x100000000], (1024 + 40) >>> 2);
};

const compileArtifactsWith = (rt, bwc, projectBytes, featureFlags = features()) => {
    const bm = bwcMemory(bwc);
    const inputPtr = bwc.bwc_alloc(projectBytes.length) >>> 0;
    writeBytes(bm, inputPtr, projectBytes);
    const ctx = bwc.bwc_parse_for(inputPtr, projectBytes.length, featureFlags) >>> 0;
    if (!ctx) throw new Error('bwc_parse failed');
    const staticSize = bwc.bwc_size(ctx) >>> 0;
    const base = rt.rt_alloc(staticSize) >>> 0;
    const res = bwc.bwc_emit(ctx, base) >>> 0;
    const output = decodeBwcResult(bwc, res);
    if (output.error) throw new Error(output.error);
    return {output, base, staticSize};
};

/** Compiles project JSON to the wasm, static image and info JSON the runtime needs. */
export async function compileProjectArtifacts ({projectBytes, rtBytes, bwcBytes, env, featureFlags}) {
    const [rt, bwc] = await Promise.all([instantiateWasm(rtBytes), instantiateWasm(bwcBytes)]);
    initializeRt(rt, env);
    return compileArtifactsWith(rt, bwc, projectBytes, featureFlags);
}

// `config` replaces what the project says about itself: frame rate, stage size, limits and so on.
export async function compileProject ({projectBytes, rtBytes, bwcBytes, renderer, audio, env, monitors, config, rtImportsExtra = {}, precompiled = null}) {
    const timing = {fetch: 0, compile: 0, instantiate: 0, assets: 0};
    const now = env && env.perfNow ? env.perfNow : () => performance.now();
    let t0 = now();
    let rt, output, base, staticSize;
    const rtModule = await moduleOf(rtBytes);
    if (precompiled) {
        rt = await instantiateWasm(rtModule);
        timing.instantiate += now() - t0;
        initializeRt(rt, env);
        t0 = now();
        staticSize = precompiled.staticSize >>> 0;
        base = rt.rt_alloc(staticSize) >>> 0;
        if (base !== precompiled.base >>> 0) throw new Error('packaged project static base mismatch');
        output = {
            wasm: precompiled.wasm instanceof Uint8Array ? precompiled.wasm : new Uint8Array(precompiled.wasm),
            image: precompiled.image instanceof Uint8Array ? precompiled.image : new Uint8Array(precompiled.image),
            info: typeof precompiled.info === 'string' ? precompiled.info : JSON.stringify(precompiled.info),
            error: '',
        };
        timing.compile = now() - t0;
    } else {
        const [runtimeModule, compilerModule] = await Promise.all([instantiateWasm(rtModule), instantiateWasm(bwcBytes)]);
        timing.instantiate += now() - t0;
        rt = runtimeModule;
        initializeRt(rt, env);
        t0 = now();
        // 2: results of procedures are kept and used again where that takes less time, 4: every reuse is checked by running
        // the procedure as well, 8: all of them, whatever they take.
        const compiled = compileArtifactsWith(rt, compilerModule, projectBytes, features() | (env?.checkReuse ? 4 : env?.reuse === 'all' ? 10 : env?.reuse ? 2 : 0));
        output = compiled.output;
        base = compiled.base;
        staticSize = compiled.staticSize;
        timing.compile = now() - t0;
    }

    let info;
    try {
        info = JSON.parse(output.info);
    } catch (error) {
        throw new Error(`compiler produced invalid info JSON: ${error.message}`);
    }

    if (config) info.config = Object.assign({}, info.config, config);

    // The static image belongs at the base supplied to bwc_emit.
    rt.memory && writeBytes(rt.memory, base, output.image);

    const runtime = new HostRuntime({
        rt,
        projectExports: {run: () => 0},
        info,
        renderer,
        audio,
        monitors,
        env
    });

    const imageLength = output.image.length;
    runtime.image = {from: base, to: base + imageLength};
    output.image = null;

    t0 = now();
    const rtImport = {};
    for (const [key, value] of Object.entries(rt)) rtImport[key] = value;
    if (renderer && renderer.touchBounds) rtImport.rt_bounce = ptr => runtime.bounce(runtime.targetFromPtr(ptr));
    Object.assign(rtImport, rtImportsExtra);
    const projectModule = await moduleOf(output.wasm);
    runtime.projectExports = await instantiateWasm(projectModule, {
        rt: rtImport,
        h: createHostImports(runtime)
    });
    timing.instantiate += now() - t0;
    const warmupSource = {
        rtModule,
        projectModule,
        base,
        staticSize,
        imageLength,
        wasmLength: output.wasm.length,
        metricCount: 0,
        metrics: null,
        info
    };
    return {runtime, info, output, timing, base, warmupSource};
}

export async function loadProjectData ({projectBytes, assetBytes, rtBytes, bwcBytes, renderer, audio, env, monitors, config, rtImportsExtra, precompiled, onProgress}) {
    const needs = projectNeeds(projectBytes);
    let pictures = pictureAccess(projectBytes, needs.looks);
    const result = await compileProject({projectBytes, rtBytes, bwcBytes, renderer, audio, env, monitors, config, rtImportsExtra, precompiled});
    const {runtime, info, timing} = result;
    // The masks are by project order. If the compiler ever drops or reorders a target, opening
    // everything is safer than applying another sprite's answer.
    if (pictures.targets && (info.targets || []).length !== pictures.targets.length) pictures = unknownPictureAccess();
    result.needs = needs;
    result.pictureAccess = pictures;
    const rt = runtime.rt;
    const now = env && env.perfNow ? env.perfNow : () => performance.now();
    const t0 = now();

    const missing = result.missing = [];
    // A project with a missing file still runs, as it does in Scratch.
    const asset = async name => {
        try { return await assetBytes(name); } catch (error) {
            missing.push(name);
            console.warn(String(error));
            return null;
        }
    };
    // Unlike a missing costume or sound, a missing font only makes the drawing use its fallback.
    const fontAsset = async name => {
        try { return await assetBytes(name); } catch (_) { return null; }
    };
    if (renderer.reset) renderer.reset(runtime.stageWidth, runtime.stageHeight, customFontSet(info.customFonts, fontAsset));
    if (renderer.setNeeds) renderer.setNeeds(needs);
    if (renderer.bindRuntime) renderer.bindRuntime(rt);
    if (info.videoSensing && !(info.unsupported && info.unsupported.length)) {
        const {createVideoSensing} = await import('./video-sensing.js');
        runtime.videoSensing = createVideoSensing(runtime);
    }
    let costumeCount = 0;
    for (const target of info.targets || []) costumeCount += (target.costumes || []).length;
    const metricsPtr = costumeCount ? rt.rt_metrics(costumeCount) >>> 0 : 0;

    const jobs = [], sounds = [];
    let finished = 0;
    const job = promise => jobs.push(promise.then(() => {
        finished++;
        if (onProgress) onProgress(finished, jobs.length);
    }));
    const targetInfos = info.targets || [];
    for (let targetIndex = 0; targetIndex < targetInfos.length; targetIndex++) {
        const targetInfo = targetInfos[targetIndex];
        const opensForScript = pictureOpenMask(pictures, targetIndex) !== 0;
        // At the first hand-over the engine canvas has no earlier picture to keep while a missing
        // costume opens. Open the costume each already visible target wears, so the first frame is
        // not blank; a target hidden at first can still be held later with the last frame in place.
        const opensAtStart = Boolean(pictures.asked && runtime.targets[targetIndex]?.visible);
        // The variable block contains both scalar values and list headers. Root the
        // block and each backing list before compiled code can allocate or collect.
        if (targetInfo.vars && targetInfo.varsSize) rt.rt_root_add(targetInfo.vars >>> 0, targetInfo.varsSize >>> 0);
        for (const list of targetInfo.lists || []) rt.rt_list_root(list.addr >>> 0);

        const names = targetInfo.costumes || [];
        if (names.length) {
            const namePtr = rt.rt_alloc(names.length * 8) >>> 0;
            for (let i = 0; i < names.length; i++) {
                runtime.values.writeValueBits(namePtr + i * 8, runtime.values.allocateString(names[i].name || ''));
            }
            // rt.wasm keeps this array in its costume-name registry. Leave the
            // allocation in place and root the words so their strings survive GC.
            rt.rt_costume_names(targetInfo.costumeBase | 0, names.length | 0, namePtr);
            if (rt.rt_root_add) rt.rt_root_add(namePtr, names.length * 8);
        }

        for (let i = 0; i < names.length; i++) {
            const costume = names[i];
            const globalId = (targetInfo.costumeBase | 0) + i;
            job((async () => {
                const bytes = await asset(costume.md5ext);
                const measured = await renderer.addCostume(globalId, {
                    bytes,
                    dataFormat: costume.dataFormat,
                    cx: costume.cx,
                    cy: costume.cy,
                    res: costume.res,
                    worn: i === targetInfo.currentCostume,
                    script: opensForScript || (opensAtStart && i === targetInfo.currentCostume)
                });
                if (metricsPtr) {
                    runtime.values.writeF64(metricsPtr + globalId * 32, +measured.width || 0);
                    runtime.values.writeF64(metricsPtr + globalId * 32 + 8, +measured.height || 0);
                    runtime.values.writeF64(metricsPtr + globalId * 32 + 16, +measured.centerX || 0);
                    runtime.values.writeF64(metricsPtr + globalId * 32 + 24, +measured.centerY || 0);
                }
            })());
        }

        const soundInfos = targetInfo.sounds || [];
        for (let i = 0; i < soundInfos.length; i++) {
            const sound = soundInfos[i];
            if (audio) sounds.push(audio.expectSound(`${targetIndex}:${i}`, asset(sound.md5ext), sound));
        }
    }
    await Promise.all(jobs);
    // A project can start before its sounds are here: they join in where they should be by then.
    result.sounds = Promise.all(sounds);
    // Steps made by hand leave no time for either to arrive.
    if (audio && audio.headless) await Promise.all([result.sounds, renderer.costumes && renderer.costumes.openAll && renderer.costumes.openAll()]);
    runtime.readCostumeMetrics();
    if (result.warmupSource) {
        result.warmupSource.metricCount = costumeCount;
        result.warmupSource.metrics = metricsPtr ? readBytes(rt.memory, metricsPtr, costumeCount * 32) : new Uint8Array(0);
    }
    if (monitors && monitors.install) monitors.install(info.monitors || []);
    timing.assets = now() - t0;
    return result;
}

// What a project's blocks ask of the renderer besides drawing sprites: looking at the pictures
// themselves (the ones a script can read must then be ready before the start), changing graphic
// effects, and the pen. A project without the blocks for the last two never needs those shaders.
const LOOKS = /"(?:sensing_touchingobject|event_whentouchingobject|sensing_touchingcolor|sensing_coloristouchingcolor|motion_ifonedgebounce|videoSensing_(?:videoOn|whenMotionGreaterThan))"/;
const EFFECTS = /"opcode"\s*:\s*"looks_(?:seteffectto|changeeffectby)"/;
const PEN = /"opcode"\s*:\s*"pen_[A-Za-z0-9_]+"/;
export const projectNeeds = bytes => {
    if (bytes.length > 0x4000000) return {looks: true, effects: true, pen: true};
    const text = new TextDecoder('latin1').decode(bytes);
    return {looks: LOOKS.test(text), effects: EFFECTS.test(text), pen: PEN.test(text)};
};
export const looksAtPictures = bytes => projectNeeds(bytes).looks;

// The kinds of a costume a script can read. Size is only its rectangle and centre, which the
// loader knows from the image header or SVG viewBox before the picture is decoded. Outlines and
// colours both need the decoded picture; the distinction records what the block asks for.
export const PICTURE_SIZE = 1;
export const PICTURE_OUTLINE = 2;
export const PICTURE_COLORS = 4;
const PICTURE_OPEN = PICTURE_OUTLINE | PICTURE_COLORS;

const noPictureAccess = () => ({looks: false, targets: null, unknown: false, asked: false});
const unknownPictureAccess = () => ({looks: true, targets: null, unknown: true, asked: true});

// A menu input is constant when it is the literal Scratch writes for a closed dropdown, or the
// shadow menu block itself. A dropped-in round reporter is a block reference (or a variable/list
// primitive, kinds 12 and 13) and can produce any sprite name at run time.
const constantInput = (input, blocks) => {
    if (!Array.isArray(input)) return {constant: true, value: 0};
    const value = input[1];
    if (Array.isArray(value)) {
        const kind = Number(value[0]);
        if (kind === 12 || kind === 13) return {constant: false};
        return {constant: true, value: value[1]};
    }
    if (typeof value === 'string') {
        const block = blocks[value];
        if (!block || typeof block !== 'object' || Array.isArray(block)) return {constant: true, value: 0};
        const opcode = String(block.opcode || '');
        const fields = block.fields && typeof block.fields === 'object' ? Object.values(block.fields) : [];
        if ((block.shadow || /menu/i.test(opcode)) && fields.length) {
            const first = fields[0];
            return {constant: true, value: Array.isArray(first) ? first[0] : first};
        }
        return {constant: false};
    }
    return {constant: true, value: 0};
};

/**
 * Which targets' pictures compiled scripts can read. `targets` parallels project.targets and holds
 * a bit mask per target; null means the analysis could not prove anything and every costume must
 * be opened. `asked` is the project-wide signal the old eager path used. Disconnected blocks are
 * counted as live: that is conservative, and keeps a block that
 * the editor reconnects while the project is being prepared from falling outside the set.
 */
export const pictureAccess = (bytes, knownLooks = null) => {
    const looks = knownLooks === null ? looksAtPictures(bytes) : knownLooks;
    if (!looks) return noPictureAccess();
    if (bytes.length > 0x4000000) return unknownPictureAccess();
    let project;
    try {
        project = JSON.parse(new TextDecoder().decode(bytes));
    } catch (_) {
        return unknownPictureAccess();
    }
    const targets = Array.isArray(project.targets) ? project.targets : null;
    if (!targets) return unknownPictureAccess();
    const masks = targets.map(() => PICTURE_SIZE);
    let found = false;
    const open = index => {
        masks[index] |= PICTURE_OUTLINE;
        found = true;
    };
    const openAll = (includeStage, bits = PICTURE_OPEN) => {
        for (let i = 0; i < targets.length; i++) {
            if (includeStage || !targets[i].isStage) masks[i] |= bits;
        }
        found = true;
    };
    const spriteNamed = name => {
        for (let i = 0; i < targets.length; i++) {
            if (!targets[i].isStage && targets[i].name === name) return i;
        }
        return -1;
    };

    for (let owner = 0; owner < targets.length; owner++) {
        const target = targets[owner];
        const blocks = target && target.blocks && typeof target.blocks === 'object' ? target.blocks : {};
        for (const block of Object.values(blocks)) {
            if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
            switch (block.opcode) {
            case 'sensing_touchingcolor':
            case 'sensing_coloristouchingcolor':
                // The colour behind the asking sprite can come from any sprite, the backdrop or the pen.
                openAll(true);
                break;
            case 'motion_ifonedgebounce':
                open(owner);
                break;
            case 'videoSensing_whenMotionGreaterThan':
                open(owner);
                break;
            case 'videoSensing_videoOn': {
                const subject = constantInput(block.inputs && block.inputs.SUBJECT, blocks);
                if (!subject.constant || String(subject.value) === 'this sprite') open(owner);
                break;
            }
            case 'sensing_touchingobject':
            case 'event_whentouchingobject': {
                if (target.isStage) break; // the host answers false before asking the renderer
                const input = constantInput(block.inputs && block.inputs.TOUCHINGOBJECTMENU, blocks);
                if (!input.constant) {
                    openAll(false, PICTURE_OUTLINE);
                    break;
                }
                const object = String(input.value);
                if (object === '_mouse_' || object === '_edge_') {
                    open(owner);
                    break;
                }
                const other = spriteNamed(object);
                if (other !== -1) {
                    open(owner);
                    open(other);
                }
                // A constant object no sprite has is answered false before any picture is read.
                break;
            }
            }
        }
    }
    return {looks: found, targets: masks, unknown: false, asked: true};
};

// The mask of one target, conservative when the project analysis had to give up.
export const pictureOpenMask = (access, targetIndex) => {
    if (!access || !access.looks) return 0;
    if (!access.targets || targetIndex >= access.targets.length) return PICTURE_OPEN;
    return access.targets[targetIndex] & PICTURE_OPEN;
};

// Reading the whole project just to check it takes as long as compiling it, so look closely only at
// what does not compile or does not look right.
async function loadChecked (options) {
    const {projectBytes} = options, head = utf8decode.decode(projectBytes.subarray(0, 200));
    if (!/^\s*\{\s*"targets"/.test(head)) checkProject(projectBytes);
    try {
        const result = await loadProjectData(options);
        result.looksAtPictures = result.pictureAccess ? result.pictureAccess.looks : (result.needs ? result.needs.looks : looksAtPictures(projectBytes));
        // As above: steps made by hand leave no spare moments to do this in.
        const {costumes} = options.renderer;
        if (result.looksAtPictures && options.audio && options.audio.headless && costumes && costumes.prepareOutline) {
            const end = performance.now() + 1000;
            while (performance.now() < end && costumes.prepareOutline(true));
        }
        return result;
    } catch (error) {
        checkProject(projectBytes);
        throw error;
    }
}

export async function loadProject (id, options = {}) {
    const env = options.env || {};
    const now = env.perfNow || (() => performance.now());
    const t0 = now();
    const source = openSource(id, options.saved);
    const [found, [rtBytes, bwcBytes]] = await Promise.all([source.project, engine()]);
    const fetchMs = now() - t0;

    let projectBytes = found.bytes, assetBytes = source.asset;
    // Some projects are stored as a whole sb3 file.
    if (projectBytes[0] === 0x50 && projectBytes[1] === 0x4b) {
        const sb3 = await readSB3(new Blob([projectBytes]));
        const inside = makeAssetFetcherSB3(sb3.assets), outside = assetBytes;
        projectBytes = sb3.projectBytes;
        assetBytes = name => (sb3.assets.has(name) ? inside(name) : outside(name));
    }
    const result = await loadChecked(Object.assign({}, options, {projectBytes, rtBytes, bwcBytes, assetBytes}));
    result.timing.fetch = fetchMs;
    result.title = found.title;
    result.author = found.author;
    return result;
}

export async function loadSB3File (file, options = {}) {
    const env = options.env || {};
    const now = env.perfNow || (() => performance.now());
    const t0 = now();
    const [sb3, [rtBytes, bwcBytes]] = await Promise.all([readSB3(file), engine()]);
    const result = await loadChecked(Object.assign({}, options, {
        projectBytes: sb3.projectBytes,
        rtBytes,
        bwcBytes,
        assetBytes: makeAssetFetcherSB3(sb3.assets)
    }));
    result.timing.fetch = now() - t0;
    return result;
}

export default loadProject;
