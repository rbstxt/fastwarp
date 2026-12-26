#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Measures the editor with a very large project (the "editor-large" suite).
//
// Two generated projects: a large one (60 sprites, one with 5000 blocks and 200 costumes) and a
// small control (3 sprites, 20 blocks, 2 costumes). Both builds are served on loopback and
// measured in alternating order (A B B A ...) in fresh browser contexts on one runner.
//
// Measured actions: startup, project load until the editor takes input, selecting the heavy
// sprite from the sprite list, dragging one block, scrolling and pinch-zooming the block area,
// switching Code/Costumes/Sounds tabs, and the JS heap afterwards. For every action the script
// records wall time, rAF callback durations (grouped by frame), Long Tasks entries (longest
// main-thread task), UI spans (app-ui, asset-list, ...) and wasm linear memory.
//
// Optional CPU profile (CDP Profiler) of selected scenes:
//   EDITOR_LARGE_PROFILE=load,selectHeavy   scenes to profile
//   EDITOR_LARGE_PROFILE_ONLY=head          only this side (default head)

import {createHash} from 'node:crypto';
import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from '../pixeldiff/node_modules/playwright/index.mjs';
import {makeZip} from '../e2e/fixtures.mjs';
import {serveDist} from './startup-server.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '../..');
const requirePng = createRequire(join(repoRoot, 'tools/pixeldiff/package.json'));
const {PNG} = requirePng('pngjs');

const VIEWPORT = {width: 1280, height: 720};
const TIMEOUT = 60_000;
const PROFILE_SCENES = new Set((process.env.EDITOR_LARGE_PROFILE || '').split(',').map(s => s.trim()).filter(Boolean));
const PROFILE_ONLY = process.env.EDITOR_LARGE_PROFILE_ONLY || 'head';

const FIXTURES = {
    large: {
        key: 'large',
        label: '大きな作品',
        sprites: 60,
        stacks: 25,
        stackLength: 200,
        costumes: 200,
        sounds: 2,
        variables: 10,
    },
    small: {
        key: 'small',
        label: '小さな作品（対照）',
        sprites: 3,
        stacks: 2,
        stackLength: 10,
        costumes: 2,
        sounds: 2,
        variables: 3,
    },
};

const DISABLED_ADDONS = Object.fromEntries([
    'editor-devtools', 'find-bar', 'middle-click-popup', 'jump-to-def', 'reorder-custom-inputs',
    'editor-searchable-dropdowns', 'drag-drop', 'pause', 'mute-project', 'color-picker',
    'onion-skinning', 'bitmap-copy', 'paint-skew', 'pick-colors-from-stage', 'folders',
    'block-switching', 'block-cherry-picking', 'move-to-top-bottom', 'block-duplicate',
    'rename-broadcasts', 'editor-comment-previews',
].map(id => [id, {enabled: false}]));

const WORKSPACE_CLIP = {x: 310, y: 92, width: 472, height: 628};
const LEFT_CLIP = {x: 0, y: 92, width: 782, height: 628};
const CODE_TAB = {x: 48, y: 74};
const COSTUME_TAB = {x: 148, y: 74};
const SOUNDS_TAB = {x: 253, y: 74};
const START_TILE = {x: 834, y: 604};
const HEAVY_TILE = {x: 912, y: 604};
const BLOCK_DRAG_FROM = {x: 377, y: 134};
const BLOCK_DRAG_TO = {x: 487, y: 224};
const WORKSPACE_CENTER = {x: 620, y: 400};
const EMPTY_WORKSPACE_POINT = {x: 700, y: 300};

const SCENES = [
    'startup', 'load', 'selectHeavy', 'blockDrag', 'workspaceScroll', 'workspaceZoom',
    'tabCostumes', 'tabSounds', 'tabCode',
];

function makeWav(seconds, frequency) {
    const rate = 8000;
    const samples = Math.floor(rate * seconds);
    const data = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
        const value = Math.round(Math.sin((i / rate) * frequency * Math.PI * 2) * 4000);
        data.writeInt16LE(value, i * 2);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(data.length, 40);
    return {buffer: Buffer.concat([header, data]), rate, sampleCount: samples};
}

function buildFixture(options) {
    const {key, sprites, stacks, stackLength, costumes, sounds, variables} = options;
    const files = new Map();
    const addAsset = (data, format) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const assetId = createHash('md5').update(buffer).digest('hex');
        const md5ext = `${assetId}.${format}`;
        if (!files.has(md5ext)) files.set(md5ext, buffer);
        return {assetId, md5ext, dataFormat: format};
    };

    const heavyCostumes = [];
    for (let i = 0; i < costumes; i++) {
        const width = 48 + (i % 5) * 8;
        const height = 48 + (i % 3) * 8;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
            `viewBox="0 0 ${width} ${height}"><rect x="2" y="2" width="${width - 4}" ` +
            `height="${height - 4}" fill="hsl(${(i * 37) % 360},65%,55%)"/>` +
            `<circle cx="${width / 2}" cy="${height / 2}" r="${Math.min(width, height) / 5}" ` +
            'fill="#ffffff"/></svg>';
        heavyCostumes.push({
            ...addAsset(svg, 'svg'),
            name: `Costume ${i + 1}`,
            bitmapResolution: 1,
            rotationCenterX: width / 2,
            rotationCenterY: height / 2,
        });
    }
    const spriteCostume = {
        ...addAsset(
            '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
            '<rect width="32" height="32" fill="#4c97ff"/></svg>',
            'svg',
        ),
        name: 'Sprite Costume',
        bitmapResolution: 1,
        rotationCenterX: 16,
        rotationCenterY: 16,
    };
    const backdropCostume = {
        ...addAsset(
            '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">' +
            '<rect width="480" height="360" fill="#ffffff"/></svg>',
            'svg',
        ),
        name: 'Backdrop',
        bitmapResolution: 1,
        rotationCenterX: 240,
        rotationCenterY: 180,
    };

    const heavySounds = [];
    for (let i = 0; i < sounds; i++) {
        const wav = makeWav(0.15 + i * 0.05, 330 + i * 110);
        heavySounds.push({
            ...addAsset(wav.buffer, 'wav'),
            name: `Sound ${i + 1}`,
            format: '',
            rate: wav.rate,
            sampleCount: wav.sampleCount,
        });
    }

    const stageVariables = {};
    for (let i = 0; i < variables; i++) {
        stageVariables[`gvar${i}`] = [`Global ${i}`, i];
    }

    const blocks = {};
    for (let s = 0; s < stacks; s++) {
        const hatId = `hv_hat_${s}`;
        blocks[hatId] = {
            opcode: 'event_whenflagclicked',
            next: stackLength > 1 ? `hv_set_${s}_0` : null,
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 40 + s * 220,
            y: 40 + (s % 3) * 90,
        };
        for (let k = 0; k < stackLength - 1; k++) {
            const id = `hv_set_${s}_${k}`;
            const varIndex = (s * 7 + k) % variables;
            blocks[id] = {
                opcode: 'data_setvariableto',
                next: k < stackLength - 2 ? `hv_set_${s}_${k + 1}` : null,
                parent: k === 0 ? hatId : `hv_set_${s}_${k - 1}`,
                inputs: {VALUE: [1, [10, String((s + k) % 97)]]},
                fields: {VARIABLE: [`Global ${varIndex}`, `gvar${varIndex}`]},
                shadow: false,
                topLevel: false,
            };
        }
    }
    let primitiveInputs = 0;
    for (const block of Object.values(blocks)) {
        for (const input of Object.values(block.inputs || {})) {
            if (Array.isArray(input) && input[0] === 1) primitiveInputs += 1;
        }
    }
    const heavyBlocks = Object.keys(blocks).length;
    const heavyVmBlocks = heavyBlocks + primitiveInputs;

    const targets = [{
        isStage: true,
        name: 'Stage',
        variables: stageVariables,
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [backdropCostume],
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
    }];
    for (let i = 0; i < sprites; i++) {
        const heavy = i === 1;
        const name = i === 0 ? 'Start Sprite' : heavy ? 'Heavy Sprite' : `Sprite ${String(i + 1).padStart(3, '0')}`;
        targets.push({
            isStage: false,
            name,
            variables: {},
            lists: {},
            broadcasts: {},
            blocks: heavy ? blocks : {},
            comments: {},
            currentCostume: 0,
            costumes: heavy ? heavyCostumes : [spriteCostume],
            sounds: heavy ? heavySounds : [],
            volume: 100,
            layerOrder: i + 1,
            visible: true,
            x: 0,
            y: 0,
            size: 100,
            direction: 90,
            draggable: false,
            rotationStyle: 'all around',
        });
    }

    const project = {
        targets,
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp editor-large benchmark'},
    };
    const entries = [{name: 'project.json', data: Buffer.from(JSON.stringify(project), 'utf8')}];
    for (const [name, data] of files) entries.push({name, data});
    const bytes = makeZip(entries);
    return {
        bytes,
        info: {
            key,
            sprites,
            targets: sprites + 1,
            heavySprite: 'Heavy Sprite',
            heavyBlocks,
            heavyVmBlocks,
            heavyStacks: stacks,
            heavyStackLength: stackLength,
            heavyCostumes: costumes,
            heavySounds: sounds,
            globalVariables: variables,
            blocks: {hat0: 'hv_hat_0'},
        },
    };
}

// Runs in every page before the app. Records rAF callback durations grouped by frame, Long
// Tasks entries, UI span counts and durations, wasm linear memories, scroll offsets and a
// two-frame editor-ready timestamp for startup.
function installProbe() {
    if (window.__uiSpeed) return;
    const S = {
        scene: 'startup',
        frames: [],
        sceneOpen: {scene: 'startup', index: 0, spanStart: {}, spanStartMs: {}, longStart: 0, invokeStart: 0, pollStart: {workspaceUpdate: 0, targetsUpdate: 0}},
        memories: [],
        maxWasmTotal: 0,
        maxWasmByScene: {startup: 0},
        readyAt: null,
        readyStreak: 0,
        scrollSeen: new Set(),
        scrollOffsets: new Map(),
        spanCounts: {},
        spanMs: {},
        longTasks: [],
        pollCounts: {workspaceUpdate: 0, targetsUpdate: 0},
        invokes: [],
        inputAt: null,
    };
    window.__uiSpeed = S;
    window.addEventListener('pointerdown', () => {
        S.inputAt = performance.now();
    }, true);
    window.__rustwarpScrollSeen = S.scrollSeen;
    window.__rustwarpScrollOffsets = S.scrollOffsets;
    window.__rustwarpScrollOffset = (name, offset) => {
        S.scrollOffsets.set(name, offset);
    };
    window.__rustwarpScrollPerf = (name, start, end) => {
        S.scrollSeen.add(name);
        S.spanCounts[name] = (S.spanCounts[name] || 0) + 1;
        S.spanMs[name] = (S.spanMs[name] || 0) + Math.max(0, end - start);
    };
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                S.longTasks.push({start: entry.startTime, dur: entry.duration});
            }
        }).observe({entryTypes: ['longtask']});
    } catch {
        // Long Tasks API unavailable
    }

    const isMemory = value => {
        try {
            return Boolean(value && typeof value === 'object' &&
                value.buffer instanceof ArrayBuffer && typeof value.grow === 'function');
        } catch {
            return false;
        }
    };
    const addMemory = memory => {
        if (isMemory(memory) && !S.memories.includes(memory)) S.memories.push(memory);
        S.sampleMemory();
    };
    const trackExports = instance => {
        if (!instance || !instance.exports) return;
        for (const key of Object.keys(instance.exports)) {
            try {
                addMemory(instance.exports[key]);
            } catch {
                // ignore getters that throw
            }
        }
    };
    S.sampleMemory = () => {
        let max = 0;
        for (const memory of S.memories) {
            try {
                if (memory.buffer.byteLength > max) max = memory.buffer.byteLength;
            } catch {
                // ignore detached buffers
            }
        }
        if (max > S.maxWasmTotal) S.maxWasmTotal = max;
        if (S.scene !== 'between' && (!(S.scene in S.maxWasmByScene) || max > S.maxWasmByScene[S.scene])) {
            S.maxWasmByScene[S.scene] = max;
        }
        return max;
    };
    try {
        const OriginalMemory = WebAssembly.Memory;
        WebAssembly.Memory = new Proxy(OriginalMemory, {
            construct(target, args, newTarget) {
                const memory = Reflect.construct(target, args, newTarget);
                addMemory(memory);
                return memory;
            },
        });
    } catch {}
    try {
        const OriginalInstance = WebAssembly.Instance;
        WebAssembly.Instance = new Proxy(OriginalInstance, {
            construct(target, args, newTarget) {
                const instance = Reflect.construct(target, args, newTarget);
                trackExports(instance);
                return instance;
            },
        });
    } catch {}
    for (const name of ['instantiateStreaming', 'instantiate']) {
        try {
            const original = WebAssembly[name];
            if (typeof original !== 'function') continue;
            WebAssembly[name] = function (...args) {
                const result = original.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.then(value => {
                        trackExports(value && value.instance ? value.instance : value);
                        return value;
                    });
                }
                trackExports(result && result.instance ? result.instance : result);
                return result;
            };
        } catch {}
    }

    const wrapHost = host => {
        if (!host || typeof host !== 'object' || host.__uiSpeedPollWrapped) return;
        host.__uiSpeedPollWrapped = true;
        if (typeof host.poll === 'function') {
            const originalPoll = host.poll.bind(host);
            host.poll = () => {
                const output = originalPoll();
                if (typeof output === 'string') {
                    if (output.includes('"workspaceUpdate"')) S.pollCounts.workspaceUpdate += 1;
                    if (output.includes('"targetsUpdate"')) S.pollCounts.targetsUpdate += 1;
                }
                return output;
            };
        }
        if (typeof host.pollBinary === 'function') {
            const originalPollBinary = host.pollBinary.bind(host);
            host.pollBinary = () => {
                const output = originalPollBinary();
                if (output && output.byteLength) {
                    try {
                        const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
                        let pos = 0;
                        const u32 = () => {
                            const value = view.getUint32(pos, true);
                            pos += 4;
                            return value;
                        };
                        const skipBytes = () => {
                            const length = u32();
                            pos += length;
                        };
                        while (pos < output.byteLength) {
                            const tag = output[pos++];
                            if (tag === 1) {
                                S.pollCounts.workspaceUpdate += 1;
                                skipBytes();
                                skipBytes();
                            } else if (tag === 2) {
                                skipBytes();
                                u32();
                                skipBytes();
                                u32();
                                u32();
                                skipBytes();
                            } else if (tag === 3) {
                                skipBytes();
                                u32();
                                skipBytes();
                                u32();
                                const channels = u32();
                                for (let i = 0; i < channels; i++) {
                                    const samples = u32();
                                    pos += samples * 4;
                                }
                            } else if (tag === 4) {
                                skipBytes();
                                u32();
                                skipBytes();
                                u32();
                                u32();
                                u32();
                                const samples = u32();
                                pos += samples * 4;
                            } else if (tag === 5) {
                                skipBytes();
                            } else {
                                break;
                            }
                        }
                    } catch {
                        // Truncated or unknown frame: leave the counts as they are.
                    }
                }
                return output;
            };
        }
    };
    try {
        let hostValue;
        Object.defineProperty(window, 'rustwarpHost', {
            configurable: true,
            enumerable: true,
            get() {
                return hostValue;
            },
            set(value) {
                hostValue = value;
                wrapHost(value);
            },
        });
    } catch {}

    const originalRaf = window.requestAnimationFrame.bind(window);
    let insideRaf = 0;
    const waiters = [];
    let flushTimer = 0;
    const flushWaiters = () => {
        flushTimer = 0;
        const pending = waiters.splice(0);
        for (const resolve of pending) resolve();
    };
    const scheduleFlush = () => {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = setTimeout(flushWaiters, 0);
    };
    S.waitFrames = count => new Promise(resolve => {
        let left = Math.max(1, Number(count) || 1);
        const step = () => {
            left -= 1;
            if (left <= 0) resolve();
            else waiters.push(step);
        };
        waiters.push(step);
    });
    S.checkReady = () => {
        try {
            const ui = document.getElementById('rustwarp-canvas');
            const stage = document.getElementById('stage-canvas');
            return Boolean(
                ui && ui.width > 0 && ui.height > 0 &&
                stage && stage.width > 0 && stage.height > 0 && stage.offsetWidth > 0 &&
                window.rustwarpHost && window.vm && window.vm.runtime &&
                Array.isArray(window.vm.runtime.targets) && window.vm.runtime.targets.length >= 1 &&
                !document.getElementById('rustwarp-splash'),
            );
        } catch {
            return false;
        }
    };
    window.requestAnimationFrame = function (callback) {
        if (typeof callback !== 'function') return originalRaf(callback);
        return originalRaf(timestamp => {
            const started = performance.now();
            const uiBefore = S.spanCounts['app-ui'] || 0;
            let failure = null;
            insideRaf += 1;
            try {
                callback(timestamp);
            } catch (error) {
                failure = error;
            } finally {
                insideRaf -= 1;
            }
            const ended = performance.now();
            try {
                const painted = (S.spanCounts['app-ui'] || 0) > uiBefore;
                S.frames.push({scene: S.scene, ts: timestamp, t0: started, dur: ended - started, painted, source: 'raf'});
                S.sampleMemory();
                if (S.scene === 'startup' && S.readyAt === null) {
                    if (S.checkReady()) {
                        S.readyStreak += 1;
                        if (S.readyStreak >= 2) S.readyAt = performance.now();
                    } else {
                        S.readyStreak = 0;
                    }
                }
            } finally {
                scheduleFlush();
            }
            if (failure) throw failure;
        });
    };
    try {
        if (typeof window.ResizeObserver === 'function') {
            const OriginalResizeObserver = window.ResizeObserver;
            window.ResizeObserver = class extends OriginalResizeObserver {
                constructor(callback) {
                    super((entries, observer) => {
                        if (insideRaf > 0) return callback(entries, observer);
                        const started = performance.now();
                        const uiBefore = S.spanCounts['app-ui'] || 0;
                        let failure = null;
                        try {
                            callback(entries, observer);
                        } catch (error) {
                            failure = error;
                        }
                        const ended = performance.now();
                        try {
                            const painted = (S.spanCounts['app-ui'] || 0) > uiBefore;
                            S.frames.push({scene: S.scene, ts: ended, t0: started, dur: ended - started, painted, source: 'resize'});
                            S.sampleMemory();
                        } finally {
                            scheduleFlush();
                        }
                        if (failure) throw failure;
                    });
                }
            };
        }
    } catch {}
    S.begin = name => {
        S.scene = name;
        S.sceneOpen = {
            scene: name,
            index: S.frames.length,
            spanStart: {...S.spanCounts},
            spanStartMs: {...S.spanMs},
            longStart: S.longTasks.length,
            invokeStart: S.invokes.length,
            pollStart: {...S.pollCounts},
        };
        S.maxWasmByScene[name] = 0;
        S.sampleMemory();
    };
    S.end = name => {
        const open = S.sceneOpen;
        S.scene = 'between';
        S.sceneOpen = null;
        const frames = [];
        if (open && open.scene === name) {
            for (let i = open.index; i < S.frames.length; i++) {
                const frame = S.frames[i];
                if (frame.scene === name) frames.push({
                    ts: frame.ts,
                    t0: frame.t0,
                    dur: frame.dur,
                    painted: frame.painted !== false,
                    source: frame.source,
                });
            }
        }
        S.sampleMemory();
        const spans = {};
        if (open) {
            for (const key of Object.keys(S.spanCounts)) {
                const count = S.spanCounts[key] - (open.spanStart[key] || 0);
                if (count > 0) {
                    spans[key] = {
                        count,
                        ms: (S.spanMs[key] || 0) - (open.spanStartMs[key] || 0),
                    };
                }
            }
        }
        const longTasks = open ? S.longTasks.slice(open.longStart) : [];
        return {
            name,
            frames,
            maxWasm: S.maxWasmByScene[name] || 0,
            spans,
            longTasks,
            invokes: open ? S.invokes.slice(open.invokeStart).map(item => item.method) : [],
            poll: open ? {
                workspaceUpdate: S.pollCounts.workspaceUpdate - open.pollStart.workspaceUpdate,
                targetsUpdate: S.pollCounts.targetsUpdate - open.pollStart.targetsUpdate,
            } : {workspaceUpdate: 0, targetsUpdate: 0},
            readyAt: S.readyAt,
            now: performance.now(),
        };
    };
}

function installHostProbes() {
    const host = window.rustwarpHost;
    const S = window.__uiSpeed;
    if (!host || !S) return false;
    if (host.__uiSpeedWrapped) return true;
    host.__uiSpeedWrapped = true;
    if (host.addons && typeof host.addons.invoke === 'function') {
        const originalInvoke = host.addons.invoke.bind(host.addons);
        host.addons.invoke = (method, args) => {
            S.invokes.push({method: String(method), t: performance.now()});
            return originalInvoke(method, args);
        };
    }
    return true;
}

function waitForLoadCondition(want) {
    const vm = window.vm;
    if (!vm || !vm.runtime || !Array.isArray(vm.runtime.targets)) return false;
    const targets = vm.runtime.targets;
    if (targets.length !== want.targets) return false;
    const heavy = targets.find(target => target.sprite && target.sprite.name === want.heavyName);
    if (!heavy) return false;
    const blocks = heavy.blocks && heavy.blocks._blocks ? Object.keys(heavy.blocks._blocks).length : 0;
    if (blocks !== want.blocks) return false;
    if (typeof heavy.getCostumes === 'function' && heavy.getCostumes().length !== want.heavyCostumes) return false;
    if (typeof heavy.getSounds === 'function' && heavy.getSounds().length !== want.heavySounds) return false;
    const stage = typeof vm.runtime.getTargetForStage === 'function'
        ? vm.runtime.getTargetForStage()
        : targets.find(target => target.isStage);
    if (!stage) return false;
    const stageVariables = Object.values(stage.variables || {});
    if (stageVariables.length !== want.variables) return false;
    return true;
}

function percentile(sorted, p) {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    const position = (sorted.length - 1) * p;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function frameStats(frames) {
    const valid = frames.filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
    if (!valid.length) return {count: 0, p50: null, p95: null, max: null, mean: null};
    const total = valid.reduce((sum, value) => sum + value, 0);
    return {
        count: valid.length,
        p50: percentile(valid, 0.5),
        p95: percentile(valid, 0.95),
        max: valid[valid.length - 1],
        mean: total / valid.length,
    };
}

function groupFrames(frames, {paintedOnly = true} = {}) {
    const byTimestamp = new Map();
    for (const frame of frames) {
        if (!Number.isFinite(frame.dur)) continue;
        if (paintedOnly && frame.painted === false) continue;
        byTimestamp.set(frame.ts, (byTimestamp.get(frame.ts) || 0) + frame.dur);
    }
    return [...byTimestamp.values()];
}

function pixelDiff(before, after) {
    const a = PNG.sync.read(before);
    const b = PNG.sync.read(after);
    if (a.width !== b.width || a.height !== b.height) {
        throw new Error(`screenshot size changed: ${a.width}x${a.height} -> ${b.width}x${b.height}`);
    }
    let changed = 0;
    for (let i = 0; i < a.data.length; i += 4) {
        const diff = Math.abs(a.data[i] - b.data[i]) +
            Math.abs(a.data[i + 1] - b.data[i + 1]) +
            Math.abs(a.data[i + 2] - b.data[i + 2]) +
            Math.abs(a.data[i + 3] - b.data[i + 3]);
        if (diff > 24) changed += 1;
    }
    return {changed, total: a.width * a.height};
}

const launchArgs = (process.env.GPU_ARGS?.trim() ||
    '--use-angle=swiftshader --enable-unsafe-swiftshader --enable-unsafe-webgpu ' +
    '--enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader ' +
    '--ignore-gpu-blocklist').split(/\s+/).filter(Boolean).concat(['--enable-precise-memory-info']);

async function newContext(browser, origin, addons) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en-US',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    await context.route(/^https:\/\//, route => route.abort());
    await context.addInitScript(installProbe);
    await context.addInitScript(({addons}) => {
        try {
            localStorage.setItem('tw:language', 'en');
            localStorage.setItem('tw:addons', JSON.stringify(addons));
        } catch {
            // storage unavailable: addons keep their defaults
        }
    }, {addons});
    return context;
}

function attachDiagnostics(page) {
    const diagnostics = {pageErrors: [], consoleErrors: []};
    page.on('pageerror', error => diagnostics.pageErrors.push(String(error?.stack || error)));
    page.on('console', message => {
        if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
    });
    return diagnostics;
}

async function waitUntil(page, fn, arg, {timeoutMs = 30_000, interval = 25, label = 'condition'} = {}) {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
        try {
            const value = await page.evaluate(fn, arg);
            if (value) return value;
        } catch (error) {
            lastError = error;
        }
        await delay(interval);
    }
    throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function waitFrames(page, count = 1) {
    await page.evaluate(n => window.__uiSpeed.waitFrames(n), count);
}

async function beginScene(page, name) {
    await page.evaluate(scene => window.__uiSpeed.begin(scene), name);
}

async function endScene(page, name) {
    return page.evaluate(scene => window.__uiSpeed.end(scene), name);
}

async function wheelBurst(page, {x, y, count, deltaY, deltaX = 0, ctrlKey = false, intervalMs = 32}) {
    await page.evaluate(async ({x, y, count, deltaY, deltaX, ctrlKey, intervalMs}) => {
        const canvas = document.getElementById('rustwarp-canvas');
        for (let i = 0; i < count; i++) {
            canvas.dispatchEvent(new WheelEvent('wheel', {
                clientX: x,
                clientY: y,
                deltaX,
                deltaY,
                ctrlKey,
                deltaMode: 0,
                bubbles: true,
                cancelable: true,
            }));
            await new Promise(resolve => setTimeout(resolve, intervalMs));
        }
    }, {x, y, count, deltaY, deltaX, ctrlKey, intervalMs});
}

async function scrollLong(page, {x, y, deltaY, targetFrames, maxMs, intervalMs = 24}) {
    return page.evaluate(async ({x, y, deltaY, targetFrames, maxMs, intervalMs}) => {
        const S = window.__uiSpeed;
        const scene = S.scene;
        const painted = () => S.frames.filter(frame => frame.scene === scene && frame.painted === true).length;
        const canvas = document.getElementById('rustwarp-canvas');
        const start = performance.now();
        let sent = 0;
        while (performance.now() - start < maxMs) {
            const step = sent % 50 < 30 ? deltaY : -deltaY;
            canvas.dispatchEvent(new WheelEvent('wheel', {
                clientX: x,
                clientY: y,
                deltaX: 0,
                deltaY: step,
                ctrlKey: false,
                deltaMode: 0,
                bubbles: true,
                cancelable: true,
            }));
            sent += 1;
            await new Promise(resolve => setTimeout(resolve, intervalMs));
            if (painted() >= targetFrames) break;
        }
        return {sent, painted: painted(), elapsedMs: performance.now() - start};
    }, {x, y, deltaY, targetFrames, maxMs, intervalMs});
}

async function readHeap(page) {
    return page.evaluate(() => {
        const memory = performance.memory;
        return memory ? {
            used: memory.usedJSHeapSize,
            total: memory.totalJSHeapSize,
            limit: memory.jsHeapSizeLimit,
        } : null;
    });
}

function profileTop(profile, limit = 14) {
    const nodes = new Map(profile.nodes.map(node => [node.id, node]));
    const self = new Map();
    const samples = profile.samples || [];
    const deltas = profile.timeDeltas || [];
    let total = 0;
    for (let i = 0; i < samples.length; i++) {
        const node = nodes.get(samples[i]);
        const delta = Math.max(0, deltas[i] || 0);
        if (!node) continue;
        total += delta;
        const frame = node.callFrame;
        const key = `${frame.functionName || '(anonymous)'} @ ${frame.url || ''}:${frame.lineNumber + 1}`;
        self.set(key, (self.get(key) || 0) + delta);
    }
    const rows = [...self.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([name, micros]) => ({
            name,
            ms: +(micros / 1000).toFixed(2),
            pct: total > 0 ? +(micros * 100 / total).toFixed(1) : 0,
        }));
    return {totalMs: +(total / 1000).toFixed(1), rows};
}

async function measureFixture(browser, {side, pair, origin, fixture, outputDir, iteration, profile}) {
    const want = {
        targets: fixture.info.targets,
        heavyName: fixture.info.heavySprite,
        blocks: fixture.info.heavyVmBlocks,
        heavyCostumes: fixture.info.heavyCostumes,
        heavySounds: fixture.info.heavySounds,
        variables: fixture.info.globalVariables,
    };
    const key = fixture.info.key;
    const result = {scenes: {}, checks: {}, heap: {}};
    let activePage = null;
    let activeScene = `${key}:startup`;
    const fail = async error => {
        if (activePage) {
            const path = join(outputDir, `failure-${side}-${iteration}-${key}-${activeScene}.png`);
            await activePage.screenshot({path, timeout: 10_000}).catch(() => {});
        }
        throw new Error(`${side} sample ${iteration} [${activeScene}]: ${error.message}`, {cause: error});
    };

    const context = await newContext(browser, origin, DISABLED_ADDONS);
    try {
        const page = await context.newPage();
        activePage = page;
        const diagnostics = attachDiagnostics(page);
        let cdp = null;
        if (profile.size) {
            cdp = await context.newCDPSession(page);
            await cdp.send('Profiler.enable');
            await cdp.send('Profiler.setSamplingInterval', {interval: 200});
        }
        const profileBegin = async scene => {
            if (cdp && profile.has(scene)) await cdp.send('Profiler.start');
        };
        const profileEnd = async scene => {
            if (!cdp || !profile.has(scene)) return null;
            const {profile: data} = await cdp.send('Profiler.stop');
            await writeFile(join(outputDir, `profile-${side}-${iteration}-${key}-${scene}.json`), JSON.stringify(data));
            return profileTop(data);
        };

        // Startup.
        activeScene = `${key}:startup`;
        await page.goto(`${origin}/editor.html?nosw=1`, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitUntil(page, () => Boolean(window.__uiSpeed && window.__uiSpeed.readyAt !== null), null,
            {timeoutMs: 90_000, interval: 25, label: `${side} editor ready`});
        await waitFrames(page, 2);
        const startupScene = await endScene(page, 'startup');
        const readyAt = startupScene.readyAt;
        const startupFrames = groupFrames(startupScene.frames.filter(frame => frame.t0 <= readyAt));
        if (!startupFrames.length) throw new Error('startup recorded no animation frames before ready');
        if (diagnostics.pageErrors.length) throw new Error(`page error during startup: ${diagnostics.pageErrors[0]}`);
        result.scenes.startup = {wallMs: readyAt, frames: startupFrames, maxWasm: startupScene.maxWasm};
        result.checks.startup = {readyAtMs: +readyAt.toFixed(1), frames: startupFrames.length};
        result.heap.startup = await readHeap(page);

        const probed = await page.evaluate(installHostProbes);
        if (!probed) throw new Error('host probes could not be installed');

        // Load: from reading the project file to the editor taking input.
        activeScene = `${key}:load`;
        await waitFrames(page, 2);
        const pollBefore = await page.evaluate(() => ({...window.__uiSpeed.pollCounts}));
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'load');
        await profileBegin('load');
        await page.locator('#project-file').setInputFiles({
            name: `editor-large-${key}.sb3`,
            mimeType: 'application/octet-stream',
            buffer: fixture.bytes,
        });
        try {
            await waitUntil(page, waitForLoadCondition, want, {
                timeoutMs: 90_000, interval: 25, label: `${side} ${key} project load`,
            });
            await waitUntil(page, before => window.__uiSpeed.pollCounts.workspaceUpdate > before.workspaceUpdate,
                pollBefore, {timeoutMs: 30_000, interval: 25, label: `${side} ${key} workspace update`});
        } catch (error) {
            const state = await page.evaluate(() => {
                const vm = window.vm;
                const targets = vm?.runtime?.targets || [];
                const heavy = targets.find(target => target.sprite && target.sprite.name === 'Heavy Sprite');
                return {
                    targets: targets.length,
                    heavyBlocks: heavy ? Object.keys(heavy.blocks?._blocks || {}).length : null,
                    heavyCostumes: heavy?.getCostumes?.().length ?? null,
                    heavySounds: heavy?.getSounds?.().length ?? null,
                    variables: Object.values(vm?.runtime?.getTargetForStage()?.variables || {}).length,
                    editing: vm?.editingTarget?.sprite?.name,
                    poll: {...window.__uiSpeed.pollCounts},
                };
            }).catch(evaluateError => ({evaluateError: evaluateError.message}));
            throw new Error(`${error.message}; project state ${JSON.stringify(state)}`);
        }
        await waitFrames(page, 2);
        const loadScene = await endScene(page, 'load');
        const loadProfile = await profileEnd('load');
        const loadReadyMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const state = await page.evaluate(() => {
            const vm = window.vm;
            const targets = vm.runtime.targets;
            const byName = name => targets.find(target => target.sprite && target.sprite.name === name);
            const heavy = byName('Heavy Sprite');
            const start = byName('Start Sprite');
            const stage = targets.find(target => target.isStage);
            return {
                targetCount: targets.length,
                heavyId: heavy?.id,
                startId: start?.id,
                stageId: stage?.id,
                editingId: vm.editingTarget?.id,
                heavyBlocks: heavy ? Object.keys(heavy.blocks?._blocks || {}).length : 0,
                heavyCostumes: heavy?.getCostumes?.().length ?? 0,
                heavySounds: heavy?.getSounds?.().length ?? 0,
                variables: Object.values(stage?.variables || {}).length,
            };
        });
        if (state.targetCount !== want.targets || state.heavyBlocks !== want.blocks ||
            state.heavyCostumes !== want.heavyCostumes || state.heavySounds !== want.heavySounds ||
            state.variables !== want.variables) {
            throw new Error(`loaded project does not match the fixture: ${JSON.stringify(state)}`);
        }
        // The editor takes input: a click on empty workspace produces a painted frame.
        await page.mouse.click(EMPTY_WORKSPACE_POINT.x, EMPTY_WORKSPACE_POINT.y);
        const inputResult = await page.evaluate(async () => {
            const S = window.__uiSpeed;
            const inputAt = S.inputAt;
            for (let i = 0; i < 240; i++) {
                const frame = S.frames.find(f => f.t0 >= inputAt && f.painted === true);
                if (frame) {
                    return {latencyMs: frame.t0 + frame.dur - inputAt, totalMs: frame.t0 + frame.dur - S.wallStart};
                }
                await S.waitFrames(1);
            }
            return null;
        });
        if (!inputResult) throw new Error('the editor did not repaint after a click on the workspace');
        result.scenes.load = {
            wallMs: loadReadyMs,
            inputWallMs: inputResult.totalMs,
            inputLatencyMs: inputResult.latencyMs,
            frames: groupFrames(loadScene.frames),
            maxWasm: loadScene.maxWasm,
            spans: loadScene.spans,
            longTasks: loadScene.longTasks,
            profile: loadProfile,
        };
        result.checks.load = {
            readyMs: +loadReadyMs.toFixed(1),
            inputWallMs: +inputResult.totalMs.toFixed(1),
            inputLatencyMs: +inputResult.latencyMs.toFixed(1),
            targets: state.targetCount,
            heavyBlocks: state.heavyBlocks,
            heavyCostumes: state.heavyCostumes,
            heavySounds: state.heavySounds,
            variables: state.variables,
        };
        result.heap.load = await readHeap(page);

        // Establish Start Sprite as the selected target before measuring the heavy selection.
        if (state.editingId !== state.startId) {
            await page.evaluate(id => window.vm.setEditingTarget(id), state.startId);
            await waitUntil(page, id => window.vm?.editingTarget?.id === id, state.startId,
                {timeoutMs: 10_000, interval: 25, label: `${side} Start Sprite selection`});
            await waitFrames(page, 4);
        }

        // Select the heavy sprite from the sprite list.
        activeScene = `${key}:selectHeavy`;
        await page.mouse.move(620, 30);
        await waitFrames(page, 2);
        const workspaceBefore = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const selectPollBefore = await page.evaluate(() => ({...window.__uiSpeed.pollCounts}));
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'selectHeavy');
        await profileBegin('selectHeavy');
        await page.mouse.click(HEAVY_TILE.x, HEAVY_TILE.y);
        const selected = await page.evaluate(async ({heavyId, pollBefore}) => {
            const S = window.__uiSpeed;
            for (let i = 0; i < 600; i++) {
                if (window.vm.editingTarget?.id === heavyId &&
                    S.pollCounts.workspaceUpdate > pollBefore.workspaceUpdate &&
                    S.pollCounts.targetsUpdate > pollBefore.targetsUpdate) {
                    return true;
                }
                await S.waitFrames(1);
            }
            return false;
        }, {heavyId: state.heavyId, pollBefore: selectPollBefore});
        if (!selected) {
            const now = await page.evaluate(() => ({
                editing: window.vm?.editingTarget?.id,
                poll: {...window.__uiSpeed.pollCounts},
            }));
            throw new Error(`selecting Heavy Sprite did not deliver a workspace update: ${JSON.stringify(now)}`);
        }
        await waitFrames(page, 2);
        // Deferred layout catch-up paints a few more frames after the workspace update; wait
        // until the editor has been quiet for a while so those frames are part of the scene.
        await page.evaluate(async () => {
            const S = window.__uiSpeed;
            const paintedCount = () => S.frames.filter(frame => frame.painted === true).length;
            let last = paintedCount();
            let changedAt = performance.now();
            const deadline = performance.now() + 6000;
            while (performance.now() < deadline) {
                await S.waitFrames(1);
                const now = paintedCount();
                if (now !== last) {
                    last = now;
                    changedAt = performance.now();
                } else if (performance.now() - changedAt >= 300) {
                    break;
                }
            }
        });
        const selectScene = await endScene(page, 'selectHeavy');
        const selectProfile = await profileEnd('selectHeavy');
        const selectWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const workspaceAfter = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const workspaceChanged = pixelDiff(workspaceBefore, workspaceAfter);
        if (workspaceChanged.changed < 2000) {
            throw new Error(`workspace pixels barely changed after selecting Heavy Sprite (${workspaceChanged.changed})`);
        }
        result.scenes.selectHeavy = {
            wallMs: selectWallMs,
            frames: groupFrames(selectScene.frames),
            maxWasm: selectScene.maxWasm,
            spans: selectScene.spans,
            longTasks: selectScene.longTasks,
            profile: selectProfile,
        };
        result.checks.selectHeavy = {
            wallMs: +selectWallMs.toFixed(1),
            workspaceChangedPixels: workspaceChanged.changed,
            poll: selectScene.poll,
        };
        result.heap.selectHeavy = await readHeap(page);

        // Drag the first stack's hat block.
        activeScene = `${key}:blockDrag`;
        const blockId = fixture.info.blocks.hat0;
        const blockBefore = await page.evaluate(id => {
            const block = window.vm.editingTarget.blocks._blocks[id];
            return block ? {x: block.x, y: block.y} : null;
        }, blockId);
        if (!blockBefore || !Number.isFinite(blockBefore.x) || !Number.isFinite(blockBefore.y)) {
            throw new Error(`heavy hat block ${blockId} has no coordinates before drag: ${JSON.stringify(blockBefore)}`);
        }
        await page.mouse.move(BLOCK_DRAG_FROM.x, BLOCK_DRAG_FROM.y);
        await waitFrames(page, 1);
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'blockDrag');
        await profileBegin('blockDrag');
        await page.mouse.down();
        await waitFrames(page, 1);
        await page.mouse.move(BLOCK_DRAG_TO.x, BLOCK_DRAG_TO.y, {steps: 8});
        await waitFrames(page, 1);
        await page.mouse.up();
        await waitFrames(page, 3);
        const dragScene = await endScene(page, 'blockDrag');
        const dragProfile = await profileEnd('blockDrag');
        const dragWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const blockAfter = await page.evaluate(id => {
            const block = window.vm.editingTarget.blocks._blocks[id];
            return block ? {x: block.x, y: block.y} : null;
        }, blockId);
        const moved = blockAfter
            ? Math.abs(blockAfter.x - blockBefore.x) + Math.abs(blockAfter.y - blockBefore.y)
            : 0;
        if (!(moved >= 20)) {
            throw new Error(`dragging block ${blockId} did not move it: ${JSON.stringify(blockBefore)} -> ${JSON.stringify(blockAfter)}`);
        }
        result.scenes.blockDrag = {
            wallMs: dragWallMs,
            frames: groupFrames(dragScene.frames),
            maxWasm: dragScene.maxWasm,
            spans: dragScene.spans,
            longTasks: dragScene.longTasks,
            profile: dragProfile,
        };
        result.checks.blockDrag = {blockId, from: blockBefore, to: blockAfter, moved: +moved.toFixed(1)};
        result.heap.blockDrag = await readHeap(page);

        // Pan the workspace with the wheel.
        activeScene = `${key}:workspaceScroll`;
        await page.mouse.move(WORKSPACE_CENTER.x, WORKSPACE_CENTER.y);
        await waitFrames(page, 2);
        const scrollBefore = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'workspaceScroll');
        await profileBegin('workspaceScroll');
        const scrollInfo = await scrollLong(page, {
            x: WORKSPACE_CENTER.x, y: WORKSPACE_CENTER.y, deltaY: 30,
            targetFrames: 40, maxMs: 15_000, intervalMs: 20,
        });
        await waitFrames(page, 2);
        const scrollScene = await endScene(page, 'workspaceScroll');
        const scrollProfile = await profileEnd('workspaceScroll');
        const scrollWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const scrollAfter = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const scrollDiff = pixelDiff(scrollBefore, scrollAfter);
        if (scrollDiff.changed < 1000) {
            throw new Error(`workspace wheel did not pan the workspace (changed ${scrollDiff.changed} px)`);
        }
        result.scenes.workspaceScroll = {
            wallMs: scrollWallMs,
            frames: groupFrames(scrollScene.frames),
            maxWasm: scrollScene.maxWasm,
            spans: scrollScene.spans,
            longTasks: scrollScene.longTasks,
            profile: scrollProfile,
        };
        result.checks.workspaceScroll = {
            changedPixels: scrollDiff.changed,
            paintedFrames: groupFrames(scrollScene.frames).length,
            wheelEvents: scrollInfo.sent,
            scrollMs: +scrollInfo.elapsedMs.toFixed(0),
        };
        result.heap.workspaceScroll = await readHeap(page);

        // Pinch zoom (ctrl+wheel) over the block area.
        activeScene = `${key}:workspaceZoom`;
        await page.mouse.move(WORKSPACE_CENTER.x, WORKSPACE_CENTER.y);
        await waitFrames(page, 2);
        const zoomBefore = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'workspaceZoom');
        await profileBegin('workspaceZoom');
        await wheelBurst(page, {x: WORKSPACE_CENTER.x, y: WORKSPACE_CENTER.y, count: 8, deltaY: -40, ctrlKey: true, intervalMs: 32});
        await delay(200);
        await waitFrames(page, 2);
        const zoomScene = await endScene(page, 'workspaceZoom');
        const zoomProfile = await profileEnd('workspaceZoom');
        const zoomWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const zoomAfter = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const zoomDiff = pixelDiff(zoomBefore, zoomAfter);
        if (zoomDiff.changed < 300) {
            throw new Error(`pinch zoom did not zoom the block area (changed ${zoomDiff.changed} px)`);
        }
        result.scenes.workspaceZoom = {
            wallMs: zoomWallMs,
            frames: groupFrames(zoomScene.frames),
            maxWasm: zoomScene.maxWasm,
            spans: zoomScene.spans,
            longTasks: zoomScene.longTasks,
            profile: zoomProfile,
        };
        result.checks.workspaceZoom = {
            changedPixels: zoomDiff.changed,
            paintedFrames: groupFrames(zoomScene.frames).length,
        };
        result.heap.workspaceZoom = await readHeap(page);

        // Switch tabs: Code -> Costumes -> Sounds -> Code.
        const switchTab = async (scene, point, {span, clip, minDiff}) => {
            activeScene = `${key}:${scene}`;
            await page.mouse.move(620, 30);
            await waitFrames(page, 2);
            const before = await page.screenshot({clip, timeout: TIMEOUT});
            await beginScene(page, scene);
            await profileBegin(scene);
            const spanBefore = await page.evaluate(name => window.__uiSpeed.spanCounts[name] || 0, span || '');
            await page.mouse.click(point.x, point.y);
            if (span) {
                await waitUntil(page, ({name, before}) => (window.__uiSpeed.spanCounts[name] || 0) > before,
                    {name: span, before: spanBefore}, {timeoutMs: 30_000, interval: 10, label: `${side} ${key} ${scene} span ${span}`});
            }
            await waitFrames(page, 3);
            const data = await endScene(page, scene);
            const tabProfile = await profileEnd(scene);
            const wallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.inputAt);
            const after = await page.screenshot({clip, timeout: TIMEOUT});
            const diff = pixelDiff(before, after);
            if (diff.changed < minDiff) {
                throw new Error(`${scene} did not change the panel (${diff.changed} px)`);
            }
            result.scenes[scene] = {
                wallMs,
                frames: groupFrames(data.frames),
                maxWasm: data.maxWasm,
                spans: data.spans,
                longTasks: data.longTasks,
                profile: tabProfile,
            };
            result.checks[scene] = {wallMs: +wallMs.toFixed(1), changedPixels: diff.changed, spans: data.spans};
            result.heap[scene] = await readHeap(page);
        };
        await switchTab('tabCostumes', COSTUME_TAB, {span: 'asset-list:costume', clip: LEFT_CLIP, minDiff: 2000});
        await switchTab('tabSounds', SOUNDS_TAB, {span: 'asset-list:sound', clip: LEFT_CLIP, minDiff: 2000});
        await switchTab('tabCode', CODE_TAB, {span: null, clip: LEFT_CLIP, minDiff: 2000});
        activeScene = `${key}:tabs`;
        result.heap.afterTabs = await readHeap(page);
        result.maxWasmTotal = await page.evaluate(() => window.__uiSpeed.maxWasmTotal);
        if (diagnostics.pageErrors.length) {
            throw new Error(`page errors: ${diagnostics.pageErrors.join(' | ')}`);
        }
    } catch (error) {
        await fail(error);
    } finally {
        await context.close().catch(() => {});
    }
    return result;
}

async function measureSample(browser, {side, pair, origin, fixtures, outputDir, iteration}) {
    const profile = side === PROFILE_ONLY || PROFILE_ONLY === 'both' ? PROFILE_SCENES : new Set();
    const sample = {side, pair, iteration, fixtures: {}, errors: []};
    const started = Date.now();
    for (const fixture of [fixtures.large, fixtures.small]) {
        const key = fixture.info.key;
        // Startup is the same app launch; measure it once, on the large page.
        const part = await measureFixture(browser, {
            side, pair, origin, fixture, outputDir, iteration, profile,
        });
        if (key === 'small') delete part.scenes.startup;
        sample.fixtures[key] = part;
    }
    sample.seconds = +((Date.now() - started) / 1000).toFixed(1);
    for (const part of Object.values(sample.fixtures)) {
        for (const [scene, data] of Object.entries(part.scenes)) {
            const stats = frameStats(data.frames);
            data.frameCount = stats.count;
            data.p50 = stats.p50;
            data.p95 = stats.p95;
            data.frameMax = stats.max;
            data.longestTask = data.longTasks?.length ? Math.max(...data.longTasks.map(t => t.dur)) : 0;
            data.longTaskCount = data.longTasks?.length || 0;
            data.frames = data.frames.map(value => +value.toFixed(3));
        }
    }
    return sample;
}

function median(values) {
    const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!valid.length) return null;
    const middle = Math.floor(valid.length / 2);
    return valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2;
}

function fmt(value, digits = 2) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return value.toFixed(digits);
}

function ratio(base, head) {
    if (!Number.isFinite(base) || !Number.isFinite(head) || head === 0) return '—';
    return `${(base / head).toFixed(2)}×`;
}

function buildSummary({baseSha, headSha, browserVersion, platform, pairs, samples, fixtures, failure, profile}) {
    const lines = [];
    lines.push('## FastWarp editor-large');
    lines.push('');
    lines.push(`- base: \`${baseSha}\`, head: \`${headSha}\``);
    lines.push(`- ${platform}, Chromium ${browserVersion}, 1280×720 DPR 1, en-US, light, addons off`);
    lines.push(`- ${pairs} pairs (${samples.filter(s => s.side === 'base').length} base + ${samples.filter(s => s.side === 'head').length} head samples), alternating order A B B A …; fresh browser context per sample.`);
    lines.push('- 指標: wall = 操作開始から操作完了（描画済みフレーム）まで; frame = rAF コールバック内の JS + wasm 実行時間; longest = Long Tasks API の最長タスク (ms); heap = performance.memory.usedJSHeapSize (MiB).');
    lines.push('- 比 = base ÷ head (1 超で head が速い)。値はサンプルごとの中央値の中央値。');
    lines.push('');
    for (const key of ['large', 'small']) {
        const fixture = fixtures[key];
        lines.push(`### ${fixture.label}: ${fixture.info.sprites} スプライト / 重いスプライト ${fixture.info.heavyBlocks} ブロック / コスチューム ${fixture.info.heavyCostumes} / 音 ${fixture.info.heavySounds} (sb3 ${(fixture.bytes.length / 1024).toFixed(0)} KiB)`);
        lines.push('');
        lines.push('| 操作 | base wall (ms) | head wall (ms) | 比 | base frame p50 / p95 / max (ms) | head frame p50 / p95 / max (ms) | base 最長タスク (ms) | head 最長タスク (ms) |');
        lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
        for (const scene of SCENES) {
            if (key === 'small' && scene === 'startup') continue;
            const metric = (side, fn) => median(samples.filter(s => s.side === side && s.fixtures[key]?.scenes[scene])
                .map(s => fn(s.fixtures[key].scenes[scene])));
            const wallOf = data => scene === 'load' ? data.inputWallMs : data.wallMs;
            const baseWall = metric('base', wallOf);
            const headWall = metric('head', wallOf);
            const baseFrames = ['p50', 'p95', 'frameMax'].map(k => fmt(metric('base', d => d[k])));
            const headFrames = ['p50', 'p95', 'frameMax'].map(k => fmt(metric('head', d => d[k])));
            lines.push(`| ${scene} | ${fmt(baseWall, 1)} | ${fmt(headWall, 1)} | ${ratio(baseWall, headWall)} | ${baseFrames.join(' / ')} | ${headFrames.join(' / ')} | ${fmt(metric('base', d => d.longestTask), 1)} | ${fmt(metric('head', d => d.longestTask), 1)} |`);
        }
        lines.push('');
    }
    lines.push('### JS ヒープ (usedJSHeapSize, MiB)');
    lines.push('');
    lines.push('| 時点 | base | head | 比 |');
    lines.push('| --- | ---: | ---: | ---: |');
    const heapPoints = [
        ['large', 'startup'], ['large', 'load'], ['large', 'selectHeavy'], ['large', 'blockDrag'],
        ['large', 'workspaceScroll'], ['large', 'workspaceZoom'], ['large', 'tabCostumes'],
        ['large', 'tabSounds'], ['large', 'tabCode'], ['large', 'afterTabs'],
        ['small', 'load'], ['small', 'selectHeavy'], ['small', 'tabCode'], ['small', 'afterTabs'],
    ];
    for (const [key, point] of heapPoints) {
        const value = side => median(samples.filter(s => s.side === side).map(s => {
            const heap = s.fixtures[key]?.heap?.[point];
            return heap ? heap.used / (1024 * 1024) : null;
        }));
        const base = value('base');
        const head = value('head');
        lines.push(`| ${key} ${point} | ${fmt(base)} | ${fmt(head)} | ${ratio(base, head)} |`);
    }
    lines.push('');
    lines.push('### 操作が起きたことの確認');
    lines.push('');
    for (const side of ['base', 'head']) {
        const first = samples.find(s => s.side === side);
        if (!first) continue;
        const checks = Object.entries(first.fixtures).map(([key, part]) => `${key}: ${JSON.stringify(part.checks)}`).join(' / ');
        lines.push(`- ${side}: ${checks}`);
    }
    lines.push('');
    if (profile.size) {
        lines.push('### CPU プロファイル (CDP Profiler, self time)');
        lines.push('');
        for (const key of ['large', 'small']) {
            for (const scene of SCENES) {
                const sample = samples.find(s => s.side === PROFILE_ONLY && s.fixtures[key]?.scenes[scene]?.profile);
                if (!sample) continue;
                const top = sample.fixtures[key].scenes[scene].profile;
                lines.push(`**${key} ${scene}** (${top.totalMs} ms)`);
                lines.push('');
                lines.push('| 関数 | self ms | % |');
                lines.push('| --- | ---: | ---: |');
                for (const row of top.rows) lines.push(`| \`${row.name.replace(/\|/g, '\\|')}\` | ${row.ms} | ${row.pct} |`);
                lines.push('');
            }
        }
    }
    if (failure) {
        lines.push(`**FAILED**: ${failure}`);
    }
    return lines.join('\n') + '\n';
}

async function main() {
    const args = process.argv.slice(2);
    let pairsArg = null;
    for (const arg of args) {
        if (arg.startsWith('--pairs=')) pairsArg = arg.slice('--pairs='.length);
    }
    const pairs = Number(process.env.UI_SPEED_PAIRS ?? pairsArg ?? 3);
    if (!Number.isInteger(pairs) || pairs < 1 || pairs > 20) {
        throw new Error(`pairs must be an integer from 1 to 20, got ${pairs}`);
    }
    const baseDir = resolve(process.env.UI_SPEED_BASE ?? 'perf-dist/base');
    const headDir = resolve(process.env.UI_SPEED_HEAD ?? 'perf-dist/head');
    const outputDir = resolve(process.env.UI_SPEED_OUTPUT ?? 'perf-results/ui');
    const baseSha = process.env.UI_SPEED_BASE_SHA ?? 'base';
    const headSha = process.env.UI_SPEED_HEAD_SHA ?? 'head';
    await mkdir(outputDir, {recursive: true});
    const fixtures = {};
    for (const [key, options] of Object.entries(FIXTURES)) {
        fixtures[key] = buildFixture(options);
        await writeFile(join(outputDir, `fixture-${key}.json`), JSON.stringify({
            info: fixtures[key].info, bytes: fixtures[key].bytes.length,
        }, null, 2) + '\n');
    }
    await writeFile(join(outputDir, 'samples.jsonl'), '');

    const servers = {base: await serveDist(baseDir), head: await serveDist(headDir)};
    let browser = null;
    let browserVersion = 'unknown';
    let failure = null;
    const samples = [];
    try {
        browser = await chromium.launch({channel: 'chromium', headless: true, args: launchArgs});
        browserVersion = browser.version();
        for (let pair = 0; pair < pairs; pair++) {
            const order = pair % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
            for (const side of order) {
                const iteration = samples.filter(sample => sample.side === side).length + 1;
                const started = Date.now();
                console.log(`[pair ${pair + 1}/${pairs}] measuring ${side} (sample ${iteration})`);
                const sample = await measureSample(browser, {
                    side, pair: pair + 1, origin: servers[side].origin, fixtures, outputDir, iteration,
                });
                samples.push(sample);
                await appendFile(join(outputDir, 'samples.jsonl'), JSON.stringify(sample) + '\n');
                const brief = Object.entries(sample.fixtures).map(([key, part]) =>
                    `${key}:` + Object.entries(part.scenes).map(([scene, data]) =>
                        `${scene}=${Number.isFinite(data.wallMs) ? data.wallMs.toFixed(0) : 'n/a'}`).join(',')).join(' | ');
                console.log(`  ${side} sample ${iteration} done in ${((Date.now() - started) / 1000).toFixed(1)} s: ${brief}`);
            }
        }
    } catch (error) {
        failure = error;
        console.error(error?.stack || String(error));
    } finally {
        await browser?.close().catch(() => {});
        await servers.base.close().catch(() => {});
        await servers.head.close().catch(() => {});
    }

    const summary = buildSummary({
        baseSha, headSha, browserVersion, platform: `${process.platform} ${process.arch}`,
        pairs, samples, fixtures, failure, profile: PROFILE_SCENES,
    });
    const payload = {
        generatedAt: new Date().toISOString(),
        base: {sha: baseSha, dir: baseDir},
        head: {sha: headSha, dir: headDir},
        platform: `${process.platform} ${process.arch}`,
        browser: browserVersion,
        pairs,
        fixtures: Object.fromEntries(Object.entries(fixtures).map(([key, fixture]) => [key, fixture.info])),
        samples,
        failure: failure ? String(failure.stack || failure) : null,
    };
    await writeFile(join(outputDir, 'results.json'), JSON.stringify(payload, null, 2) + '\n');
    await writeFile(join(outputDir, 'summary.md'), summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    console.log(summary);
    if (failure) process.exitCode = 1;
}

main().catch(error => {
    console.error('[editor-large]', error);
    process.exit(1);
});
