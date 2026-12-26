// SPDX-License-Identifier: GPL-3.0-only
//
// Runs and draws the project with BloodWarp (./engine) while scratch-vm keeps the project being
// edited. The green flag compiles the current project; from then on a second canvas above
// scratch-render's shows it, and what the scripts did is written back into scratch-vm whenever the
// editor needs it: ten times a second for the sprite pane, in full before saving or editing on.
//
// scratch-vm itself runs the project when BloodWarp cannot: an unsupported block, the compiler
// switched off in the settings, or `?engine=vm`.
//
// Everything hooks in from outside (methods of `vm.runtime` and `vm.renderer`), so that the rest of
// the editor stays as it is in RustWarp.

import {perfDuration, perfMark, perfSpan} from '../perf-marks.js';
import {retryImport} from '../retry-import.js';
import {afterPaint, startWarmup} from '../../engine/web/host/warmup.js';
import {
    eachProjectBlock,
    hydrateLazyVmBlocks,
    hydrateLazyVmBlocksNow,
    hydrateLazyVmLists,
    hydrateLazyVmListsNow,
    markLazyListsMaterialized,
} from '../lazy-vm-blocks.js';
import {
    EFFECTS, ROTATION_STYLES, copyRuntimeState, copyTargetState, findScratchVariable, projectSignature,
} from './target-state.js';
import {sameMonitorText} from '../monitor-format.js';
import {monitorStructureVersion} from '../monitor-structure.js';

const HAT_OPCODES = {
    event_whenflagclicked: 'flag',
    event_whenkeypressed: 'key',
    event_whenbroadcastreceived: 'broadcast',
    control_start_as_clone: 'clone',
    event_whenthisspriteclicked: 'click',
    event_whenstageclicked: 'click',
    event_whenbackdropswitchesto: 'backdrop',
    event_whengreaterthan: 'greater',
};
// How often the sprite pane is told where sprites are, in ms.
const PANE_INTERVAL = 100;
// A shown list longer than this is compared less often than every frame.
const LONG_LIST = 2000;
const GUEST_LIST_ITEMS = 20000;
// How long (in ms with the page visible) a lost WebGL context may take to come back before the
// stage goes back to scratch-vm. Phones restore a context only when the page is shown again.
const RESTORE_WAIT = 5000;

const idle = callback => (typeof requestIdleCallback === 'function' ?
    requestIdleCallback(callback, {timeout: 200}) : setTimeout(callback, 20));

export function connectBlood(vm, canvas, {inEditor = () => true, onCompileSettled = null, assetBytes: packagedAssetBytes = null, precompiled: packagedPrecompiled = null, prepareFallback: packagedPrepareFallback = null, projectBytes: packagedProjectBytes = null} = {}) {
    const {runtime} = vm;
    const enabled = new URLSearchParams(location.search).get('engine') !== 'vm' && Boolean(canvas);

    let engine = null; // a promise of the modules in ./engine, once somebody needs them
    let tools = null; // the modules themselves
    let precompiledSignature = null; // the project the packaged artifact was compiled from
    let renderer = null; // BloodWarp's
    let session = null; // the project now running, or null while scratch-vm is in charge
    let prepared = null; // {state, promise} for the next green flag
    let queue = Promise.resolve();
    let revision = 0; // counts changes to the project
    let drift = 0; // counts frames in which scratch-vm's scripts may have changed its numbers
    let quiet = 0; // > 0 while changes come from here
    let flagTurn = 0;
    let flagWaiting = 0; // the turn of the green flag that waits for its engine, or 0
    let broken = false; // the engine canvas's WebGL context is lost: scratch-vm runs until it is back
    let contextLost = false;
    let lostTimer = 0;
    let lostSince = 0;
    let lostLeft = 0;
    let held = false; // somebody films scratch-render's canvas
    let picked = null; // the sprite or clone last pointed at
    let clicking = false;
    let dragged = null;
    let size = null;
    let pausedAt = 0;
    let pausedFor = 0;
    let mouseCanvasInput = false;
    let lastMouseScratchX = 0;
    let lastMouseScratchY = 0;
    let lastPane = 0;
    let glowing = [];
    let activeWarmup = null;
    const refused = {revision: -1, reason: null};
    let projectBytesSource = null;

    const quietly = action => {
        quiet++;
        try { return action(); } finally { quiet--; }
    };
    const prepareFallback = async () => {
        // scratch-vm cannot execute or precompile a player load until its deferred blocks (and
        // the extensions those blocks use) and list values have been put back.
        await hydrateLazyVmBlocks(vm);
        await hydrateLazyVmLists(vm);
        if (typeof packagedPrepareFallback !== 'function') return;
        try {
            await packagedPrepareFallback();
        } catch (error) {
            console.warn('[FastWarp] scratch-vm fallback preparation failed', error);
        }
    };
    const now = () => (pausedAt || Date.now()) - pausedFor;

    const state = () => `${revision}/${drift}`;

    const load = () => (engine ||= retryImport(() => import(/* webpackChunkName: "blood" */ './engine.js')).then(modules => (tools = modules)).catch(error => {
        engine = null;
        throw error;
    }));

    // A packaged player always compiles the project it carries: the engine modules and the
    // runtime wasm are read and compiled while the project itself is still loading, instead
    // of after the click on the launch screen. Both answers are cached, so the compile that
    // needs them later does none of this work again.
    if (enabled && !inEditor()) {
        load().then(modules => modules.engineModules(), () => {});
    }

    // ---- Which engine runs it

    function whyNot() {
        if (!enabled) return 'switched off';
        if (broken) return 'graphics lost';
        if (held && !session) return 'being recorded';
        if (runtime.compilerOptions?.enabled === false) return 'compiler disabled';
        return null;
    }

    // ---- When the WebGL context goes away

    const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

    function stopRestoreClock() {
        if (lostTimer) clearTimeout(lostTimer);
        lostTimer = 0;
        lostSince = 0;
    }

    function armRestoreClock() {
        if (lostTimer || !contextLost || !session || !pageVisible()) return;
        lostSince = performance.now();
        lostTimer = setTimeout(lostContextFallback, Math.max(0, lostLeft));
    }

    function pauseRestoreClock() {
        if (!lostTimer) return;
        clearTimeout(lostTimer);
        lostTimer = 0;
        lostLeft = Math.max(0, lostLeft - (performance.now() - lostSince));
        lostSince = 0;
    }

    // The context did not come back: hand the stage to scratch-vm as an edit does, so the next
    // green flag runs there. The engine can be used again once the context does come back.
    function lostContextFallback() {
        lostTimer = 0;
        if (!contextLost || !session) return;
        lostLeft = Math.max(0, lostLeft - (performance.now() - lostSince));
        lostSince = 0;
        if (!pageVisible()) return; // armed again when the page is shown
        detach();
    }


    // Blocks the debugger addon adds are ordinary custom block calls in the project data.
    function usesAddonBlocks() {
        const codes = runtime.addonBlocks;
        if (!codes || Object.keys(codes).length === 0) return false;
        let found = false;
        eachProjectBlock(vm, block => {
            if (block.opcode === 'procedures_call' && Object.hasOwn(codes, block.mutation?.proccode)) found = true;
        });
        return found;
    }

    function usesVideoSensing() {
        let found = false;
        eachProjectBlock(vm, block => {
            if (String(block.opcode).startsWith('videoSensing_')) found = true;
        });
        return found;
    }

    // ---- Rehearsing while the player waits for the flag

    function stopWarmup(reason) {
        const warmup = activeWarmup;
        activeWarmup = null;
        if (warmup) warmup.cancel(reason);
    }

    function rehearseCompiled(next) {
        if (inEditor() || activeWarmup || !next.warmupSource) return;
        // Loading paints the project before precompiling it. Waiting until just after a paint keeps
        // the worker out of that first picture even when a small project compiles very quickly.
        afterPaint(() => {
            if (inEditor() || activeWarmup || next.disposed || next.state !== state() || session) return;
            const warmup = startWarmup(next.warmupSource, next.twin);
            if (!warmup) return;
            next.warmup = warmup;
            activeWarmup = warmup;
            warmup.outcome.then(() => { if (activeWarmup === warmup) activeWarmup = null; });
        });
    }

    // ---- Compiling

    const settings = () => ({
        framerate: runtime.frameLoop.framerate,
        turbo: Boolean(runtime.turboMode),
        hq: Boolean(vm.renderer.useHighQualityRender),
        interpolation: Boolean(runtime.interpolationEnabled),
        maxClones: runtime.runtimeOptions.maxClones,
        fencing: runtime.runtimeOptions.fencing !== false,
        miscLimits: runtime.runtimeOptions.miscLimits !== false,
        listLimit: runtime.runtimeOptions.listLimit === true,
        quickWaits: true,
        width: runtime.stageWidth,
        height: runtime.stageHeight,
    });

    function assetsByName() {
        const assets = new Map();
        for (const font of runtime.fontManager?.fonts || []) {
            if (!font.system && font.asset?.data) assets.set(`${font.asset.assetId}.${font.asset.dataFormat}`, font.asset.data);
        }
        for (const target of runtime.targets) {
            if (!target.isOriginal) continue;
            for (const item of [...target.sprite.costumes, ...target.sprite.sounds]) {
                const asset = item.broken?.asset ?? item.asset;
                const name = item.broken?.md5 ?? item.md5 ?? `${item.assetId}.${item.dataFormat}`;
                if (asset?.data) assets.set(name, asset.data);
            }
        }
        return assets;
    }

    async function compile(wanted) {
        compile.stage = 'modules';
        const compileStart = perfMark('blood-compile-start');
        const {createRenderer, loadProjectData, HostAudio, engineModules} = await load();
        perfMark('blood-modules-end');
        if (wanted !== state() || session) {
            if (!compile.nulls) console.info(`[FastWarp] compile skipped: state moved (${wanted} → ${state()}${session ? ', session' : ''})`);
            compile.nulls = (compile.nulls || 0) + 1;
            return null;
        }
        if (usesAddonBlocks()) return refuse('addon blocks');
        compile.stage = 'engine-modules';
        const [rtBytes, bwcBytes] = await engineModules();
        perfMark('blood-engine-modules-end');
        if (wanted !== state() || session) {
            if (!compile.nulls) console.info(`[FastWarp] compile skipped: state moved (${wanted} → ${state()}${session ? ', session' : ''})`);
            compile.nulls = (compile.nulls || 0) + 1;
            return null;
        }
        const from = revision;

        const pairs = runtime.targets.filter(target => target.isOriginal).map(target => ({target, twin: null}));
        // A packaged artifact that matches the project carries everything the compile needs, and
        // the stripped bytes it was built from hold the same blocks: the live project, its restored
        // megabytes of values included, is never serialized again.
        let precompiled = typeof packagedPrecompiled === 'function' ? packagedPrecompiled() : packagedPrecompiled;
        if (precompiled) {
            const signature = projectSignature(runtime);
            if (!precompiledSignature) precompiledSignature = signature;
            else if (signature !== precompiledSignature) precompiled = null;
        }
        let projectBytes = null;
        if (precompiled && packagedProjectBytes) {
            try {
                projectBytes = await packagedProjectBytes();
            } catch (error) {
                projectBytes = null;
            }
        }
        if (!projectBytes && projectBytesSource?.state === wanted) {
            // Player loads install a project without editing it. Compiling the bytes that
            // were read from its container skips scratch-vm's hydration-sensitive serialize
            // round trip. The compressed source is released after this first compile either way.
            projectBytes = await projectBytesSource.read();
            projectBytesSource = null;
            if (wanted !== state() || session) return null;
        }
        if (!projectBytes) {
            const jsonStart = perfMark('blood-tojson-start');
            // compile() captured scratch-vm's original serializer, so restore deferred player
            // blocks explicitly before asking it for the edited or repaired project.
            hydrateLazyVmBlocksNow(vm);
            await hydrateLazyVmLists(vm, {useEngine: false});
            projectBytes = new TextEncoder().encode(original.toJSON(undefined, {allowOptimization: false}));
            perfSpan('blood-tojson', jsonStart);
            perfMark('blood-tojson-end');
        }
        const assetsStart = perfMark('blood-assets-map-start');
        const assets = assetsByName();
        perfSpan('blood-assets-map', assetsStart);
        // A packaged export without the compiler can only run the project it was compiled from.
        if (!precompiled && !bwcBytes) return refuse('compiler not available');
        if (!renderer) {
            renderer = createRenderer(canvas, {width: runtime.stageWidth, height: runtime.stageHeight, hq: false});
            renderer.lazy = true;
        }
        renderer.eagerSvg = false;
        const audioEngine = runtime.audioEngine;
        const audio = new HostAudio({headless: !audioEngine, now, output: audioEngine?.inputNode ?? null});
        audio.getLoudness = () => audioEngine?.getLoudness() ?? -1;
        compile.stage = 'load-data';
        const loadStart = perfMark('blood-load-data-start');
        const result = await loadProjectData({
            projectBytes, rtBytes, bwcBytes, renderer, audio, config: settings(), precompiled,
            assetBytes: async name => {
                if (assets.has(name)) return assets.get(name);
                if (packagedAssetBytes) {
                    const bytes = await packagedAssetBytes(name);
                    if (bytes) return bytes;
                }
                throw new Error(`missing asset ${name}`);
            },
            env: {
                reuse: true,
                now,
                perfNow: () => performance.now(),
                random: () => Math.random(),
                username: () => String(runtime.ioDevices.userData.getUsername() ?? ''),
                videoProvider: runtime.ioDevices.video,
            },
        });
        perfSpan('blood-load-data', loadStart);
        perfMark('blood-load-data-end');
        perfDuration('blood-bwc-compile', result.timing?.compile);
        perfDuration('blood-wasm-instantiate', result.timing?.instantiate);
        perfDuration('blood-renderer-costumes', result.timing?.assets);
        const {runtime: twin, info} = result;
        const reason = info.unsupported?.length ? `unsupported blocks: ${info.unsupported.join(', ')}` :
            result.missing.length ? 'missing assets' : null;
        if (reason) {
            twin.dispose?.();
            audio.dispose();
            return from === revision ? refuse(reason) : null;
        }
        pairs.forEach((pair, index) => { pair.twin = twin.targets[index]; });
        if (renderer.setHQ) renderer.setHQ(Boolean(twin.config.hq));
        // The sounds are decoded once everything needed for the first picture is done.
        idle(() => audio.begin());
        const next = {
            state: wanted, revision: from, twin, info, audio, pairs, precompiled: Boolean(precompiled),
            interpolator: null, stepTime: 0, tops: null, shown: new Map(), cloud: new Map(), errors: 0, frame: 0,
            settings: null, disposed: false, warmupSource: result.warmupSource,
        };
        compile.stage = 'open-costumes';
        next.ready = openCostumes(next, result.pictureAccess);
        rehearseCompiled(next);
        next.ready.then(() => { if (compile.stage === 'open-costumes') compile.stage = 'done'; }, () => {});
        perfSpan('blood-compile', compileStart);
        perfMark('blood-compile-end');
        return next;
    }

    function refuse(reason) {
        refused.revision = revision;
        refused.reason = reason;
        console.info(`[FastWarp] scratch-vm runs this project (${reason})`);
        return null;
    }

    // Opens first the pictures a script can read, then the rest when the browser is idle.
    async function openCostumes(next, access) {
        const {costumes} = renderer;
        if (access && access.asked) {
            const start = perfMark('blood-open-needed-start');
            try {
                await costumes.openScript();
            } finally {
                perfSpan('blood-open-needed', start);
            }
        }
        const more = async () => {
            if (next.disposed) return;
            if (!costumes.closed.size) return void idle(examine);
            await costumes.openSome(session === next ? 1 : 8);
            idle(more);
        };
        // Large drawings take long to examine, which would hold up the frame that first shows them.
        const examine = deadline => {
            if (next.disposed || session === next) return;
            let left = true;
            do left = costumes.prepareNext(false); while (left && deadline?.timeRemaining?.() > 5);
            if (left) idle(examine);
        };
        idle(() => {
            firstLook(next).catch(error => console.warn('[FastWarp] The first picture was not prepared', error));
            more();
        });
    }

    // Draws the scene as it was saved on the canvas that is still hidden. The first picture is the slow
    // one: drawings become textures, the canvas gets its size and the driver prepares its pipelines.
    // Most of that would otherwise happen between the green flag and the first frame. Not in the editor,
    // where every edit makes a new `next`.
    async function firstLook(next) {
        const {twin} = next;
        const waiting = () => !next.disposed && !session && !contextLost && !flagPreparing && !inEditor();
        if (!waiting()) return;
        if (size) renderer.resize(size[0], size[1]);
        await renderer.missingImages(twin.memory, twin.cmdPtr, twin.targetPointersBackToFront());
        if (!waiting()) return;
        renderer.stale = true;
        renderer.drawFrame(twin.memory, twin.cmdPtr, twin.targetPointersBackToFront());
        perfMark('blood-first-look');
    }

    // Counts greenFlag calls that are waiting for a compile, opening costumes or attaching. The
    // compile-settled callback only runs when no start is under way: work the host defers until
    // then (background SVG hydration) must not land in the middle of a green flag start.
    let flagPreparing = 0;
    const notifySettled = () => {
        if (flagPreparing > 0 || typeof onCompileSettled !== 'function') return;
        try {
            onCompileSettled();
        } catch {
            // A listener must not break the compile queue.
        }
    };

    // One at a time: they share the renderer, and only the newest is of use.
    function prepare() {
        const wanted = state();
        if (prepared?.state === wanted) return prepared.promise;
        forget();
        const promise = queue.then(() => (wanted === state() && !session ? compile(wanted) : null)).catch(error => {
            console.warn('[FastWarp] BloodWarp could not take this project', error);
            return wanted === state() ? refuse(String(error?.message ?? error)) : null;
        }).finally(notifySettled);
        queue = promise;
        prepared = {state: wanted, promise};
        return promise;
    }

    function forget() {
        stopWarmup('project changed');
        const old = prepared;
        prepared = null;
        old?.promise.then(next => next && next !== session && dispose(next));
    }

    function dispose(old) {
        if (old.warmup) old.warmup.cancel('project changed');
        if (activeWarmup === old.warmup) activeWarmup = null;
        if (old.disposed) return;
        old.disposed = true;
        old.twin.disposed = true;
        old.twin.onAsk = null;
        old.twin.stopAll();
        old.twin.dispose?.();
        old.audio.dispose();
    }

    // ---- Handing over

    function attach(next) {
        perfMark('blood-attach-start');
        session = next;
        prepared = null;
        if (contextLost) {
            lostLeft = RESTORE_WAIT;
            armRestoreClock();
        }
        const {twin} = next;
        twin.monitors = monitorsOf(next);
        twin.onAsk = question => {
            if (session !== next || question === next.question) return;
            next.question = question;
            runtime.emit('QUESTION', question);
        };
        next.question = null;
        const stopAll = twin.stopAll.bind(twin);
        twin.stopAll = () => {
            stopAll();
            if (session === next) runtime.emit('PROJECT_STOP_ALL');
        };
        for (const variable of next.info.targets[0]?.variables ?? []) {
            const mine = runtime.getTargetForStage().variables[variable.id];
            if (mine?.isCloud) next.cloud.set(variable, mine.value);
        }
        canvas.hidden = false;
        follow(next, true);
        const {mouse} = runtime.ioDevices;
        twin.input.mouseScratch(mouse._scratchX, mouse._scratchY, undefined, {unbounded: true});
        lastMouseScratchX = mouse._scratchX;
        lastMouseScratchY = mouse._scratchY;
        mouseCanvasInput = false;
        api.running = true;
        perfMark('blood-attach-end');
    }

    // scratch-vm takes over again, where BloodWarp left off.
    function detach() {
        const old = session;
        if (!old) return;
        stopRestoreClock();
        lostLeft = RESTORE_WAIT;
        pull(true);
        const pen = penPicture(old);
        session = null;
        api.running = false;
        picked = dragged = null;
        if (old.question !== null) runtime.emit('QUESTION', null);
        showGlows([]);
        const byTwin = new Map(old.pairs.map(pair => [pair.twin, pair.target]));
        quietly(() => {
            for (const twin of old.twin.executableTargets) {
                const target = byTwin.get(twin);
                if (target && !target.isStage && runtime.targets.includes(target)) target.goToFront();
            }
            for (const {target} of old.pairs) {
                if (runtime.targets.includes(target)) target.updateAllDrawableProperties();
            }
            putPen(pen);
        });
        dispose(old);
        renderer.reset();
        canvas.hidden = true;
        runtime._cloneCounter = 0;
        runtime._refreshTargets = true;
        runtime._emitProjectRunStatus(0);
        vm.renderer.draw();
        prepareFallback();
    }

    function penPicture({twin}) {
        try {
            if (!renderer || renderer._lost) return null; // the pen layer went with the context
            const {gl, penFramebuffer: framebuffer} = renderer;
            const width = Math.round(twin.stageWidth * renderer.penQuality);
            const height = Math.round(twin.stageHeight * renderer.penQuality);
            const pixels = new Uint8Array(width * height * 4);
            renderer.flushPen(twin.memory, twin.cmdPtr);
            const before = gl.getParameter(gl.FRAMEBUFFER_BINDING);
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            gl.bindFramebuffer(gl.FRAMEBUFFER, before);
            if (!pixels.some(value => value)) return null;
            const image = new ImageData(width, height);
            // The first row is the top one, as in ImageData, but colours are multiplied by their alpha.
            for (let at = 0; at < pixels.length; at += 4) {
                const alpha = pixels[at + 3];
                if (!alpha) continue;
                for (let i = 0; i < 3; i++) image.data[at + i] = Math.min(255, Math.round(pixels[at + i] * 255 / alpha));
                image.data[at + 3] = alpha;
            }
            const picture = document.createElement('canvas');
            picture.width = width;
            picture.height = height;
            picture.getContext('2d').putImageData(image, 0, 0);
            return {picture, scale: renderer.penQuality};
        } catch (error) {
            console.warn('[FastWarp] pen layer', error);
            return null;
        }
    }

    function putPen(pen) {
        const extension = runtime.ext_pen;
        if (!extension) return;
        const skin = extension._getPenLayerID();
        if (!(skin >= 0)) return;
        const render = vm.renderer;
        render.penClear(skin);
        if (!pen) return;
        const picture = render.createBitmapSkin(pen.picture, pen.scale);
        const drawable = render.createDrawable('pen');
        render.updateDrawableSkinId(drawable, picture);
        render.updateDrawablePosition(drawable, [0, 0]);
        render.penStamp(skin, drawable);
        render.destroyDrawable(drawable, 'pen');
        render.destroySkin(picture);
    }

    // ---- Keeping both in step

    function copyListValues(current) {
        const {values} = current.twin;
        values.refresh();
        for (const {target, twin} of current.pairs) {
            for (const list of twin.info.lists ?? []) {
                const mine = target.variables[list.id];
                if (!mine) continue;
                mine.value = twin.readListItems(list, 0, twin.listLength(list));
                mine._monitorUpToDate = false;
            }
        }
        markLazyListsMaterialized(vm);
    }

    /**
     * Copy current list contents out of an active or merely compiled engine project. Entering
     * the editor uses this instead of the untouched container bytes once scripts may have run.
     */
    async function populateLists() {
        const pending = vm._rwLazyLists;
        if (session) {
            pull(true);
            return true;
        }
        // A compiled project that never started still holds the original list values, so an
        // in-flight compile can answer without parsing the container again. Do not start one
        // merely to enter the editor: the untouched bytes are authoritative in every other
        // no-session state, and compiling here would be work the player did not otherwise need.
        const nextPromise = prepared?.state === state() ? prepared.promise : null;
        if (!nextPromise) return false;
        const next = await nextPromise;
        // A project switch or a concurrent hydration must not let this old compile clear the
        // new project's deferred-value record.
        if (!next || next.disposed || vm._rwLazyLists !== pending) return false;
        copyListValues(next);
        return true;
    }

    /** Writes what the scripts did into scratch-vm. In full: with every variable and list. */
    function pull(full = false) {
        if (!session) return;
        const {twin: {values}} = session;
        values.refresh();
        let moved = false;
        for (const {target, twin} of session.pairs) {
            const set = (key, value) => {
                if (target[key] === value) return;
                target[key] = value;
                moved = true;
            };
            if (!target.isStage) {
                set('x', twin.x);
                set('y', twin.y);
                set('direction', twin.direction);
                set('size', twin.size);
                set('visible', twin.visible);
                set('draggable', twin.draggable);
                set('rotationStyle', ROTATION_STYLES[twin.rotationStyle]);
            }
            set('currentCostume', twin.costumeIndex);
            if (!full) continue;
            target.volume = twin.volume;
            EFFECTS.forEach((name, index) => {
                target.effects[name] = values.readF64(twin.ptr + 40 + (index * 8));
            });
            for (const variable of twin.info.variables ?? []) {
                const mine = target.variables[variable.id];
                if (mine) mine.value = twin.readVariable(variable);
            }
        }
        const video = session.twin.videoSensing;
        if (video) {
            const stage = runtime.getTargetForStage();
            if (stage) {
                if (stage.videoState !== video.videoState || stage.videoTransparency !== video.transparency) {
                    stage.videoState = video.videoState;
                    stage.videoTransparency = video.transparency;
                    // scratch-vm's own preview has to look the same once it is in charge again.
                    runtime.ext_videoSensing?.updateVideoDisplay();
                    moved = true;
                }
            }
        }
        if (full) copyListValues(session);
        if (moved) runtime._refreshTargets = true;
    }

    const pairOf = target => session?.pairs.find(pair => pair.target === target);

    function pushVariableTo(target, twin, id) {
        const mine = findScratchVariable(target, id);
        if (!mine) return;
        const variable = twin.variableById(id);
        if (variable) return twin.writeVariable(variable, mine.value);
        const list = twin.listById(id);
        if (!list) return;
        const rt = twin.runtime.rt;
        const {values} = twin;
        rt.rt_list_clear(list.addr >>> 0);
        if (Array.isArray(mine.value)) for (const item of mine.value) rt.rt_list_push(list.addr >>> 0, values.jsToBits(item));
        values.refresh();
    }

    function pushVariable(target, id) {
        const pair = pairOf(target);
        if (pair) pushVariableTo(target, pair.twin, id);
    }

    // `keys`: which of the sprite's numbers were changed from outside.
    function pushLook(target, keys, twin = pairOf(target)?.twin) {
        if (!twin) return;
        const rt = twin.runtime.rt;
        // Forced as in scratch-vm: this is also how a dragged sprite follows the pointer.
        if (keys.has('x') || keys.has('y')) rt.rt_goto_forced(twin.ptr, target.x, target.y);
        if (keys.has('direction')) rt.rt_dir(twin.ptr, target.direction);
        if (keys.has('size')) rt.rt_size(twin.ptr, target.size);
        if (keys.has('visible')) rt.rt_show(twin.ptr, target.visible ? 1 : 0);
        if (keys.has('rotationStyle')) rt.rt_rotation_style(twin.ptr, Math.max(0, ROTATION_STYLES.indexOf(target.rotationStyle)));
        if (keys.has('draggable')) twin.setDraggable(target.draggable);
        if (keys.has('currentCostume')) rt.rt_costume_index(twin.ptr, target.currentCostume);
        if (keys.has('effects')) EFFECTS.forEach((name, index) => rt.rt_effect_set(twin.ptr, index, target.effects[name]));
        twin.pictureChanged = true;
    }

    // A precompiled artifact starts with the state frozen at packaging time. Replace it with
    // the state scratch-vm has now, before the engine takes over.
    function syncPrecompiledState(next) {
        for (const {target, twin} of next.pairs) copyTargetState(target, twin);
        copyRuntimeState(runtime, next.twin, next.pairs);
    }

    // Scripts clicked while the project runs belong to scratch-vm, but work on the same numbers.
    const LOOKS = ['x', 'y', 'direction', 'size', 'visible', 'rotationStyle', 'draggable', 'currentCostume'];
    function runGuests() {
        let items = 0;
        for (const {twin} of session.pairs) for (const list of twin.info.lists ?? []) items += twin.listLength(list);
        const lists = items <= GUEST_LIST_ITEMS;
        pull(false);
        const before = session.pairs.map(({target, twin}) => {
            const variables = new Map();
            for (const variable of twin.info.variables ?? []) {
                const mine = target.variables[variable.id];
                if (mine) variables.set(variable.id, mine.value = twin.readVariable(variable));
            }
            if (lists) {
                for (const list of twin.info.lists ?? []) {
                    const mine = target.variables[list.id];
                    if (!mine) continue;
                    mine.value = twin.readListItems(list, 0, twin.listLength(list));
                    variables.set(list.id, mine.value.slice());
                }
            }
            return {target, variables, look: LOOKS.map(key => target[key]), effects: {...target.effects}};
        });
        // As at the top of scratch-vm's own step: its threads wait while a redraw is asked for.
        runtime.redrawRequested = false;
        runtime.updateCurrentMSecs();
        const done = runtime.sequencer.stepThreads();
        for (const {target, variables, look, effects} of before) {
            for (const [id, old] of variables) {
                const value = target.variables[id]?.value;
                const same = Array.isArray(old) ?
                    old.length === value?.length && old.every((item, index) => Object.is(item, value[index])) :
                    Object.is(old, value);
                if (!same) pushVariable(target, id);
            }
            const keys = new Set(LOOKS.filter((key, index) => !Object.is(target[key], look[index])));
            if (EFFECTS.some(name => target.effects[name] !== effects[name])) keys.add('effects');
            if (keys.size) pushLook(target, keys);
        }
        return done;
    }

    // Settings may change while the project runs.
    function follow(current, first = false) {
        const {twin} = current;
        const last = current.settings;
        const framerate = runtime.frameLoop.framerate;
        const turbo = Boolean(runtime.turboMode);
        const hq = Boolean(vm.renderer.useHighQualityRender);
        const interpolation = Boolean(runtime.interpolationEnabled);
        const maxClones = runtime.runtimeOptions.maxClones;
        const fencing = runtime.runtimeOptions.fencing !== false;
        const miscLimits = runtime.runtimeOptions.miscLimits !== false;
        const listLimit = runtime.runtimeOptions.listLimit === true;
        const width = runtime.stageWidth;
        const height = runtime.stageHeight;
        if (!first && last && framerate === last.framerate && turbo === last.turbo && hq === last.hq &&
            interpolation === last.interpolation && maxClones === last.maxClones && fencing === last.fencing &&
            miscLimits === last.miscLimits && listLimit === last.listLimit && width === last.width && height === last.height) return;
        const next = {
            framerate, turbo, hq, interpolation, maxClones, fencing, miscLimits, listLimit,
            quickWaits: true, width, height,
        };
        current.settings = next;
        if (twin.turboMode !== next.turbo) twin.setTurboMode(next.turbo);
        twin.fencing = next.fencing;
        twin.miscLimits = next.miscLimits;
        twin.listLimit = next.listLimit;
        twin.config.maxClones = next.maxClones;
        twin.config.hq = next.hq;
        twin.config.framerate = next.framerate;
        twin.currentStepTime = 1000 / (next.framerate || 60);
        if (first || last.hq !== next.hq) renderer.setHQ(next.hq);
        setInterpolation(current, next.interpolation && next.framerate !== 0);
        if (first && size) renderer.resize(size[0], size[1]);
        // The stage size is input to the compiler, but the runtime keeps it in the IO block.
        // Packaged projects using dynamic-resize can therefore keep running on the engine when
        // their stage changes; only the pen layer is reset, as scratch-render does on resize.
        if (!first && (last.width !== next.width || last.height !== next.height)) {
            twin.stageWidth = next.width;
            twin.stageHeight = next.height;
            twin.values.writeF64(twin.ioPtr + 32, next.width);
            twin.values.writeF64(twin.ioPtr + 40, next.height);
            renderer.setStageSize(next.width, next.height);
            twin.pictureChanged = true;
            paint();
        }
    }

    function setInterpolation(current, on) {
        if (on === Boolean(current.interpolator)) return;
        current.interpolator = on ? new tools.Interpolator(current.twin) : null;
        current.twin.deferDraw = on;
        if (!on) paint();
    }

    /** Draws now, whatever the last step left undone. */
    function paint() {
        if (!session) return;
        const {twin} = session;
        renderer.stale = true;
        renderer.drawFrame(twin.memory, twin.cmdPtr, twin.targetPointersBackToFront());
        twin.undrawn = false;
        if (!session.firstPaintMarked) {
            session.firstPaintMarked = true;
            perfMark('blood-first-paint');
        }
    }

    // ---- Monitors

    function monitorsOf(current) {
        const {twin} = current;
        const find = record => {
            const target = record.targetId ? runtime.getTargetById(record.targetId) : runtime.getTargetForStage();
            return current.pairs.find(pair => pair.target === target)?.twin;
        };
        const read = (record, owner, entry = null) => {
            const {values, ioPtr: io} = twin;
            switch (record.opcode) {
            case 'data_variable': {
                const variable = entry ? entry.variable : owner.variableById(record.id);
                return variable ? owner.readVariable(variable) : undefined;
            }
            case 'data_listcontents': return readList(record, owner, entry);
            case 'sensing_answer': return values.readValue(io + 72);
            case 'sensing_timer': return values.readF64(io + 24);
            case 'sensing_username': return values.readValue(io + 64);
            case 'sensing_loudness': return current.audio.getLoudness();
            case 'sensing_current': return runtime._primitives.sensing_current(record.params ?? {});
            case 'motion_xposition': return Number(owner.x.toFixed(10));
            case 'motion_yposition': return Number(owner.y.toFixed(10));
            case 'motion_direction': return owner.direction;
            case 'looks_size': return Math.round(owner.size);
            case 'sound_volume': return owner.volume;
            case 'looks_costumenumbername':
            case 'looks_backdropnumbername':
                return record.params?.NUMBER_NAME === 'name' ? owner.currentCostume.name : owner.costumeIndex + 1;
            default: return undefined;
            }
        };
        const readList = (record, owner, entry = null) => {
            const list = entry ? entry.list : owner.listById(record.id);
            if (!list) return undefined;
            const length = owner.listLength(list), old = current.shown.get(record.id);
            if (old && old.length === length && length > LONG_LIST && current.frame % 15) return old;
            const items = owner.readListItems(list, 0, length);
            if (old && old.length === length && items.every((item, index) => Object.is(item, old[index]))) return old;
            current.shown.set(record.id, items);
            return items;
        };
        let visibleEntries = null;
        let visibleState = null;
        let visibleVersion = -1;
        let visibleSize = -1;
        const entries = () => {
            const state = runtime._monitorState;
            const version = monitorStructureVersion(state);
            const size = state.map.size;
            if (visibleEntries && visibleState === state && visibleVersion === version && visibleSize === size) return visibleEntries;
            visibleState = state;
            visibleVersion = version;
            visibleSize = size;
            visibleEntries = [];
            for (const record of state.map.values()) {
                if (!record.visible) continue;
                const owner = find(record);
                visibleEntries.push({
                    record,
                    owner,
                    variable: owner && record.opcode === 'data_variable' ? owner.variableById(record.id) : null,
                    list: owner && record.opcode === 'data_listcontents' ? owner.listById(record.id) : null,
                });
            }
            return visibleEntries;
        };
        return {
            update() {
                for (const entry of entries()) {
                    const {record, owner} = entry;
                    const value = owner && read(record, owner, entry);
                    if (value !== undefined && !Object.is(value, record.value)) {
                        if (record.mode !== 'slider' && sameMonitorText(value, record.value)) record.value = value;
                        else runtime.requestUpdateMonitor({id: record.id, value});
                    }
                }
            },
            setVisible(id, visible) {
                quietly(() => runtime.monitorBlocks.changeBlock({id, element: 'checkbox', value: visible}, runtime));
            },
        };
    }

    // ---- The glow around running scripts

    // The compiler lists each sprite's hats in the order of the project data.
    function topsOf(current) {
        if (current.tops) return current.tops;
        const tops = current.tops = new Map();
        const byTarget = new Map();
        for (const script of current.twin.scripts) {
            if (!byTarget.has(script.target)) byTarget.set(script.target, []);
            byTarget.get(script.target).push(script);
        }
        for (const [index, scripts] of byTarget) {
            const {target} = current.pairs[index];
            const hats = Object.values(target.blocks._blocks).filter(block => block.topLevel && HAT_OPCODES[block.opcode]);
            if (hats.length !== scripts.length || !hats.every((hat, i) => HAT_OPCODES[hat.opcode] === scripts[i].hat)) continue;
            hats.forEach((hat, i) => tops.set(scripts[i].index, hat.id));
        }
        return tops;
    }

    function showGlows(next) {
        for (const id of glowing) if (!next.includes(id)) runtime.glowScript(id, false);
        for (const id of next) if (!glowing.includes(id)) runtime.glowScript(id, true);
        glowing = next;
    }

    function glow(done) {
        const {twin} = session;
        const index = session.pairs.findIndex(pair => pair.target === runtime._editingTarget);
        if (index < 0) return showGlows([]);
        const tops = topsOf(session);
        const next = new Set();
        const mark = script => {
            // A "when timer > …" hat is asked every frame, which is not running.
            if (script.target === index && script.hat !== 'greater' && tops.has(script.index)) next.add(tops.get(script.index));
        };
        for (const {script} of twin.threads) mark(script);
        done.forEach(mark);
        showGlows([...next]);
    }

    // ---- Every frame

    const original = {
        step: runtime._step.bind(runtime),
        interpolate: runtime._renderInterpolatedPositions.bind(runtime),
        greenFlag: runtime.greenFlag.bind(runtime),
        stopAll: runtime.stopAll.bind(runtime),
        startHats: runtime.startHats.bind(runtime),
        toggleScript: runtime.toggleScript.bind(runtime),
        precompile: runtime.precompile?.bind(runtime),
        toJSON: vm.toJSON.bind(vm),
        saveProjectSb3: vm.saveProjectSb3.bind(vm),
        postIOData: vm.postIOData.bind(vm),
        postSpriteInfo: vm.postSpriteInfo.bind(vm),
        setVariableValue: vm.setVariableValue.bind(vm),
        startDrag: vm.startDrag.bind(vm),
        stopDrag: vm.stopDrag.bind(vm),
        quit: vm.quit.bind(vm),
        attachRenderer: vm.attachRenderer.bind(vm),
    };

    // The engine path never waits for scratch-vm's deferred player data.
    async function precompileOnVm() {
        await prepareFallback();
        original.precompile?.();
    }

    function step() {
        const paused = Boolean(runtime.ioDevices.clock._paused);
        if (paused) {
            pausedAt ||= Date.now();
            return;
        }
        if (pausedAt) {
            pausedFor += Date.now() - pausedAt;
            pausedAt = 0;
        }
        const guests = runtime.threads.length > 0;
        if (revision !== session.revision && !guests && session.twin.threads.length === 0) {
            // Edited, and nothing is running any more: the editor's own stage shows the edit.
            detach();
            return original.step();
        }
        follow(session);
        if (!session) return original.step();
        const current = session, {twin, interpolator} = current;
        // Wait for the GPU instead of running ahead of it, so that what is shown stays current.
        if (twin.held || ((!interpolator || interpolator.behind) && renderer.isBehind())) return;
        if (guests || runtime.threadMap.size) {
            runtime.threads = runtime.threads.filter(thread => !thread.isKilled);
            runtime.updateThreadMap();
        }
        runtime.emit('BEFORE_EXECUTE');
        const guestsDone = guests ? runGuests() : [];
        if (interpolator) interpolator.remember();
        // Pointer lock deliberately moves scratch-vm's mouse object without posting canvas
        // coordinates (it may also leave the stage rectangle). Mirror those direct mutations
        // here; ordinary canvas input has already reached the engine through postIOData.
        const mouse = runtime.ioDevices.mouse;
        if (mouse) {
            const mouseX = mouse._scratchX;
            const mouseY = mouse._scratchY;
            if (!mouseCanvasInput && (mouseX !== lastMouseScratchX || mouseY !== lastMouseScratchY)) {
                twin.input.mouseScratch(mouseX, mouseY, undefined, {unbounded: true});
            }
            lastMouseScratchX = mouseX;
            lastMouseScratchY = mouseY;
            mouseCanvasInput = false;
        }
        current.stepTime = performance.now();
        current.frame++;
        if (current.frame === 1) perfMark('blood-first-step-start');
        // The scripts that finished during this frame.
        const done = twin.step() ?? [];
        if (current.frame === 1) perfMark('blood-first-step-end');
        if (interpolator) interpolator.compare();
        else renderer.submit();
        runtime.emit('AFTER_EXECUTE');
        if (session !== current) return;

        runtime._cloneCounter = twin.cloneCounter;
        if (guests || runtime._scriptGlowsPreviousFrame.length) runtime._updateGlows(guestsDone);
        let runningScripts = runtime.threads.length + guestsDone.length;
        for (const {script} of twin.threads) if (script.hat !== 'greater') runningScripts++;
        for (const script of done) if (script.hat !== 'greater') runningScripts++;
        runtime._emitProjectRunStatus(runningScripts);
        for (const [variable, last] of current.cloud) {
            const value = current.pairs[0].twin.readVariable(variable);
            if (Object.is(value, last)) continue;
            current.cloud.set(variable, value);
            runtime.ioDevices.cloud.requestUpdateVariable(variable.name, value);
        }
        if (inEditor()) {
            glow(done);
            const time = performance.now();
            if (time - lastPane >= PANE_INTERVAL) {
                lastPane = time;
                pull(false);
            }
        }
        if (runtime._refreshTargets) {
            runtime.emit('TARGETS_UPDATE', false);
            runtime._refreshTargets = false;
        }
        if (runtime._monitorState.dirty) {
            runtime.emit('MONITORS_UPDATE', runtime._monitorState.shallowClone());
            runtime._monitorState.dirty = false;
        }
        if (twin.errors.length > current.errors) {
            console.warn('[FastWarp]', ...twin.errors.slice(current.errors, current.errors + 3));
            current.errors = twin.errors.length;
        }
    }

    // ---- What the editor calls

    function start(current) {
        current.twin.greenFlag();
        runtime.ioDevices.clock.resetProjectTimer();
        runtime.emit('PROJECT_START');
        perfMark('blood-flag-started');
    }

    async function greenFlag(retries = 0) {
        const turn = ++flagTurn;
        stopWarmup('flag');
        const reason = whyNot();
        if (session && !reason && session.revision === revision) return start(session);
        if (session) {
            session.twin.stopAll();
            detach();
        } else original.stopAll();
        if (reason || refused.revision === revision) {
            await prepareFallback();
            return original.greenFlag();
        }
        flagPreparing++;
        flagWaiting = turn;
        try {
            perfMark('blood-flag-prepare-start');
            const next = await prepare();
            perfMark('blood-flag-prepared');
            if (turn !== flagTurn) return;
            // It may have been edited in the meantime. A retry is only worthwhile while the
            // project keeps changing underneath the compile; otherwise scratch-vm takes over
            // rather than looping silently.
            if (!next) {
                if (refused.revision !== revision && retries < 8) return greenFlag(retries + 1);
                if (refused.revision !== revision) console.warn('[FastWarp] the project changed under every compile; scratch-vm runs it');
                await prepareFallback();
                return original.greenFlag();
            }
            await next.ready;
            perfMark('blood-flag-ready');
            if (turn !== flagTurn) return;
            if (next.disposed || next.state !== state()) {
                if (retries < 8) return greenFlag(retries + 1);
                console.warn('[FastWarp] the project changed under every compile; scratch-vm runs it');
                await prepareFallback();
                return original.greenFlag();
            }
            // The context went away while the project was loading: scratch-vm runs it now, and the
            // engine takes it back on a later green flag once the context has returned.
            if (contextLost) {
                await prepareFallback();
                return original.greenFlag();
            }
            if (next.precompiled) {
                try {
                    syncPrecompiledState(next);
                } catch (error) {
                    next.disposed = true;
                    next.twin.dispose?.();
                    next.audio.dispose();
                    refuse(String(error?.message ?? error));
                    await prepareFallback();
                    return original.greenFlag();
                }
            }
            next.audio.begin();
            perfMark('blood-flag-audio');
            attach(next);
            perfMark('blood-flag-attached');
            start(next);
        } finally {
            if (flagWaiting === turn) flagWaiting = 0;
            flagPreparing--;
            notifySettled();
        }
    }

    function toggleScript(topBlockId, options = {}) {
        if (!session) return original.toggleScript(topBlockId, options);
        const {twin} = session;
        const target = options.target ?? runtime._editingTarget;
        const index = session.pairs.findIndex(pair => pair.target === target);
        if (index >= 0 && revision === session.revision && twin.threads.length > 0) {
            const script = twin.scripts.find(each => each.target === index && topsOf(session).get(each.index) === topBlockId);
            if (script && script.hat !== 'greater') {
                const owner = session.pairs[index].twin;
                const running = twin.threads.filter(thread => thread.script === script && thread.target === owner && thread.alive);
                if (running.length) for (const thread of running) twin.scheduler._stopThread(thread);
                else twin.scheduler._pushThread(script, owner, {stackClick: true});
                return;
            }
        }
        if (twin.threads.length === 0) detach();
        return original.toggleScript(topBlockId, options);
    }

    function startHats(opcode, fields, target) {
        if (!session) return original.startHats(opcode, fields, target);
        const {twin} = session;
        if (opcode === 'event_whenkeypressed') twin.startHats('key', fields.KEY_OPTION);
        else if (opcode === 'event_whenbroadcastreceived') twin.startHats('broadcast', fields.BROADCAST_OPTION);
        else if (opcode === 'event_whenbackdropswitchesto') twin.startHats('backdrop', fields.BACKDROP);
        else if (opcode === 'event_whenthisspriteclicked' || opcode === 'event_whenstageclicked') {
            const clicked = picked && !picked.disposed ? picked : twin.getTargetForStage();
            if (clicked.isStage === (opcode === 'event_whenstageclicked')) twin.startHats('click', null, clicked);
        }
        return [];
    }

    function pressKey({twin}, {key, isDown}) {
        const name = tools.domKeyToScratch(key);
        const scratch = name.length === 1 ? name.toUpperCase() : name;
        if (!scratch) return;
        const {input} = twin;
        if (isDown) {
            input.lastKeyPressed = name;
            input.keys.add(scratch);
        } else input.keys.delete(scratch);
        input.updateKeyByte(scratch);
    }

    function postIOData(device, data) {
        if (session && !pausedAt) {
            const {twin} = session;
            if (device === 'mouse' && typeof data.x === 'number' && data.canvasWidth > 0) {
                mouseCanvasInput = true;
                twin.input.mouseCanvas(data.x, data.y, undefined, data.canvasWidth, data.canvasHeight);
            }
            if (device === 'mouse' && typeof data.isDown !== 'undefined') {
                twin.input.isDown = Boolean(data.isDown);
                twin.values.writeI32(twin.ioPtr + 16, data.isDown ? 1 : 0);
            }
            if (device === 'keyboard' && data.key) pressKey(session, data);
        }
        // scratch-vm asks what is under a click only to start scripts.
        clicking = true;
        try {
            original.postIOData(device, data);
        } finally {
            clicking = false;
        }
        if (session && !pausedAt && device === 'mouse' && typeof data.x !== 'number') {
            // Pointer lock and some input addons move scratch-vm's mouse object without sending
            // canvas coordinates. Mirror the resulting Scratch coordinates into the engine too.
            const mouse = runtime.ioDevices.mouse;
            session.twin.input.mouseScratch(mouse._scratchX, mouse._scratchY, undefined, {unbounded: true});
        }
        if (session && !pausedAt && device === 'mouseWheel') {
            session.twin.input.wheel(data.deltaY);
        }
        if (session && device === 'cloud' && data.varUpdate) {
            for (const variable of session.cloud.keys()) {
                if (variable.name !== data.varUpdate.name) continue;
                const stage = runtime.getTargetForStage();
                pushVariable(stage, variable.id);
                session.cloud.set(variable, stage.variables[variable.id].value);
            }
        }
    }

    function wrapRenderer(render) {
        const methods = {};
        for (const name of ['resize', 'pick', 'extractColor', 'extractDrawableScreenSpace', 'getBounds', 'requestSnapshot']) {
            methods[name] = render[name].bind(render);
        }
        const fresh = drawable => {
            const target = session && runtime.targets.find(each => each.drawableID === drawable);
            if (!target) return;
            pull(false);
            quietly(() => target.updateAllDrawableProperties());
        };
        render.resize = (width, height) => {
            methods.resize(width, height);
            size = [width, height];
            if (!session) return;
            renderer.resize(width, height);
            paint();
        };
        render.pick = (x, y, ...rest) => {
            if (!session || !size) return methods.pick(x, y, ...rest);
            const {twin} = session;
            const pointers = twin.targetPointersBackToFront();
            const lowest = clicking ? twin.input.lowestAnswer(pointers) : 0;
            const at = lowest < 0 ? -1 : renderer.pick(twin.memory,
                Math.floor(twin.stageWidth * ((x / size[0]) - 0.5)),
                Math.ceil(twin.stageHeight * (0.5 - (y / size[1]))), pointers, lowest);
            picked = twin.targetFromPtr(pointers[at]) ?? twin.getTargetForStage();
            if (picked.isStage) return -1;
            const {target} = session.pairs.find(pair => pair.twin === picked.original);
            target.x = picked.x;
            target.y = picked.y;
            target.draggable = picked.draggable;
            return target.drawableID;
        };
        render.extractDrawableScreenSpace = drawable => {
            fresh(drawable);
            return methods.extractDrawableScreenSpace(drawable);
        };
        render.getBounds = drawable => {
            // Everything scratch-vm runs itself asks for this too, with numbers that are current.
            if (session && !runtime.sequencer.activeThread && !quiet) fresh(drawable);
            return methods.getBounds(drawable);
        };
        render.extractColor = (x, y, radius) => {
            if (!session || !size) return methods.extractColor(x, y, radius);
            const {twin} = session;
            const side = radius * 2;
            const picture = document.createElement('canvas');
            picture.width = picture.height = side;
            const context = picture.getContext('2d');
            const [scaleX, scaleY] = [canvas.width / twin.stageWidth, canvas.height / twin.stageHeight];
            context.fillStyle = 'white';
            context.fillRect(0, 0, side, side);
            paint();
            context.drawImage(canvas,
                (Math.round(twin.stageWidth * x / size[0]) - radius) * scaleX,
                (Math.round(twin.stageHeight * y / size[1]) - radius) * scaleY,
                side * scaleX, side * scaleY, 0, 0, side, side);
            const {data} = context.getImageData(0, 0, side, side);
            const at = ((radius * side) + radius) * 4;
            return {
                data: new Uint8Array(data.buffer), width: side, height: side,
                color: {r: data[at], g: data[at + 1], b: data[at + 2], a: data[at + 3]},
            };
        };
        render.requestSnapshot = callback => {
            if (!session) return methods.requestSnapshot(callback);
            // Costumes open when they are first shown. The stage keeps its last picture until then,
            // but a snapshot is taken once, so it waits for them.
            const {twin} = session;
            const missing = renderer.missingImages(twin.memory, twin.cmdPtr, twin.targetPointersBackToFront());
            if (missing) return void missing.then(() => render.requestSnapshot(callback));
            paint();
            callback(canvas.toDataURL());
        };
    }

    const api = {
        running: false,
        /** The canvas people see. */
        get canvas() { return session ? canvas : vm.renderer.canvas; },
        /** 'bloodwarp', or why scratch-vm is running the project. */
        get status() {
            if (session) return 'bloodwarp';
            return whyNot() ?? (refused.revision === revision ? refused.reason : 'idle');
        },
        /** Whether the green flag will (try to) use BloodWarp. */
        get willRun() { return !whyNot() && refused.revision !== revision; },
        /** Keeps the project on the canvas it is on, for recordings. */
        hold(value) { held = value; },
        pull,
        populateLists,
        pushVariable: (target, id) => session && pushVariable(target, id),
        session: () => session,
        setProjectBytes(read) {
            projectBytesSource = read ? {state: state(), read} : null;
        },
        /** Where a start is stuck, for regression tests. */
        debug: () => ({
            state: state(), revision, drift, refused: {...refused},
            flagWaiting, flagTurn, flagPreparing, prepared: Boolean(prepared),
            compileStage: compile.stage || null, compileNulls: compile.nulls || 0,
            session: Boolean(session), contextLost, broken, enabled,
        }),
    };
    if (!enabled) return api;

    // scratch-vm keeps the videoSensing extension once a project has used it, and turns the camera
    // on for every project loaded afterwards. Projects without its blocks must not ask for it.
    // This listener runs before the extension's own, which is added when the extension loads.
    const videoDevice = runtime.ioDevices.video;
    let cameraAllowed = true;
    if (videoDevice) {
        const enableVideo = videoDevice.enableVideo;
        videoDevice.enableVideo = function () { return cameraAllowed ? enableVideo.call(this) : null; };
        runtime.on('PROJECT_LOADED', () => {
            cameraAllowed = usesVideoSensing();
            if (!cameraAllowed) videoDevice.disableVideo();
            queueMicrotask(() => { cameraAllowed = true; });
        });
    }

    runtime._step = function () {
        if (session) return step();
        // The flag has stopped every script, and the project starts once the engine is ready. A "when timer >"
        // hat would start again meanwhile and change the numbers the engine has just taken over, every time.
        if (flagWaiting && flagWaiting === flagTurn) return;
        original.step();
        // Scripts that scratch-vm ran have changed the project's numbers.
        if (runtime._nonMonitorThreadCount > 0) drift++;
    };
    runtime._renderInterpolatedPositions = function () {
        if (!session) return original.interpolate();
        const {interpolator, stepTime} = session;
        if (!interpolator || pausedAt) return;
        const time = (performance.now() - stepTime) * runtime.frameLoop.framerate / 1000;
        interpolator.draw(Math.max(0, Math.min(1, time)));
    };
    runtime.greenFlag = greenFlag;
    runtime.stopAll = () => {
        flagTurn++;
        if (!session) return original.stopAll();
        const {twin} = session;
        runtime.threads = [];
        runtime.updateThreadMap();
        twin.stopAll();
        twin.requestRedraw();
        if (pausedAt) paint();
    };
    runtime.toggleScript = toggleScript;
    runtime.startHats = startHats;
    runtime.precompile = () => {
        if (!api.willRun) return void precompileOnVm();
        prepare().then(next => {
            if (!next && refused.revision === revision && runtime.threads.length === 0) precompileOnVm();
        });
    };
    vm.toJSON = (...options) => {
        // Saving does not need extension implementations, only the block records; restore those
        // synchronously before scratch-vm serializes its targets.
        hydrateLazyVmBlocksNow(vm);
        hydrateLazyVmListsNow(vm);
        pull(true);
        return original.toJSON(...options);
    };
    vm.rwHydrateProjectData = async () => {
        await hydrateLazyVmBlocks(vm);
        await hydrateLazyVmLists(vm);
    };
    vm.saveProjectSb3 = async type => {
        await vm.rwHydrateProjectData();
        return original.saveProjectSb3(type);
    };
    vm.postIOData = postIOData;
    vm.postSpriteInfo = data => {
        if (!session) return original.postSpriteInfo(data);
        const target = vm._dragTarget ?? vm.editingTarget;
        const twin = vm._dragTarget && dragged && !dragged.disposed ? dragged : pairOf(target)?.twin;
        quietly(() => original.postSpriteInfo(data));
        for (const key of ['x', 'y']) if (typeof data[key] === 'number') target[key] = data[key];
        pushLook(target, new Set(Object.keys(data)), twin);
    };
    vm.setVariableValue = (targetId, id, value) => {
        const known = original.setVariableValue(targetId, id, value);
        if (known && session) {
            pushVariable(runtime.getTargetById(targetId), id);
        } else if (known) {
            // A monitor edited before the compile must not be represented by the untouched
            // container bytes. Treat it like a drifted number so an in-flight compile is retried.
            projectBytesSource = null;
            drift++;
        }
        return known;
    };
    vm.startDrag = id => {
        original.startDrag(id);
        if (!session || !vm._dragTarget) return;
        const twin = pairOf(vm._dragTarget)?.twin;
        dragged = picked?.original === twin ? picked : twin;
        if (!dragged) return;
        dragged.dragging = true;
        session.twin.layer(dragged, 0, 0);
    };
    vm.stopDrag = id => {
        original.stopDrag(id);
        if (dragged) dragged.dragging = false;
        dragged = null;
    };
    vm.quit = () => {
        flagTurn++;
        detach();
        forget();
        delete vm._rwLazyLists;
        delete vm._rwLazyBlockExtensions;
        projectBytesSource = null;
        revision++;
        return original.quit();
    };
    vm.attachRenderer = render => {
        detach();
        original.attachRenderer(render);
        wrapRenderer(render);
    };
    wrapRenderer(vm.renderer);
    runtime.on('PROJECT_CHANGED', () => { if (!quiet) revision++; });
    runtime.on('PROJECT_LOADED', () => {
        revision++;
        if (!precompiledSignature) {
            const candidate = typeof packagedPrecompiled === 'function' ? packagedPrecompiled() : packagedPrecompiled;
            if (candidate) precompiledSignature = projectSignature(runtime);
        }
    });
    runtime.fontManager?.on('change', () => { if (!quiet) revision++; });
    runtime.on('ANSWER', answer => {
        if (!session) return;
        session.question = null;
        session.twin.submitAnswer(answer);
    });
    // These listeners were added before the renderer's own (it is made later), so the renderer
    // answers second: it cancels the loss and rebuilds on the restore. The redraw therefore waits
    // for a later task. While the context is gone the session keeps running on the renderer's CPU
    // side; it is handed to scratch-vm only when no restore comes within RESTORE_WAIT visible ms.
    canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        if (contextLost) return;
        contextLost = true;
        broken = true;
        stopRestoreClock();
        lostLeft = RESTORE_WAIT;
        armRestoreClock();
    });
    canvas.addEventListener('webglcontextrestored', () => {
        contextLost = false;
        broken = false;
        stopRestoreClock();
        lostLeft = RESTORE_WAIT;
        setTimeout(() => {
            if (!contextLost && session && renderer && !renderer._lost && !renderer._disposed) paint();
        }, 0);
    });
    document.addEventListener('visibilitychange', () => {
        if (!contextLost || !session) return;
        if (pageVisible()) armRestoreClock();
        else pauseRestoreClock();
    });
    return api;
}
