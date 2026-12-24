#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Measures the editor UI of two builds on the same runner.
//
// Both builds are served on loopback and measured in alternating order (A B B A ...), each
// sample in a fresh browser context. The synthetic project is generated here (no third-party
// project is uploaded): 200 sprites, one of them heavy (3003 blocks, 200 costumes, 1001 global
// variables and two 500-item lists).
//
// The CI runner has a software GPU, so neither GPU time nor fps is reported as a performance
// claim. Every scene reports the JS + wasm time spent inside requestAnimationFrame callbacks
// (grouped by frame), the maximum wasm linear memory seen, and the scene's own check that the
// interaction really happened (selection changed, pixels moved, offset changed, SVG path added,
// run counter advanced, ...). A failed check fails the job. Idle draws per second count actual
// GPU submissions / WebGL draw calls over one second with no input.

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
const SPRITE_COUNT = 200;
const HEAVY_COSTUMES = 200;
const HEAVY_STACKS = 20;
const HEAVY_STACK_LENGTH = 150;
const FOREVER_BLOCKS = 3;
const TOTAL_BLOCKS = HEAVY_STACKS * HEAVY_STACK_LENGTH + FOREVER_BLOCKS;
const GLOBAL_VARIABLES = 1000;
const LONG_LISTS = 2;
const LIST_ITEMS = 500;
const PAINT_ITEMS = Number(process.env.UI_SPEED_PAINT_ITEMS || 5000);
const IDLE_MS = 1000;

const SCROLL_ONLY = process.env.UI_SPEED_SCROLL_ONLY === '1';
const ALL_SCENE_ORDER = [
    'startup', 'load', 'selectHeavy', 'blockDrag', 'runningBlink', 'runningScroll',
    'workspaceScroll', 'costumeScroll', 'spriteScroll', 'vectorLine', 'vectorEdit', 'vectorUndo', 'variableRun', 'idle',
];
const SCENE_ORDER = SCROLL_ONLY
    ? ['startup', 'load', 'selectHeavy', 'workspaceScroll']
    : ALL_SCENE_ORDER;
const SCENE_LABELS = {
    startup: '起動して操作可能になるまで',
    load: '大きな作品の読み込み',
    selectHeavy: '重いスプライトを選んで表示するまで',
    workspaceScroll: 'ワークスペースのスクロール',
    blockDrag: 'ブロックのドラッグ',
    runningBlink: '実行中の短いスクリプトが毎フレーム点滅',
    runningScroll: '大きなスクリプトが実行中のままスクロール・拡大縮小',
    costumeScroll: 'コスチューム一覧のスクロール',
    spriteScroll: 'スプライト一覧のスクロール',
    vectorLine: 'ベクター編集で線を引いて確定',
    vectorEdit: `${PAINT_ITEMS} 図形に線を追加（マウスを離して確定）`,
    vectorUndo: `${PAINT_ITEMS} 図形で元に戻す`,
    variableRun: '変数管理タブを開いた状態で作品を実行',
    idle: '何もしていないとき',
};

// All addons that are enabled by default are switched off so the editor has the canonical layout
// (the variable-manager scene enables only its own tab).
const DISABLED_ADDONS = Object.fromEntries([
    'editor-devtools', 'find-bar', 'middle-click-popup', 'jump-to-def', 'reorder-custom-inputs',
    'editor-searchable-dropdowns', 'drag-drop', 'pause', 'mute-project', 'color-picker',
    'onion-skinning', 'bitmap-copy', 'paint-skew', 'pick-colors-from-stage', 'folders',
    'block-switching', 'block-cherry-picking', 'move-to-top-bottom', 'block-duplicate',
    'rename-broadcasts', 'editor-comment-previews',
].map(id => [id, {enabled: false}]));

// Canonical 1280x720 positions (docs/pixel-parity.md, tools/verify/extras/verify_b7_extras.mjs).
const WORKSPACE_CLIP = {x: 310, y: 92, width: 472, height: 628};
const STACK_GLOW_CLIP = {x: 310, y: 92, width: 360, height: 628};
const SPRITE_LIST_CLIP = {x: 791, y: 564, width: 400, height: 156};
const COSTUME_TAB = {x: 148, y: 74};
const CODE_TAB = {x: 48, y: 74};
const START_TILE = {x: 834, y: 604};
const HEAVY_TILE = {x: 912, y: 604};
const GREEN_FLAG = {x: 806, y: 70};
const ASSET_SCROLL_POINT = {x: 16, y: 330};
const VECTOR_LINE_TOOL = {x: 188, y: 404};
const VECTOR_SELECT_TOOL = {x: 188, y: 260};
const VECTOR_LINE_FROM = {x: 470, y: 434};
const VECTOR_LINE_TO = {x: 585, y: 434};
// Heavy stack 0 is at project (40, 40); the workspace origin is (310, 92) at zoom 0.675.
const BLOCK_DRAG_FROM = {x: 377, y: 134};
const BLOCK_DRAG_TO = {x: 487, y: 224};
// First scratch-blocks zoom control (zoom in), pinned to the workspace's bottom-right corner
// (`core/zoom_controls.js` geometry in crates/rw-blocks/src/input.rs).
const ZOOM_IN_BUTTON = {x: 741, y: 591};

function buildFixture() {
    const files = new Map();
    const addAsset = (data, format) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const assetId = createHash('md5').update(buffer).digest('hex');
        const md5ext = `${assetId}.${format}`;
        if (!files.has(md5ext)) files.set(md5ext, buffer);
        return {assetId, md5ext, dataFormat: format};
    };

    const heavyCostumes = [];
    for (let i = 0; i < HEAVY_COSTUMES; i++) {
        if (i === 1) {
            const shapes = Array.from({length: PAINT_ITEMS}, (_, j) =>
                `<rect x="${j % 100 * 4}" y="${Math.floor(j / 100) * 6}" width="3" height="5" fill="#cc3333"/>`
            );
            const height = Math.ceil(PAINT_ITEMS / 100) * 6;
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="${height}">${shapes.join('')}</svg>`;
            heavyCostumes.push({
                ...addAsset(svg, 'svg'), name: 'Paint grid', bitmapResolution: 1,
                rotationCenterX: 200, rotationCenterY: height / 2,
            });
            continue;
        }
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

    const variables = {};
    for (let i = 0; i < GLOBAL_VARIABLES; i++) {
        variables[`gvar${i}`] = [`Global ${i}`, i];
    }
    variables.runcounter = ['Run Counter', 0];
    variables.blinkcount = ['Blink Count', 0];
    const lists = {};
    for (let l = 0; l < LONG_LISTS; l++) {
        lists[`glist${l}`] = [
            `Long List ${l + 1}`,
            Array.from({length: LIST_ITEMS}, (_, j) => `item ${j}`),
        ];
    }

    const blocks = {};
    for (let s = 0; s < HEAVY_STACKS; s++) {
        const hatId = `hv_hat_${s}`;
        if (s === 0) {
            // The first heavy stack stays running under the green flag while it glows: a false
            // conditional keeps its long body from executing, so the scene measures the editor
            // drawing a large running script rather than BloodWarp working through 145 setters.
            blocks[hatId] = {
                opcode: 'event_whenflagclicked',
                next: 'hv_run_forever',
                parent: null,
                inputs: {},
                fields: {},
                shadow: false,
                topLevel: true,
                x: 40,
                y: 40,
            };
            blocks.hv_run_forever = {
                opcode: 'control_forever',
                next: null,
                parent: hatId,
                inputs: {SUBSTACK: [2, 'hv_run_if']},
                fields: {},
                shadow: false,
                topLevel: false,
            };
            blocks.hv_run_if = {
                opcode: 'control_if',
                next: null,
                parent: 'hv_run_forever',
                inputs: {CONDITION: [2, 'hv_run_not'], SUBSTACK: [2, 'hv_set_0_0']},
                fields: {},
                shadow: false,
                topLevel: false,
            };
            blocks.hv_run_not = {
                opcode: 'operator_not',
                next: null,
                parent: 'hv_run_if',
                inputs: {OPERAND: [2, 'hv_run_eq']},
                fields: {},
                shadow: false,
                topLevel: false,
            };
            blocks.hv_run_eq = {
                opcode: 'operator_equals',
                next: null,
                parent: 'hv_run_not',
                inputs: {OPERAND1: [1, [10, '1']], OPERAND2: [1, [10, '1']]},
                fields: {},
                shadow: false,
                topLevel: false,
            };
            const body = HEAVY_STACK_LENGTH - 5; // hat + forever + if + not + equals
            for (let k = 0; k < body; k++) {
                const id = `hv_set_0_${k}`;
                const varIndex = (s * 17 + k) % GLOBAL_VARIABLES;
                blocks[id] = {
                    opcode: 'data_setvariableto',
                    next: k < body - 1 ? `hv_set_0_${k + 1}` : null,
                    parent: k === 0 ? 'hv_run_if' : `hv_set_0_${k - 1}`,
                    inputs: {VALUE: [1, [10, String((s + k) % 97)]]},
                    fields: {VARIABLE: [`Global ${varIndex}`, `gvar${varIndex}`]},
                    shadow: false,
                    topLevel: false,
                };
            }
            continue;
        }
        blocks[hatId] = {
            opcode: 'event_whenflagclicked',
            next: `hv_set_${s}_0`,
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 40 + s * 220,
            y: 40 + (s % 3) * 90,
        };
        for (let k = 0; k < HEAVY_STACK_LENGTH - 1; k++) {
            const id = `hv_set_${s}_${k}`;
            const varIndex = (s * 17 + k) % GLOBAL_VARIABLES;
            blocks[id] = {
                opcode: 'data_setvariableto',
                next: k < HEAVY_STACK_LENGTH - 2 ? `hv_set_${s}_${k + 1}` : null,
                parent: k === 0 ? hatId : `hv_set_${s}_${k - 1}`,
                inputs: {VALUE: [1, [10, String((s + k) % 97)]]},
                fields: {VARIABLE: [`Global ${varIndex}`, `gvar${varIndex}`]},
                shadow: false,
                topLevel: false,
            };
        }
    }
    blocks.hv_loop_hat = {
        opcode: 'event_whenflagclicked',
        next: 'hv_forever',
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 40 + HEAVY_STACKS * 220,
        y: 40,
    };
    blocks.hv_forever = {
        opcode: 'control_forever',
        next: null,
        parent: 'hv_loop_hat',
        inputs: {SUBSTACK: [2, 'hv_change']},
        fields: {},
        shadow: false,
        topLevel: false,
    };
    blocks.hv_change = {
        opcode: 'data_changevariableby',
        next: null,
        parent: 'hv_forever',
        inputs: {VALUE: [1, [10, '1']]},
        fields: {VARIABLE: ['Run Counter', 'runcounter']},
        shadow: false,
        topLevel: false,
    };
    // A dispatcher waits briefly and broadcasts every couple of frames; the receiver runs one
    // block and finishes, so its stack glow switches off and on repeatedly while the project runs.
    blocks.blink_hat = {
        opcode: 'event_whenflagclicked',
        next: 'blink_forever',
        parent: null,
        inputs: {},
        fields: {},
        shadow: false,
        topLevel: true,
        x: 560,
        y: 40,
    };
    blocks.blink_forever = {
        opcode: 'control_forever',
        next: null,
        parent: 'blink_hat',
        inputs: {SUBSTACK: [2, 'blink_wait']},
        fields: {},
        shadow: false,
        topLevel: false,
    };
    blocks.blink_wait = {
        opcode: 'control_wait',
        next: 'blink_bcast',
        parent: 'blink_forever',
        inputs: {DURATION: [1, [5, '0.04']]},
        fields: {},
        shadow: false,
        topLevel: false,
    };
    blocks.blink_bcast = {
        opcode: 'event_broadcast',
        next: null,
        parent: 'blink_forever',
        inputs: {BROADCAST_INPUT: [1, [11, 'blink', 'blink-msg']]},
        fields: {},
        shadow: false,
        topLevel: false,
    };
    blocks.blink_recv = {
        opcode: 'event_whenbroadcastreceived',
        next: 'blink_inc',
        parent: null,
        inputs: {},
        fields: {BROADCAST_OPTION: ['blink', 'blink-msg']},
        shadow: false,
        topLevel: true,
        x: 560,
        y: 120,
    };
    blocks.blink_inc = {
        opcode: 'data_changevariableby',
        next: null,
        parent: 'blink_recv',
        inputs: {VALUE: [1, [10, '1']]},
        fields: {VARIABLE: ['Blink Count', 'blinkcount']},
        shadow: false,
        topLevel: false,
    };

    // scratch-vm turns every primitive input into a shadow block in `blocks._blocks`; count them
    // instead of assuming a fixed number so the fixture's block-count check stays exact.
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
        variables,
        lists,
        broadcasts: {'blink-msg': 'blink'},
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
    for (let i = 0; i < SPRITE_COUNT; i++) {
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
            sounds: [],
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
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp UI speed benchmark'},
    };
    const entries = [{name: 'project.json', data: Buffer.from(JSON.stringify(project), 'utf8')}];
    for (const [name, data] of files) entries.push({name, data});
    const bytes = makeZip(entries);
    return {
        bytes,
        info: {
            sprites: SPRITE_COUNT,
            targets: SPRITE_COUNT + 1,
            heavySprite: 'Heavy Sprite',
            heavyBlocks,
            // scratch-vm turns every primitive input into a shadow block record in blocks._blocks.
            heavyVmBlocks,
            heavyStacks: HEAVY_STACKS,
            heavyStackLength: HEAVY_STACK_LENGTH,
            heavyCostumes: HEAVY_COSTUMES,
            sharedCostumes: 1,
            stageBackdrops: 1,
            globalVariables: GLOBAL_VARIABLES,
            runCounterVariable: 1,
            blinkCountVariable: 1,
            // scratch-vm keeps broadcast messages in `target.variables` alongside variables/lists.
            broadcastMessages: 1,
            lists: LONG_LISTS,
            listItems: LIST_ITEMS,
            blocks: {
                hat0: 'hv_hat_0',
                loopHat: 'hv_loop_hat',
                forever: 'hv_forever',
                change: 'hv_change',
                blinkRecv: 'blink_recv',
                blinkInc: 'blink_inc',
            },
        },
    };
}

// Runs in every page before the app. Records rAF callback durations grouped by frame, wasm
// linear memories, scroll offsets/spans, and a two-frame editor-ready timestamp for startup.
function installProbe() {
    if (window.__uiSpeed) return;
    const S = {
        scene: 'startup',
        frames: [],
        sceneOpen: {scene: 'startup', index: 0, spanStart: {}, invokeStart: 0, pollStart: {workspaceUpdate: 0, targetsUpdate: 0}},
        memories: [],
        memMeta: [],
        memLast: [],
        memByScene: {},
        growth: [],
        allocEvents: [],
        allocSeries: [],
        memProbeTake: null,
        memProbeJson: null,
        memProbeError: null,
        binStats: {},
        sendStats: {},
        sceneMarks: [],
        maxWasmTotal: 0,
        maxWasmByScene: {startup: 0},
        readyAt: null,
        readyStreak: 0,
        scrollSeen: new Set(),
        scrollOffsets: new Map(),
        spanCounts: {},
        invokes: [],
        pollCounts: {workspaceUpdate: 0, targetsUpdate: 0},
        gpuSubmits: 0,
        gpuQueueHooked: false,
    };
    window.__uiSpeed = S;
    window.__rustwarpScrollSeen = S.scrollSeen;
    window.__rustwarpScrollOffsets = S.scrollOffsets;
    window.__rustwarpScrollOffset = (name, offset) => {
        S.scrollOffsets.set(name, offset);
    };
    S.paintMarks = {};
    window.__paintMark = (name, start = performance.now(), end) => {
        if (['vectorOpen', 'vectorEdit', 'vectorUndo'].includes(S.scene)) {
            (S.paintMarks[S.scene] ??= []).push([name, start, end]);
        }
    };
    window.addEventListener('pointerdown', () => window.__paintMark('down'), true);
    window.addEventListener('pointerup', () => window.__paintMark('up'), true);
    window.__rustwarpScrollPerf = (name, start, end) => {
        if (name === 'app-ui') window.__paintMark(name, start, end);
        S.scrollSeen.add(name);
        S.spanCounts[name] = (S.spanCounts[name] || 0) + 1;
    };
    window.__rustwarpMemProbe = json => {
        S.memProbeJson = json;
    };

    const isMemory = value => {
        try {
            return Boolean(value && typeof value === 'object' &&
                value.buffer instanceof ArrayBuffer && typeof value.grow === 'function');
        } catch {
            return false;
        }
    };
    const addMemory = memory => {
        if (isMemory(memory) && !S.memories.includes(memory)) {
            S.memories.push(memory);
            S.memMeta.push({
                id: S.memories.length - 1,
                createdAt: performance.now(),
                initial: memory.buffer?.byteLength ?? 0,
                exports: '',
            });
        }
        S.sampleMemory();
    };
    const trackExports = instance => {
        if (!instance || !instance.exports) return;
        if (typeof instance.exports.memprobe_take === 'function') {
            S.memProbeTake = instance.exports.memprobe_take;
        }
        for (const key of Object.keys(instance.exports)) {
            try {
                const value = instance.exports[key];
                addMemory(value);
                if (isMemory(value)) {
                    const idx = S.memories.indexOf(value);
                    if (idx >= 0) {
                        const names = Object.keys(instance.exports);
                        S.memMeta[idx].exports = `${key}:${names.slice(0, 24).join(',')}`;
                    }
                }
            } catch {
                // ignore getters that throw
            }
        }
    };
    S.binStats = {};
    S.sendStats = {};
    const binScene = () => {
        const key = S.scene || 'none';
        return (S.binStats[key] ??= {
            pollCalls: 0, bytes: 0, thumbFrames: 0, thumbBytes: 0, maxW: 0, maxH: 0, maxPixels: 0,
            workspaceFrames: 0, workspaceBytes: 0, soundFrames: 0, savedFrames: 0,
        });
    };
    const sendScene = () => {
        const key = S.scene || 'none';
        return (S.sendStats[key] ??= {calls: 0, byType: {}, thumbRequests: 0, thumbSizes: [], assetRequests: 0});
    };
    S.sampleMemory = () => {
        let max = 0;
        const sizes = [];
        for (let i = 0; i < S.memories.length; i++) {
            const memory = S.memories[i];
            let len = 0;
            try {
                len = memory.buffer.byteLength;
            } catch {
                // ignore detached buffers
            }
            sizes.push(len);
            if (len > max) max = len;
            if (len !== (S.memLast[i] ?? 0)) {
                if (S.growth.length < 4000) {
                    S.growth.push({
                        t: +performance.now().toFixed(1),
                        scene: S.scene,
                        id: i,
                        from: S.memLast[i] ?? 0,
                        to: len,
                    });
                }
                S.memLast[i] = len;
            }
        }
        const key = S.scene === 'between' ? 'between' : S.scene;
        let byScene = S.memByScene[key];
        if (!byScene) byScene = S.memByScene[key] = [];
        for (let i = 0; i < sizes.length; i++) {
            if (sizes[i] > (byScene[i] || 0)) byScene[i] = sizes[i];
        }
        if (typeof S.memProbeTake === 'function') {
            try {
                S.memProbeJson = null;
                S.memProbeTake();
                if (typeof S.memProbeJson !== 'string') throw new Error('memprobe returned no JSON');
                const probe = JSON.parse(S.memProbeJson);
                const now = +performance.now().toFixed(1);
                if (S.allocSeries.length < 12000) {
                    S.allocSeries.push({t: now, scene: S.scene, live: probe.live, peak: probe.peak});
                }
                for (const event of probe.events || []) {
                    if (S.allocEvents.length < 12000) {
                        S.allocEvents.push({t: now, scene: S.scene, event});
                    }
                }
            } catch (error) {
                S.memProbeError = String(error && error.message || error);
                S.memProbeTake = null;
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

    try {
        const proto = globalThis.GPUQueue?.prototype;
        if (proto && typeof proto.submit === 'function') {
            const originalSubmit = proto.submit;
            proto.submit = function (...args) {
                S.gpuSubmits += 1;
                window.__paintMark('submit');
                return originalSubmit.apply(this, args);
            };
            S.gpuQueueHooked = true;
        }
    } catch {}

    // `WebRuntime::connect()` caches host.poll when the wasm starts, before page scripts have
    // finished. Wrap the host as soon as it is assigned so poll counts see every event.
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
                    const stats = binScene();
                    stats.jsonBytes = (stats.jsonBytes || 0) + output.length;
                    const targetUpdates = (output.match(/"type":"targetsUpdate"/g) || []).length;
                    stats.targetsUpdates = (stats.targetsUpdates || 0) + targetUpdates;
                }
                return output;
            };
        }
        if (typeof host.send === 'function') {
            const originalSend = host.send.bind(host);
            host.send = json => {
                try {
                    const stats = sendScene();
                    stats.calls++;
                    const type = JSON.parse(json)?.type || 'unknown';
                    stats.byType[type] = (stats.byType[type] || 0) + 1;
                    if (type === 'getCostumeThumbnail') {
                        const size = JSON.parse(json).size ?? 0;
                        stats.thumbRequests++;
                        stats.thumbSizes.push(size);
                    }
                    if (type === 'getCostumeAsset') stats.assetRequests++;
                    stats.lastType = type;
                } catch {}
                return originalSend(json);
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
                        const stats = binScene();
                        stats.pollCalls++;
                        stats.bytes += output.byteLength;
                        while (pos < output.byteLength) {
                            const tag = output[pos++];
                            if (tag === 1) {
                                // TAG_WORKSPACE_BINARY: target string + binary payload bytes.
                                const startPos = pos;
                                S.pollCounts.workspaceUpdate += 1;
                                skipBytes();
                                const len = u32();
                                pos += len;
                                stats.workspaceFrames++;
                                stats.workspaceBytes += pos - startPos;
                            } else if (tag === 2) {
                                // thumbnail: target, index, assetId, width, height, rgba bytes
                                const startPos = pos;
                                skipBytes();
                                u32();
                                skipBytes();
                                const w = u32();
                                const h = u32();
                                const len = u32();
                                pos += len;
                                stats.thumbFrames++;
                                stats.thumbBytes += pos - startPos;
                                stats.maxW = Math.max(stats.maxW, w);
                                stats.maxH = Math.max(stats.maxH, h);
                                stats.maxPixels = Math.max(stats.maxPixels, w * h);
                                stats.rgbaBytes = (stats.rgbaBytes || 0) + len;
                            } else if (tag === 3) {
                                // sound samples: target, index, assetId, rate, channels, f32 arrays
                                const startPos = pos;
                                skipBytes();
                                u32();
                                skipBytes();
                                u32();
                                const channels = u32();
                                for (let i = 0; i < channels; i++) {
                                    const samples = u32();
                                    pos += samples * 4;
                                }
                                stats.soundFrames++;
                                stats.soundBytes = (stats.soundBytes || 0) + (pos - startPos);
                            } else if (tag === 4) {
                                // sound data: target, index, name, rate, channels, size, f32 array
                                skipBytes();
                                u32();
                                skipBytes();
                                u32();
                                u32();
                                u32();
                                const samples = u32();
                                pos += samples * 4;
                                stats.soundFrames++;
                            } else if (tag === 5) {
                                skipBytes();
                                stats.savedFrames++;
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
            const submitsBefore = S.gpuSubmits;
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
                const painted = (S.spanCounts['app-ui'] || 0) > uiBefore || S.gpuSubmits > submitsBefore;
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
    // eframe's very first egui pass runs synchronously from the ResizeObserver callback, outside
    // rAF. Count that callback as a frame too so startup includes the first pass's UI work.
    try {
        if (typeof window.ResizeObserver === 'function') {
            const OriginalResizeObserver = window.ResizeObserver;
            window.ResizeObserver = class extends OriginalResizeObserver {
                constructor(callback) {
                    super((entries, observer) => {
                        if (insideRaf > 0) return callback(entries, observer);
                        const started = performance.now();
                        const uiBefore = S.spanCounts['app-ui'] || 0;
                        const submitsBefore = S.gpuSubmits;
                        let failure = null;
                        try {
                            callback(entries, observer);
                        } catch (error) {
                            failure = error;
                        }
                        const ended = performance.now();
                        try {
                            const painted = (S.spanCounts['app-ui'] || 0) > uiBefore || S.gpuSubmits > submitsBefore;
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
        S.sceneMarks.push({t: +performance.now().toFixed(1), kind: 'begin', scene: name});
        S.sceneOpen = {
            scene: name,
            index: S.frames.length,
            spanStart: {...S.spanCounts},
            invokeStart: S.invokes.length,
            pollStart: {...S.pollCounts},
        };
        S.maxWasmByScene[name] = 0;
        S.sampleMemory();
    };
    S.end = name => {
        const open = S.sceneOpen;
        S.scene = 'between';
        S.sceneMarks.push({t: +performance.now().toFixed(1), kind: 'end', scene: name});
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
                const delta = S.spanCounts[key] - (open.spanStart[key] || 0);
                if (delta > 0) spans[key] = delta;
            }
        }
        return {
            name,
            frames,
            maxWasm: S.maxWasmByScene[name] || 0,
            spans,
            invokes: open ? S.invokes.slice(open.invokeStart).map(item => item.method) : [],
            poll: open ? {
                workspaceUpdate: S.pollCounts.workspaceUpdate - open.pollStart.workspaceUpdate,
                targetsUpdate: S.pollCounts.targetsUpdate - open.pollStart.targetsUpdate,
            } : {workspaceUpdate: 0, targetsUpdate: 0},
            readyAt: S.readyAt,
        };
    };
}

// Counts host traffic the Rust UI receives and addon calls it makes (used to verify that the
// heavy sprite's workspace actually arrived and that the variable manager tab is open).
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

function readCostumeSvg() {
    const target = window.vm?.editingTarget;
    if (!target) return {error: 'no editing target'};
    const index = target.currentCostume ?? 0;
    const costume = (target.sprite?.costumes && target.sprite.costumes[index]) ||
        (target.getCostumes && target.getCostumes()[index]);
    const raw = costume?.asset?.data;
    let svg = '';
    if (raw) {
        try {
            svg = new TextDecoder().decode(raw);
        } catch {
            svg = '';
        }
    }
    return {
        index,
        name: costume?.name,
        format: costume?.dataFormat,
        len: svg.length,
        rects: (svg.match(/<rect\b/g) || []).length,
        paths: (svg.match(/<path\b/g) || []).length,
        svg: svg.slice(0, 400),
    };
}

function waitForLoadCondition(want) {
    const vm = window.vm;
    if (!vm || !vm.runtime || !Array.isArray(vm.runtime.targets)) return false;
    const targets = vm.runtime.targets;
    if (targets.length !== want.targets) return false;
    const heavy = targets.find(target => target.sprite && target.sprite.name === want.heavyName);
    if (!heavy) return false;
    const blocks = heavy.blocks && heavy.blocks._blocks ? Object.keys(heavy.blocks._blocks).length : 0;
    if (blocks < want.blocks) return false;
    if (typeof heavy.getCostumes === 'function' && heavy.getCostumes().length !== want.heavyCostumes) return false;
    const stage = typeof vm.runtime.getTargetForStage === 'function'
        ? vm.runtime.getTargetForStage()
        : targets.find(target => target.isStage);
    if (!stage) return false;
    // scratch-vm keeps lists and scalar variables together in target.variables (`type: 'list'`).
    const stageVariables = Object.values(stage.variables || {});
    if (stageVariables.length < want.variables) return false;
    const listSizes = stageVariables
        .filter(variable => variable.type === 'list')
        .map(variable => variable.value.length);
    if (listSizes.length !== want.lists) return false;
    if (!listSizes.every(size => size === want.listItems)) return false;
    return true;
}

function installIdleDrawHooks() {
    const counts = {
        gpuSubmits: 0,
        glDrawElements: 0,
        glDrawArrays: 0,
        gpuQueueAvailable: typeof globalThis.GPUQueue?.prototype?.submit === 'function',
    };
    window.__idleCounts = counts;
    const restores = [];
    const wrap = (proto, key, kind) => {
        if (!proto || typeof proto[key] !== 'function') return;
        const original = proto[key];
        proto[key] = function (...args) {
            counts[kind] += 1;
            return original.apply(this, args);
        };
        restores.push(() => {
            proto[key] = original;
        });
    };
    const gl2 = globalThis.WebGL2RenderingContext?.prototype;
    const gl1 = globalThis.WebGLRenderingContext?.prototype;
    wrap(globalThis.GPUQueue?.prototype, 'submit', 'gpuSubmits');
    for (const proto of [gl2, gl1]) {
        wrap(proto, 'drawElements', 'glDrawElements');
        wrap(proto, 'drawElementsInstanced', 'glDrawElements');
        wrap(proto, 'drawArrays', 'glDrawArrays');
        wrap(proto, 'drawArraysInstanced', 'glDrawArrays');
    }
    window.__idleRestore = () => {
        for (const restore of restores.reverse()) restore();
    };
    window.__idleReset = () => {
        for (const key of Object.keys(counts)) {
            if (typeof counts[key] === 'number') counts[key] = 0;
        }
    };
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
    if (!valid.length) return {count: 0, p50: null, p95: null, mean: null};
    const total = valid.reduce((sum, value) => sum + value, 0);
    return {
        count: valid.length,
        p50: percentile(valid, 0.5),
        p95: percentile(valid, 0.95),
        mean: total / valid.length,
    };
}

// Sum rAF/ResizeObserver callbacks that share one frame timestamp; an isolated eframe callback
// per frame stays as it was, while two callbacks in one browser frame become one frame's UI
// time. By default only frames that actually ran an app UI pass or submitted GPU work count.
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

// Count pixels painted with the Scratch stack-glow yellow (#FFF200) inside a crop.
function countGlowPixels(png) {
    const image = PNG.sync.read(png);
    let count = 0;
    for (let i = 0; i < image.data.length; i += 4) {
        const r = image.data[i];
        const g = image.data[i + 1];
        const b = image.data[i + 2];
        if (r >= 232 && g >= 205 && b <= 110) count += 1;
    }
    return count;
}

const launchArgs = (process.env.GPU_ARGS?.trim() ||
    '--use-angle=swiftshader --enable-unsafe-swiftshader --enable-unsafe-webgpu ' +
    '--enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader ' +
    '--ignore-gpu-blocklist').split(/\s+/).filter(Boolean);

async function newContext(browser, origin, addons) {
    const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'en-US',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
    });
    // Keep the benchmark offline: every asset is in the generated fixture or the local build.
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

async function waitUntil(page, fn, arg, {timeoutMs = 30_000, interval = 50, label = 'condition'} = {}) {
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

// Dispatches wheel events from inside the page at a steady cadence. Playwright's mouse.wheel costs
// ~0.5 s per call on the software GPU runner, which leaves whole idle frames between events.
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

// Keeps dispatching wheel events until the scene has painted at least `targetFrames` frames,
// so the scroll distribution is meaningful (the short burst painted only 5–7 heavy frames).
async function scrollLong(page, {x, y, deltaY, targetFrames, maxMs, intervalMs = 24}) {
    return page.evaluate(async ({x, y, deltaY, targetFrames, maxMs, intervalMs}) => {
        const S = window.__uiSpeed;
        const scene = S.scene;
        const painted = () => S.frames.filter(frame => frame.scene === scene && frame.painted === true).length;
        const canvas = document.getElementById('rustwarp-canvas');
        const start = performance.now();
        let sent = 0;
        while (performance.now() - start < maxMs) {
            // Swinging back up 20 of every 50 events keeps the view inside the ~5000 px tall
            // heavy-script workspace while net movement stays clearly visible.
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

async function measureIdle(page) {
    await page.evaluate(installIdleDrawHooks);
    // Let thumbnails and in-flight animations settle; the window is only idle if no draw happens
    // for a 250 ms stretch (up to ~2 s). If the page keeps drawing, measure that real idle rate.
    await page.evaluate(() => window.__idleReset());
    for (let attempt = 0; attempt < 8; attempt++) {
        await delay(250);
        const counts = await page.evaluate(() => ({...window.__idleCounts}));
        const draws = counts.gpuSubmits + counts.glDrawElements + counts.glDrawArrays;
        if (draws === 0) break;
        await page.evaluate(() => window.__idleReset());
    }
    await waitFrames(page, 1);
    await page.evaluate(() => window.__idleReset());
    await beginScene(page, 'idle');
    const idle = await page.evaluate(async ms => {
        const started = performance.now();
        await new Promise(resolve => setTimeout(resolve, ms));
        const elapsed = performance.now() - started;
        return {elapsed, ...window.__idleCounts};
    }, IDLE_MS);
    const scene = await endScene(page, 'idle');
    await page.evaluate(() => window.__idleRestore());
    const draws = idle.gpuSubmits + idle.glDrawElements + idle.glDrawArrays;
    const perSecond = value => value * 1000 / idle.elapsed;
    if (!(idle.elapsed >= IDLE_MS * 0.8)) {
        throw new Error(`idle window was too short: ${idle.elapsed.toFixed(0)} ms`);
    }
    const frames = groupFrames(scene.frames, {paintedOnly: false});
    if (frames.length < 10) {
        throw new Error(`idle window observed only ${frames.length} animation frames`);
    }
    return {
        frames,
        maxWasm: scene.maxWasm,
        stats: {
            elapsedMs: idle.elapsed,
            gpuSubmits: idle.gpuSubmits,
            glDrawElements: idle.glDrawElements,
            glDrawArrays: idle.glDrawArrays,
            glDraws: idle.glDrawElements + idle.glDrawArrays,
            draws,
            drawsPerSec: perSecond(draws),
            gpuSubmitsPerSec: perSecond(idle.gpuSubmits),
            glDrawsPerSec: perSecond(idle.glDrawElements + idle.glDrawArrays),
            rafPerSec: perSecond(frames.length),
            gpuQueueAvailable: idle.gpuQueueAvailable,
        },
    };
}

async function measureSample(browser, {side, pair, origin, fixture, outputDir, iteration, query = ''}) {
    const editorUrl = `${origin}/editor.html?${query ? `${query}&` : ''}nosw=1`;
    const want = {
        targets: fixture.info.targets,
        heavyName: fixture.info.heavySprite,
        blocks: fixture.info.heavyVmBlocks,
        heavyCostumes: fixture.info.heavyCostumes,
        variables: fixture.info.globalVariables + fixture.info.runCounterVariable +
            fixture.info.blinkCountVariable + fixture.info.broadcastMessages + fixture.info.lists,
        lists: fixture.info.lists,
        listItems: fixture.info.listItems,
    };
    const sample = {
        side,
        pair,
        iteration,
        scenes: {},
        checks: {},
        timings: {},
        errors: {main: {pageErrors: [], consoleErrors: []}, variable: {pageErrors: [], consoleErrors: []}},
    };
    let markAt = Date.now();
    const mark = name => {
        const now = Date.now();
        sample.timings[name] = +((now - markAt) / 1000).toFixed(2);
        markAt = now;
    };
    let activePage = null;
    let activeScene = 'startup';

    const fail = async (error) => {
        if (activePage) {
            const path = join(outputDir, `failure-${side}-${iteration}-${activeScene}.png`);
            await activePage.screenshot({path, timeout: 10_000}).catch(() => {});
        }
        throw new Error(`${side} sample ${iteration} [${activeScene}]: ${error.message}`, {cause: error});
    };

    const contextMain = await newContext(browser, origin, DISABLED_ADDONS);
    try {
        const page = await contextMain.newPage();
        activePage = page;
        const diagnostics = attachDiagnostics(page);
        sample.errors.main = diagnostics;

        // 1. Startup until the editor is usable (two consecutive frames past the ready predicate).
        activeScene = 'startup';
        await page.goto(editorUrl, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitUntil(
            page,
            () => Boolean(window.__uiSpeed && window.__uiSpeed.readyAt !== null),
            null,
            {timeoutMs: 90_000, interval: 25, label: `${side} editor ready`},
        );
        await waitFrames(page, 2);
        const startupScene = await endScene(page, 'startup');
        const readyAt = startupScene.readyAt;
        const startupFrames = groupFrames(startupScene.frames.filter(frame => frame.t0 <= readyAt));
        if (!startupFrames.length) throw new Error('startup recorded no animation frames before ready');
        if (diagnostics.pageErrors.length) {
            throw new Error(`page error during startup: ${diagnostics.pageErrors[0]}`);
        }
        sample.scenes.startup = {frames: startupFrames, wallMs: readyAt, maxWasm: startupScene.maxWasm};
        sample.checks.startup = {readyAtMs: +readyAt.toFixed(1), frames: startupFrames.length};
        mark('startup');

        const probed = await page.evaluate(installHostProbes);
        if (!probed) throw new Error('host probes could not be installed');

        // 2. Load the large synthetic project.
        activeScene = 'load';
        await waitFrames(page, 2);
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'load');
        await page.locator('#project-file').setInputFiles({
            name: 'ui-speed-fixture.sb3',
            mimeType: 'application/octet-stream',
            buffer: fixture.bytes,
        });
        try {
            await waitUntil(page, waitForLoadCondition, want, {
                timeoutMs: 90_000,
                interval: 50,
                label: `${side} large project load`,
            });
        } catch (error) {
            const state = await page.evaluate(() => {
                const vm = window.vm;
                const targets = vm?.runtime?.targets || [];
                const heavy = targets.find(target => target.sprite && target.sprite.name === 'Heavy Sprite');
                const stage = targets.find(target => target.isStage);
                return {
                    targets: targets.length,
                    heavyBlocks: heavy ? Object.keys(heavy.blocks?._blocks || {}).length : null,
                    heavyCostumes: heavy?.getCostumes?.().length ?? null,
                    variables: Object.values(stage?.variables || {}).length,
                    lists: Object.values(stage?.variables || {}).filter(v => v.type === 'list').map(v => v.value.length),
                    editing: vm?.editingTarget?.sprite?.name,
                };
            }).catch(evaluateError => ({evaluateError: evaluateError.message}));
            throw new Error(`${error.message}; project state ${JSON.stringify(state)}`);
        }
        await waitFrames(page, 2);
        const loadScene = await endScene(page, 'load');
        const loadWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const state = await page.evaluate(() => {
            const vm = window.vm;
            const targets = vm.runtime.targets;
            const byName = name => targets.find(target => target.sprite && target.sprite.name === name);
            const heavy = byName('Heavy Sprite');
            const start = byName('Start Sprite');
            const stage = targets.find(target => target.isStage);
            const stageVariables = Object.values(stage?.variables || {});
            const listItems = stageVariables
                .filter(variable => variable.type === 'list')
                .map(variable => variable.value.length);
            return {
                targetCount: targets.length,
                heavyId: heavy?.id,
                startId: start?.id,
                stageId: stage?.id,
                editingId: vm.editingTarget?.id,
                heavyBlocks: heavy ? Object.keys(heavy.blocks?._blocks || {}).length : 0,
                heavyCostumes: heavy?.getCostumes?.().length ?? 0,
                variables: stageVariables.length,
                lists: listItems.length,
                listItems,
            };
        });
        if (state.targetCount !== want.targets || state.heavyBlocks !== want.blocks ||
            state.heavyCostumes !== want.heavyCostumes || state.variables !== want.variables ||
            state.lists !== want.lists || !state.listItems.every(size => size === want.listItems)) {
            throw new Error(`loaded project does not match the fixture: ${JSON.stringify(state)}`);
        }
        sample.scenes.load = {
            frames: groupFrames(loadScene.frames),
            wallMs: loadWallMs,
            maxWasm: loadScene.maxWasm,
        };
        sample.checks.load = {
            wallMs: +loadWallMs.toFixed(1),
            targets: state.targetCount,
            heavyBlocks: state.heavyBlocks,
            heavyCostumes: state.heavyCostumes,
            variables: state.variables,
            lists: state.listItems,
        };
        mark('load');

        // Establish Start Sprite as the selected target before measuring the heavy selection.
        if (state.editingId !== state.startId) {
            await page.evaluate(id => window.vm.setEditingTarget(id), state.startId);
            await waitUntil(page, id => window.vm?.editingTarget?.id === id, state.startId, {
                timeoutMs: 10_000,
                interval: 25,
                label: `${side} Start Sprite selection`,
            });
            await waitFrames(page, 3);
        }

        // 3. Select the heavy sprite from the sprite list and wait for its workspace update.
        activeScene = 'selectHeavy';
        await waitFrames(page, 2);
        const workspaceBefore = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const pollBefore = await page.evaluate(() => ({...window.__uiSpeed.pollCounts}));
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'selectHeavy');
        await page.mouse.click(HEAVY_TILE.x, HEAVY_TILE.y);
        const selected = await page.evaluate(async ({heavyId, pollBefore}) => {
            const S = window.__uiSpeed;
            for (let i = 0; i < 240; i++) {
                if (window.vm.editingTarget?.id === heavyId &&
                    S.pollCounts.workspaceUpdate > pollBefore.workspaceUpdate &&
                    S.pollCounts.targetsUpdate > pollBefore.targetsUpdate) {
                    return true;
                }
                await S.waitFrames(1);
            }
            return false;
        }, {heavyId: state.heavyId, pollBefore});
        if (!selected) {
            const now = await page.evaluate(() => ({
                editing: window.vm?.editingTarget?.id,
                poll: {...window.__uiSpeed.pollCounts},
            }));
            throw new Error(`selecting Heavy Sprite did not deliver a workspace update: ${JSON.stringify(now)}`);
        }
        await waitFrames(page, 2);
        const selectScene = await endScene(page, 'selectHeavy');
        const selectWallMs = await page.evaluate(() => performance.now() - window.__uiSpeed.wallStart);
        const workspaceAfter = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const workspaceChanged = pixelDiff(workspaceBefore, workspaceAfter);
        const selectedState = await page.evaluate(() => ({
            id: window.vm.editingTarget?.id,
            name: window.vm.editingTarget?.sprite?.name,
            blocks: Object.keys(window.vm.editingTarget?.blocks?._blocks || {}).length,
        }));
        if (selectedState.id !== state.heavyId || selectedState.blocks !== want.blocks) {
            throw new Error(`heavy sprite is not the displayed target: ${JSON.stringify(selectedState)}`);
        }
        if (workspaceChanged.changed < 2000) {
            throw new Error(`workspace pixels barely changed after selecting Heavy Sprite (${workspaceChanged.changed})`);
        }
        sample.scenes.selectHeavy = {
            frames: groupFrames(selectScene.frames),
            wallMs: selectWallMs,
            maxWasm: selectScene.maxWasm,
        };
        sample.checks.selectHeavy = {
            wallMs: +selectWallMs.toFixed(1),
            target: selectedState.name,
            workspaceChangedPixels: workspaceChanged.changed,
            poll: selectScene.poll,
        };
        mark('selectHeavy');

        if (!SCROLL_ONLY) {
        // 4. Drag the first heavy stack's hat block on the workspace.
        activeScene = 'blockDrag';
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
        await beginScene(page, 'blockDrag');
        await page.mouse.down();
        await waitFrames(page, 1);
        await page.mouse.move(BLOCK_DRAG_TO.x, BLOCK_DRAG_TO.y, {steps: 8});
        await waitFrames(page, 1);
        await page.mouse.up();
        await waitFrames(page, 3);
        const dragScene = await endScene(page, 'blockDrag');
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
        sample.scenes.blockDrag = {frames: groupFrames(dragScene.frames), maxWasm: dragScene.maxWasm};
        sample.checks.blockDrag = {blockId, from: blockBefore, to: blockAfter};
        mark('blockDrag');

        // 4b. Start the project: a short receiver script blinks (runs and finishes repeatedly) and
        // the large first stack runs forever under a false conditional, so its glow stays visible.
        const glowBeforeRun = countGlowPixels(await page.screenshot({clip: STACK_GLOW_CLIP, timeout: TIMEOUT}));
        await page.mouse.click(GREEN_FLAG.x, GREEN_FLAG.y);
        const runStarted = await page.evaluate(async () => {
            for (let i = 0; i < 600; i++) {
                if (window.vm?.blood?.session() ||
                    window.vm?.runtime?._nonMonitorThreadCount > 0 ||
                    window.vm?.runtime?.threads?.length > 0) return true;
                await window.__uiSpeed.waitFrames(1);
            }
            return false;
        });
        if (!runStarted) {
            throw new Error('green flag did not start the running/blinking fixture scripts');
        }
        // The first glow can take a few frames to appear on big scripts (engine start + glow
        // event); poll briefly instead of assuming a fixed 8-frame delay.
        let glowAfterRun = 0;
        for (let attempt = 0; attempt < 30; attempt++) {
            await waitFrames(page, 2);
            glowAfterRun = countGlowPixels(await page.screenshot({clip: STACK_GLOW_CLIP, timeout: TIMEOUT}));
            if (glowAfterRun > glowBeforeRun + 300) break;
        }
        if (!(glowAfterRun > glowBeforeRun + 300) && process.env.UI_SPEED_ALLOW_MISSING_GLOW !== '1') {
            throw new Error(`running script glow was not painted (${glowBeforeRun} -> ${glowAfterRun} yellow px in the stack clip)`);
        }

        // 4c. The short receiver script is started by a broadcast every few frames; count its runs
        // while measuring a one-second window of normal running frames. The running engine keeps
        // variables in its own memory, so `blood.pull(true)` copies them into the scratch-vm target first.
        activeScene = 'runningBlink';
        await page.mouse.move(620, 30);
        await waitFrames(page, 2);
        const blinkBefore = await page.evaluate(() => {
            window.vm.blood?.pull?.(true);
            return Number(window.vm.runtime.getTargetForStage()?.variables?.blinkcount?.value ?? NaN);
        });
        await beginScene(page, 'runningBlink');
        await delay(1000);
        await waitFrames(page, 2);
        const blinkScene = await endScene(page, 'runningBlink');
        const blinkAfter = await page.evaluate(() => {
            window.vm.blood?.pull?.(true);
            return Number(window.vm.runtime.getTargetForStage()?.variables?.blinkcount?.value ?? NaN);
        });
        if (!(Number.isFinite(blinkBefore) && blinkAfter - blinkBefore >= 3)) {
            throw new Error(`the short script did not blink repeatedly (${blinkBefore} -> ${blinkAfter})`);
        }
        sample.scenes.runningBlink = {
            frames: groupFrames(blinkScene.frames),
            maxWasm: blinkScene.maxWasm,
        };
        sample.checks.runningBlink = {
            blinkBefore,
            blinkAfter,
            runs: blinkAfter - blinkBefore,
        };
        mark('runningBlink');

        // 4d. Keep the large script running while scrolling and zooming the workspace, then save a
        // crop for the base/head visual diff. The blink script is outside this crop.
        activeScene = 'runningScroll';
        await page.mouse.move(500, 400);
        await waitFrames(page, 2);
        const runningBefore = await page.screenshot({clip: STACK_GLOW_CLIP, timeout: TIMEOUT});
        await beginScene(page, 'runningScroll');
        await wheelBurst(page, {x: 500, y: 400, count: 12, deltaY: -20});
        // Let egui's wheel smoothing apply the whole scroll before zooming, so base and head end
        // on the same deterministic view.
        await delay(400);
        await waitFrames(page, 8);
        const runningAfterScroll = await page.screenshot({clip: STACK_GLOW_CLIP, timeout: TIMEOUT});
        for (let i = 0; i < 4; i++) {
            await page.mouse.click(ZOOM_IN_BUTTON.x, ZOOM_IN_BUTTON.y);
            await waitFrames(page, 1);
        }
        await waitFrames(page, 2);
        const runningScrollScene = await endScene(page, 'runningScroll');
        const runningAfterZoom = await page.screenshot({clip: STACK_GLOW_CLIP, timeout: TIMEOUT});
        const runningScrollDiff = pixelDiff(runningBefore, runningAfterScroll);
        const runningZoomDiff = pixelDiff(runningAfterScroll, runningAfterZoom);
        if (runningScrollDiff.changed < 500) {
            throw new Error(`scrolling with a running script did not move the workspace (${runningScrollDiff.changed} px)`);
        }
        if (runningZoomDiff.changed < 300) {
            throw new Error(`the zoom control with a running script did not zoom the workspace (${runningZoomDiff.changed} px)`);
        }
        const glowDuringRun = countGlowPixels(runningAfterZoom);
        if (!(glowDuringRun > glowBeforeRun + 200) && process.env.UI_SPEED_ALLOW_MISSING_GLOW !== '1') {
            throw new Error(`running glow disappeared while scrolling/zooming (${glowDuringRun} yellow px)`);
        }
        const visualName = `visual-${side}-${iteration}-runningScroll.png`;
        await writeFile(join(outputDir, visualName), runningAfterZoom);
        sample.visual = visualName;
        sample.scenes.runningScroll = {
            frames: groupFrames(runningScrollScene.frames),
            maxWasm: runningScrollScene.maxWasm,
        };
        sample.checks.runningScroll = {
            scrollChangedPixels: runningScrollDiff.changed,
            zoomChangedPixels: runningZoomDiff.changed,
            glowPixels: glowDuringRun,
            glowBeforeRun,
        };
        await page.evaluate(() => window.vm.stopAll());
        await waitFrames(page, 3);
        mark('runningScroll');

        }

        // 5. Pan the workspace with the wheel and verify the workspace pixels changed.
        activeScene = 'workspaceScroll';
        await page.mouse.move(620, 400);
        await waitFrames(page, 2);
        const workspaceScrollBefore = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        await beginScene(page, 'workspaceScroll');
        const workspaceScrollInfo = await scrollLong(page, {
            x: 620, y: 400, deltaY: 30, targetFrames: 110, maxMs: 45000, intervalMs: 20,
        });
        const workspaceScrollScene = await endScene(page, 'workspaceScroll');
        const workspaceScrollFrames = groupFrames(workspaceScrollScene.frames);
        if (workspaceScrollFrames.length < 100) {
            throw new Error(`long workspace scroll painted too few frames (${workspaceScrollFrames.length})`);
        }
        // The frame right after the scroll stops is a separate single-frame sample so its DOM
        // update never hides inside (or inflates) the scroll distribution.
        await beginScene(page, 'workspaceStop');
        await delay(800);
        const workspaceStopScene = await endScene(page, 'workspaceStop');
        const workspaceStopFrames = groupFrames(workspaceStopScene.frames);
        if (!workspaceStopFrames.length) {
            throw new Error('no painted frame was captured right after the workspace scroll stopped');
        }
        const stopFrame = Math.max(...workspaceStopFrames);
        const workspaceScrollAfter = await page.screenshot({clip: WORKSPACE_CLIP, timeout: TIMEOUT});
        const workspaceScrollDiff = pixelDiff(workspaceScrollBefore, workspaceScrollAfter);
        if (workspaceScrollDiff.changed < 1000) {
            throw new Error(`workspace wheel did not pan the workspace (changed ${workspaceScrollDiff.changed} px)`);
        }
        sample.scenes.workspaceScroll = {
            frames: workspaceScrollFrames,
            maxWasm: workspaceScrollScene.maxWasm,
        };
        sample.stop = {scene: 'workspaceScroll', frame: stopFrame, frames: workspaceStopFrames};
        sample.checks.workspaceScroll = {
            changedPixels: workspaceScrollDiff.changed,
            paintedFrames: workspaceScrollFrames.length,
            wheelEvents: workspaceScrollInfo.sent,
            scrollMs: +workspaceScrollInfo.elapsedMs.toFixed(0),
            stopFrames: workspaceStopFrames.length,
            stopFrame: +stopFrame.toFixed(2),
        };
        mark('workspaceScroll');

        if (!SCROLL_ONLY) {
        // 6. Open the Costumes tab and scroll the costume list; verify the real scroll offset moved.
        activeScene = 'costumeScroll';
        await page.mouse.click(COSTUME_TAB.x, COSTUME_TAB.y);
        await waitUntil(
            page,
            () => Boolean(window.__uiSpeed?.scrollSeen?.has('asset-list:costume')),
            null,
            {timeoutMs: 30_000, interval: 50, label: `${side} costume asset list`},
        );
        await delay(350);
        await waitFrames(page, 2);
        await page.mouse.move(ASSET_SCROLL_POINT.x, ASSET_SCROLL_POINT.y);
        await waitFrames(page, 1);
        const offsetBefore = await page.evaluate(() => window.__uiSpeed.scrollOffsets.get('asset-list') ?? 0);
        await beginScene(page, 'costumeScroll');
        await wheelBurst(page, {x: ASSET_SCROLL_POINT.x, y: ASSET_SCROLL_POINT.y, count: 12, deltaY: 120});
        await delay(250);
        await waitFrames(page, 2);
        const costumeScene = await endScene(page, 'costumeScroll');
        const offsetAfter = await page.evaluate(() => window.__uiSpeed.scrollOffsets.get('asset-list') ?? 0);
        if (!(offsetAfter - offsetBefore >= 100)) {
            throw new Error(`costume list did not scroll (offset ${offsetBefore} -> ${offsetAfter})`);
        }
        if (!(costumeScene.spans['asset-list:costume'] > 0)) {
            throw new Error(`costume list was not painted during the scroll scene: ${JSON.stringify(costumeScene.spans)}`);
        }
        sample.scenes.costumeScroll = {
            frames: groupFrames(costumeScene.frames),
            maxWasm: costumeScene.maxWasm,
        };
        sample.checks.costumeScroll = {
            offsetBefore,
            offsetAfter,
            spans: costumeScene.spans,
        };
        mark('costumeScroll');

        // 7. Vector editor: pick the Line tool, draw across the costume, and commit with Select.
        activeScene = 'vectorLine';
        const svgBefore = await page.evaluate(readCostumeSvg);
        await waitFrames(page, 1);
        await beginScene(page, 'vectorLine');
        await page.mouse.click(VECTOR_LINE_TOOL.x, VECTOR_LINE_TOOL.y);
        await waitFrames(page, 1);
        await page.mouse.move(VECTOR_LINE_FROM.x, VECTOR_LINE_FROM.y);
        await waitFrames(page, 1);
        await page.mouse.down();
        await page.mouse.move(VECTOR_LINE_TO.x, VECTOR_LINE_TO.y, {steps: 8});
        await waitFrames(page, 1);
        await page.mouse.up();
        await waitFrames(page, 2);
        await page.mouse.click(VECTOR_SELECT_TOOL.x, VECTOR_SELECT_TOOL.y);
        await waitFrames(page, 2);
        const vectorScene = await endScene(page, 'vectorLine');
        await delay(250);
        const svgAfter = await page.evaluate(readCostumeSvg);
        if (svgAfter.index !== svgBefore.index) {
            throw new Error(`vector edit changed the selected costume (${svgBefore.index} -> ${svgAfter.index})`);
        }
        if (!(svgAfter.paths > svgBefore.paths && svgAfter.len > svgBefore.len)) {
            throw new Error(`vector line was not committed to the costume: paths ${svgBefore.paths} -> ${svgAfter.paths}, len ${svgBefore.len} -> ${svgAfter.len}`);
        }
        sample.scenes.vectorLine = {frames: groupFrames(vectorScene.frames), maxWasm: vectorScene.maxWasm};
        sample.checks.vectorLine = {
            costumeIndex: svgAfter.index,
            pathsBefore: svgBefore.paths,
            pathsAfter: svgAfter.paths,
            lenBefore: svgBefore.len,
            lenAfter: svgAfter.len,
        };
        mark('vectorLine');

        // Separate mouse-up and undo from the tool selection, preview and costume load.
        activeScene = 'vectorEdit';
        // rw-app remembers its own asset selection. Select the second tile via
        // the UI (asset_list.rs, 80 px height and 8 px margins on each side).
        await page.mouse.move(ASSET_SCROLL_POINT.x, ASSET_SCROLL_POINT.y);
        await waitFrames(page, 1);
        await wheelBurst(page, {...ASSET_SCROLL_POINT, count: 12, deltaY: -240});
        await waitUntil(page, () => window.__uiSpeed.scrollOffsets.get('asset-list') === 0,
            null, {label: 'return to first costume'});
        const wasmBeforeGrid = await page.evaluate(() => window.__uiSpeed.sampleMemory());
        await beginScene(page, 'vectorOpen');
        await page.mouse.click(48, 236);
        await waitUntil(page, () => window.vm.editingTarget.currentCostume === 1,
            null, {label: 'select paint grid'});
        await waitFrames(page, 8);
        await endScene(page, 'vectorOpen');
        const grid = await page.evaluate(readCostumeSvg);
        if (grid.index !== 1 || grid.rects !== PAINT_ITEMS) throw new Error('paint grid missing');
        await page.mouse.click(VECTOR_LINE_TOOL.x, VECTOR_LINE_TOOL.y);
        await waitFrames(page, 2);
        await page.mouse.move(VECTOR_LINE_FROM.x, VECTOR_LINE_FROM.y);
        await page.mouse.down();
        await waitFrames(page, 1);
        await page.mouse.move(VECTOR_LINE_TO.x, VECTOR_LINE_TO.y, {steps: 3});
        await waitFrames(page, 2);
        // eframe 0.37 web/events.rs install_pointerup runs runner.logic()
        // synchronously outside rAF. Measure both operations from browser input
        // dispatch to the VM handoff (web/assets.js updateSvg), separately from
        // the usual frame distribution. Undo includes waiting for its UI pass.
        await page.evaluate(() => {
            const probe = window.__uiSpeed;
            const vm = window.vm;
            const update = vm._updateSvg;
            const start = event => {
                if ((probe.scene === 'vectorEdit' && event.type === 'pointerup') ||
                    (probe.scene === 'vectorUndo' && event.ctrlKey && event.code === 'KeyZ')) {
                    probe.paintStart = performance.now();
                    window.__paintMark('input', probe.paintStart);
                }
            };
            window.addEventListener('pointerup', start, true);
            window.addEventListener('keydown', start, true);
            vm._updateSvg = function (...args) {
                if (probe.paintStart != null) {
                    probe.paintTimes[probe.scene] = performance.now() - probe.paintStart;
                    probe.paintStart = null;
                    window.__paintMark('vm');
                    try {
                        return update.apply(this, args);
                    } finally {
                        window.__paintMark('vmReturned');
                    }
                }
                return update.apply(this, args);
            };
            probe.paintTimes = {};
            probe.restorePaint = () => {
                vm._updateSvg = update;
                window.removeEventListener('pointerup', start, true);
                window.removeEventListener('keydown', start, true);
            };
        });
        for (const scene of ['vectorEdit', 'vectorUndo']) {
            activeScene = scene;
            await beginScene(page, scene);
            if (scene === 'vectorEdit') await page.mouse.up();
            else await page.keyboard.press('Control+z');
            await waitFrames(page, 2);
            const result = await endScene(page, scene);
            const frames = groupFrames(result.frames);
            await delay(250);
            const saved = await page.evaluate(readCostumeSvg);
            const expected = grid.paths + Number(scene === 'vectorEdit');
            if (!frames.length || saved.index !== grid.index || saved.rects !== PAINT_ITEMS || saved.paths !== expected) {
                throw new Error(`${scene} expected ${expected} paths, got ${JSON.stringify(saved)} in ${frames.length} frames`);
            }
            const wallMs = await page.evaluate(name => window.__uiSpeed.paintTimes[name], scene);
            if (!Number.isFinite(wallMs)) throw new Error(`${scene} missed input or SVG handoff`);
            const growthMiB = (result.maxWasm - wasmBeforeGrid) / (1024 * 1024);
            console.log(`${side} ${scene} input to SVG ${wallMs.toFixed(2)} ms, wasm growth ${growthMiB.toFixed(2)} MiB`);
            sample.scenes[scene] = {frames, maxWasm: result.maxWasm, wallMs};
            sample.checks[scene] = {rects: saved.rects, paths: saved.paths, growthMiB};
            mark(scene);
        }

        sample.checks.paintMarks = await page.evaluate(() => {
            window.__uiSpeed.restorePaint();
            return window.__uiSpeed.paintMarks;
        });
        for (const [scene, marks] of Object.entries(sample.checks.paintMarks)) {
            console.log('PAINT ' + JSON.stringify({side, pair, scene, marks}));
        }

        // 8. Sprite list: scroll it, verify pixels moved, and verify the first tile is another sprite.
        activeScene = 'spriteScroll';
        await page.mouse.click(CODE_TAB.x, CODE_TAB.y);
        await delay(300);
        await waitFrames(page, 2);
        await page.mouse.click(START_TILE.x, START_TILE.y);
        const startSelected = await page.evaluate(async startId => {
            for (let i = 0; i < 120; i++) {
                if (window.vm.editingTarget?.id === startId) return true;
                await window.__uiSpeed.waitFrames(1);
            }
            return false;
        }, state.startId);
        if (!startSelected) {
            throw new Error('clicking the first sprite tile did not select Start Sprite');
        }
        await waitFrames(page, 2);
        await page.mouse.move(1000, 620);
        await waitFrames(page, 1);
        const spriteBefore = await page.screenshot({clip: SPRITE_LIST_CLIP, timeout: TIMEOUT});
        await beginScene(page, 'spriteScroll');
        await wheelBurst(page, {x: 1000, y: 620, count: 12, deltaY: 120});
        await delay(300);
        await waitFrames(page, 2);
        const spriteScene = await endScene(page, 'spriteScroll');
        const spriteAfter = await page.screenshot({clip: SPRITE_LIST_CLIP, timeout: TIMEOUT});
        const spriteDiff = pixelDiff(spriteBefore, spriteAfter);
        if (spriteDiff.changed < 500) {
            throw new Error(`sprite list wheel did not scroll (changed ${spriteDiff.changed} px)`);
        }
        await page.mouse.click(START_TILE.x, START_TILE.y);
        const afterScrollTarget = await page.evaluate(async startId => {
            for (let i = 0; i < 120; i++) {
                const id = window.vm.editingTarget?.id;
                if (id && id !== startId) {
                    return {id, name: window.vm.editingTarget.sprite?.name};
                }
                await window.__uiSpeed.waitFrames(1);
            }
            return null;
        }, state.startId);
        if (!afterScrollTarget) {
            throw new Error('after scrolling, the first sprite tile still selected Start Sprite');
        }
        sample.scenes.spriteScroll = {
            frames: groupFrames(spriteScene.frames),
            maxWasm: spriteScene.maxWasm,
        };
        sample.checks.spriteScroll = {
            changedPixels: spriteDiff.changed,
            before: 'Start Sprite',
            after: afterScrollTarget.name,
        };
        mark('spriteScroll');

        // 9. Idle: one second without input; count actual GPU / WebGL draws.
        activeScene = 'idle';
        await page.mouse.move(650, 26);
        await waitFrames(page, 2);
        const idle = await measureIdle(page);
        sample.scenes.idle = {frames: idle.frames, maxWasm: idle.maxWasm, idle: idle.stats};
        sample.checks.idle = {
            drawsPerSec: +idle.stats.drawsPerSec.toFixed(2),
            rafPerSec: +idle.stats.rafPerSec.toFixed(1),
        };
        mark('idle');

        }
        sample.maxWasmTotal = await page.evaluate(() => window.__uiSpeed.maxWasmTotal);
        sample.memoryProbe = await page.evaluate(() => {
            const S = window.__uiSpeed;
            return {
                meta: S.memMeta,
                byScene: S.memByScene,
                growth: S.growth,
                binStats: S.binStats,
                sendStats: S.sendStats,
                marks: S.sceneMarks,
                allocEvents: S.allocEvents,
                allocSeries: S.allocSeries,
                memProbeError: S.memProbeError,
            };
        });
        console.log(`MEMPROBE ${side} pair ${pair} iter ${iteration} ` +
            JSON.stringify({meta: sample.memoryProbe.meta, growth: sample.memoryProbe.growth}));
        if (diagnostics.pageErrors.length) {
            throw new Error(`page errors: ${diagnostics.pageErrors.join(' | ')}`);
        }
    } catch (error) {
        await fail(error);
    } finally {
        await contextMain.close().catch(() => {});
    }

    if (!SCROLL_ONLY) {
    // The variable-manager tab is an addon, so it gets its own fresh page with only that addon on.
    activePage = null;
    activeScene = 'variableSetup';
    const contextVariable = await newContext(browser, origin, {
        ...DISABLED_ADDONS,
        'variable-manager': {enabled: true},
    });
    try {
        const page = await contextVariable.newPage();
        activePage = page;
        const diagnostics = attachDiagnostics(page);
        sample.errors.variable = diagnostics;
        await page.goto(editorUrl, {waitUntil: 'domcontentloaded', timeout: TIMEOUT});
        await waitUntil(
            page,
            () => Boolean(window.__uiSpeed && window.__uiSpeed.readyAt !== null),
            null,
            {timeoutMs: 90_000, interval: 50, label: `${side} variable page ready`},
        );
        await waitFrames(page, 2);
        await endScene(page, 'startup');
        mark('variableSetupReady');
        const probed = await page.evaluate(installHostProbes);
        if (!probed) throw new Error('host probes could not be installed on the variable page');
        await page.evaluate(() => {
            window.__uiSpeed.wallStart = performance.now();
        });
        await beginScene(page, 'variableSetup');
        await page.locator('#project-file').setInputFiles({
            name: 'ui-speed-fixture.sb3',
            mimeType: 'application/octet-stream',
            buffer: fixture.bytes,
        });
        await waitUntil(page, waitForLoadCondition, want, {
            timeoutMs: 90_000,
            interval: 50,
            label: `${side} variable-page project load`,
        });
        await waitFrames(page, 2);
        await endScene(page, 'variableSetup');
        mark('variableLoad');

        // Open the Variables tab. Its width is text-dependent, so try the likely centers; only a
        // real getVariables invocation from the addon controller proves the tab opened.
        activeScene = 'variableSetup';
        await page.mouse.click(CODE_TAB.x, CODE_TAB.y);
        await delay(250);
        await waitFrames(page, 2);
        const leftClip = {x: 0, y: 92, width: 782, height: 628};
        const panelBefore = await page.screenshot({clip: leftClip, timeout: TIMEOUT});
        const getVariables = () => page.evaluate(
            () => window.__uiSpeed.invokes.filter(item => item.method === 'getVariables').length,
        );
        const invocationsBefore = await getVariables();
        let variableTabClick = null;
        for (const x of [370, 350, 390, 334, 410, 314]) {
            await page.mouse.click(x, 70);
            await delay(350);
            if (await getVariables() > invocationsBefore) {
                variableTabClick = {x, y: 70};
                break;
            }
        }
        if (!variableTabClick) {
            throw new Error('clicking the Variables tab never invoked getVariables');
        }
        await waitFrames(page, 2);
        const panelAfter = await page.screenshot({clip: leftClip, timeout: TIMEOUT});
        const panelDiff = pixelDiff(panelBefore, panelAfter);
        if (panelDiff.changed < 5000) {
            throw new Error(`variable manager panel did not appear (changed ${panelDiff.changed} px)`);
        }
        sample.checks.variableManagerTab = {
            click: variableTabClick,
            changedPixels: panelDiff.changed,
        };
        mark('variableTab');

        // 10. Run the project while the variable manager tab is open.
        activeScene = 'variableRun';
        const beforeRun = await page.evaluate(() => ({
            counter: Number(window.vm.runtime.getTargetForStage().variables.runcounter?.value ?? NaN),
            threads: window.vm.runtime.threads?.length ?? 0,
            getVariables: window.__uiSpeed.invokes.filter(item => item.method === 'getVariables').length,
        }));
        const runStartWall = await page.evaluate(() => performance.now());
        await beginScene(page, 'variableRun');
        await page.mouse.click(GREEN_FLAG.x, GREEN_FLAG.y);
        const runStarted = await page.evaluate(async start => {
            for (let i = 0; i < 240; i++) {
                const value = Number(window.vm.runtime.getTargetForStage()?.variables?.runcounter?.value);
                if (Number.isFinite(value) && value > start) return true;
                await window.__uiSpeed.waitFrames(1);
            }
            return false;
        }, beforeRun.counter);
        if (!runStarted) {
            throw new Error(`green flag did not run the project (Run Counter stayed ${beforeRun.counter})`);
        }
        await delay(1000);
        const runScene = await endScene(page, 'variableRun');
        const runWallMs = await page.evaluate(start => performance.now() - start, runStartWall);
        const afterRun = await page.evaluate(() => ({
            counter: Number(window.vm.runtime.getTargetForStage().variables.runcounter?.value ?? NaN),
            threads: window.vm.runtime.threads?.length ?? 0,
            bloodRunning: Boolean(window.vm.blood?.running || window.vm.blood?.status === 'bloodwarp'),
            getVariables: window.__uiSpeed.invokes.filter(item => item.method === 'getVariables').length,
        }));
        const runDelta = afterRun.counter - beforeRun.counter;
        const getVariablesDelta = afterRun.getVariables - beforeRun.getVariables;
        if (!(Number.isFinite(runDelta) && runDelta >= 2)) {
            throw new Error(`project did not keep running during the window (Run Counter ${beforeRun.counter} -> ${afterRun.counter})`);
        }
        if (!(afterRun.threads > 0 || afterRun.bloodRunning)) {
            throw new Error(`project reports neither VM threads nor a running BloodWarp engine (threads ${afterRun.threads}, blood ${afterRun.bloodRunning})`);
        }
        if (!(getVariablesDelta >= 2)) {
            throw new Error(`variable manager did not poll getVariables while running (${getVariablesDelta} calls)`);
        }
        sample.scenes.variableRun = {
            frames: groupFrames(runScene.frames),
            wallMs: runWallMs,
            maxWasm: runScene.maxWasm,
        };
        sample.checks.variableRun = {
            counterBefore: beforeRun.counter,
            counterAfter: afterRun.counter,
            threads: afterRun.threads,
            bloodRunning: afterRun.bloodRunning,
            getVariablesCalls: getVariablesDelta,
            wallMs: +runWallMs.toFixed(1),
        };
        mark('variableRun');
        const maxWasmHere = await page.evaluate(() => window.__uiSpeed.maxWasmTotal);
        sample.maxWasmTotal = Math.max(sample.maxWasmTotal || 0, maxWasmHere);
        if (diagnostics.pageErrors.length) {
            throw new Error(`page errors: ${diagnostics.pageErrors.join(' | ')}`);
        }
    } catch (error) {
        await fail(error);
    } finally {
        await contextVariable.close().catch(() => {});
    }

    }

    for (const scene of SCENE_ORDER) {
        const data = sample.scenes[scene];
        if (!data) continue;
        const stats = frameStats(data.frames);
        data.p50 = stats.p50;
        data.p95 = stats.p95;
        data.frameCount = stats.count;
        data.frames = data.frames.map(value => +value.toFixed(3));
    }
    return sample;
}

function median(values) {
    const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
    return percentile(valid, 0.5);
}

function range(values) {
    const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!valid.length) return null;
    return {min: valid[0], max: valid[valid.length - 1]};
}

function fmt(value, digits = 2) {
    return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function formatRatio(numerator, denominator) {
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return '—';
    if (denominator === 0) return numerator === 0 ? '—' : '∞';
    if (numerator === 0) return '0.00×';
    return `${(numerator / denominator).toFixed(2)}×`;
}

function formatRange(values, digits = 2) {
    const span = range(values);
    if (!span) return '—';
    return `${fmt(span.min, digits)}–${fmt(span.max, digits)}`;
}

function summarizeScene(samples, side, scene) {
    const sideSamples = samples.filter(sample => sample.side === side);
    const data = sideSamples.map(sample => sample.scenes[scene]).filter(Boolean);
    // Each sample contributes one p50 and one p95 from its painted frames; the reported number is
    // the median across samples and ばらつき is the min–max across samples.
    const p50s = data.map(entry => entry.p50).filter(Number.isFinite);
    const p95s = data.map(entry => entry.p95).filter(Number.isFinite);
    const walls = data.map(entry => entry.wallMs).filter(Number.isFinite);
    const maxWasm = Math.max(0, ...data.map(entry => entry.maxWasm || 0));
    const frames = data.reduce((sum, entry) => sum + (entry.frameCount || 0), 0);
    const frameWorst = data.flatMap(entry => entry.frames || []).filter(Number.isFinite);
    return {
        samples: data.length,
        p50: median(p50s),
        p95: median(p95s),
        worstP50: p50s.length ? Math.max(...p50s) : null,
        worstP95: p95s.length ? Math.max(...p95s) : null,
        worstFrame: frameWorst.length ? Math.max(...frameWorst) : null,
        frames,
        p50Range: range(p50s),
        p95Range: range(p95s),
        wallMedian: median(walls),
        wallRange: range(walls),
        walls,
        maxWasm,
    };
}

function summarizeStop(samples, side) {
    const frames = samples
        .filter(sample => sample.side === side)
        .map(sample => sample.stop?.frame)
        .filter(Number.isFinite);
    return {
        samples: frames.length,
        median: median(frames),
        worst: frames.length ? Math.max(...frames) : null,
        best: frames.length ? Math.min(...frames) : null,
        range: range(frames),
    };
}

function summarizeIdle(samples, side) {
    const entries = samples
        .filter(sample => sample.side === side)
        .map(sample => sample.scenes.idle?.idle)
        .filter(Boolean);
    const pick = key => entries.map(entry => entry[key]).filter(Number.isFinite);
    return {
        samples: entries.length,
        drawsPerSec: median(pick('drawsPerSec')),
        drawsPerSecRange: range(pick('drawsPerSec')),
        gpuSubmitsPerSec: median(pick('gpuSubmitsPerSec')),
        glDrawsPerSec: median(pick('glDrawsPerSec')),
        rafPerSec: median(pick('rafPerSec')),
        gpuQueueAvailable: entries.some(entry => entry.gpuQueueAvailable),
    };
}

function paintPhases(scene, marks) {
    const first = (key, after = -Infinity) => marks.find(([name, at]) => name === key && at >= after)?.[1];
    const opening = scene === 'vectorOpen';
    const input = first(opening ? 'down' : 'input');
    const begin = first(opening ? 'decode' : 'scene', input);
    if (begin == null) return null;
    const installed = first(opening ? 'decoded' : 'installed', begin);
    const ui = marks.find(([name, start, end]) => name === 'app-ui' && start <= begin && end >= begin)?.[1];
    const canvas = first('canvas', installed);
    const painted = first('painted', canvas);
    const raster = first('raster', canvas);
    const texture = first('texture', raster);
    const submit = first('submit', painted);
    const common = {
        wait: ui - input,
        scene: installed - begin,
        canvas: painted - canvas,
        raster: texture - raster,
        texture: painted - texture,
        submit: submit - input,
    };
    if (opening) return common;
    const saving = first('export', installed);
    const saved = first('exported', saving);
    const queued = first('queued', saved);
    const vm = first('vm', saved);
    return {
        ...common,
        // Older editors process undo after image(), in which case the
        // restored artwork is only rasterized on the next UI pass.
        otherUI: begin - ui + (saving - installed) - (painted <= saving ? common.canvas : 0),
        export: saved - saving,
        send: queued - saved,
        queue: vm - queued,
        vm: first('vmReturned', vm) - vm,
        work: vm - ui,
        wall: vm - input,
    };
}

function buildSummary({baseSha, headSha, browserVersion, platform, pairs, samples, fixture, failure, visual, a11yOff = false}) {
    const base = Object.fromEntries(SCENE_ORDER.map(scene => [scene, summarizeScene(samples, 'base', scene)]));
    const head = Object.fromEntries(SCENE_ORDER.map(scene => [scene, summarizeScene(samples, 'head', scene)]));
    const off = a11yOff
        ? Object.fromEntries(SCENE_ORDER.map(scene => [scene, summarizeScene(samples, 'head-off', scene)]))
        : null;
    const baseStop = summarizeStop(samples, 'base');
    const headStop = summarizeStop(samples, 'head');
    const offStop = a11yOff ? summarizeStop(samples, 'head-off') : null;
    const baseIdle = summarizeIdle(samples, 'base');
    const headIdle = summarizeIdle(samples, 'head');
    const maxWasmFor = side => {
        const totals = samples.filter(sample => sample.side === side).map(sample => sample.maxWasmTotal || 0);
        return Math.max(0, ...totals) / (1024 * 1024);
    };
    const baseWasm = maxWasmFor('base');
    const headWasm = maxWasmFor('head');
    const sampleCount = side => samples.filter(sample => sample.side === side).length;

    const lines = [
        '## FastWarp UI speed',
        '',
        `- base: \`${baseSha}\`, head: \`${headSha}\``,
        `- ${platform}, Chromium ${browserVersion}, 1280×720 DPR 1, en-US, light, addons off (variable-manager on only for its scene)`,
        `- ${pairs} pairs (${sampleCount('base')} base + ${sampleCount('head')} head${a11yOff ? ` + ${sampleCount('head-off')} head with ?a11y=0` : ''} samples), same runner, alternating order ${a11yOff ? 'A B C C B A …' : 'A B B A …'}; a fresh browser context per sample.`,
        '- ソフト描画ランナーのため GPU 時間・fps は性能の主張に使いません。指標は UI パス(egui の app-ui)または GPU 提出を行ったフレームの rAF / 初回 ResizeObserver コールバック内の JS + wasm 実行時間(フレームごとに合算)です。待機時の行だけ全 rAF ティックです。',
        '- 比 = base ÷ head(1 超で head が速い)。値は各サンプルのフレーム分布の p50 / p95 の中央値、ばらつきはサンプル間の最小–最大です。',
        `- 合成した作品: スプライト ${fixture.info.sprites}(重いスプライトに ${fixture.info.heavyBlocks} ブロック、${fixture.info.heavyCostumes} コスチューム、実行中のまま残る長いスクリプトと放送で点滅する短いスクリプト)、グローバル変数 ${fixture.info.globalVariables + fixture.info.runCounterVariable + fixture.info.blinkCountVariable}、放送 ${fixture.info.broadcastMessages}、リスト ${fixture.info.lists}×${fixture.info.listItems} 項目。`,
        '',
        '| 場面 | base p50 / p95 (ms) | head p50 / p95 (ms) | 比 p50 / p95 (base÷head) | ばらつき p50 base / head (ms) | ばらつき p95 base / head (ms) | wasm最大 base / head (MiB) |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const scene of SCENE_ORDER) {
        const b = base[scene];
        const h = head[scene];
        lines.push(`| ${SCENE_LABELS[scene]} | ${fmt(b.p50)} / ${fmt(b.p95)} | ${fmt(h.p50)} / ${fmt(h.p95)} | ` +
            `${formatRatio(b.p50, h.p50)} / ${formatRatio(b.p95, h.p95)} | ` +
            `${formatRange(b.p50Range ? [b.p50Range.min, b.p50Range.max] : [])} / ${formatRange(h.p50Range ? [h.p50Range.min, h.p50Range.max] : [])} | ` +
            `${formatRange(b.p95Range ? [b.p95Range.min, b.p95Range.max] : [])} / ${formatRange(h.p95Range ? [h.p95Range.min, h.p95Range.max] : [])} | ` +
            `${fmt(b.maxWasm / (1024 * 1024))} / ${fmt(h.maxWasm / (1024 * 1024))} |`);
    }

    if (off) {
        lines.push(
            '',
            '### 3方式 (base=main, head=PR, head-off=PR + `?a11y=0`) — p50 / p95 / 最悪',
            '',
            '各行は各サンプルのフレーム分布の p50 / p95 の中央値、最悪はサンプル中の最大 p95、括弧内はサンプル中の最大フレーム時間 (ms) です。',
            '',
            '| 場面 | base p50 / p95 / 最悪 (最大フレーム) | head p50 / p95 / 最悪 (最大フレーム) | head-off p50 / p95 / 最悪 (最大フレーム) |',
            '| --- | ---: | ---: | ---: |',
        );
        const worst = s => `${fmt(s.p50)} / ${fmt(s.p95)} / ${fmt(s.worstP95)} (${fmt(s.worstFrame)})`;
        for (const scene of SCENE_ORDER) {
            lines.push(`| ${SCENE_LABELS[scene]} | ${worst(base[scene])} | ${worst(head[scene])} | ${worst(off[scene])} |`);
        }
        const stopCell = s => `${fmt(s.median)} (${fmt(s.worst)})`;
        lines.push(
            '',
            'スクロール停止直後の1枚 (停止後ウィンドウ内の最大フレーム、中央値 (最悪)、ms):',
            '',
            '| 指標 | base | head | head-off |',
            '| --- | ---: | ---: | ---: |',
            `| 停止直後の1枚 | ${stopCell(baseStop)} | ${stopCell(headStop)} | ${stopCell(offStop)} |`,
        );
    }

    lines.push(
        '',
        '### 操作時間・メモリ・待機時の描画',
        '',
        '| 指標 | base 中央値 [最小–最大] | head 中央値 [最小–最大] | 比 (base÷head) |',
        '| --- | ---: | ---: | ---: |',
    );
    for (const [scene, label] of [['startup', '起動→操作可能 (ms)'], ['load', '大きな作品の読み込み (ms)'], ['selectHeavy', '重いスプライト選択→表示 (ms)'],
        ['vectorEdit', '線の確定からVMへのSVG引き渡しまで (ms)'],
        ['vectorUndo', '元に戻すキーの押下からVMへのSVG引き渡しまで (ms)']]) {
        if (!SCENE_ORDER.includes(scene)) continue;
        const b = base[scene];
        const h = head[scene];
        lines.push(`| ${label} | ${fmt(b.wallMedian, 1)} [${formatRange(b.walls, 1)}] | ${fmt(h.wallMedian, 1)} [${formatRange(h.walls, 1)}] | ${formatRatio(b.wallMedian, h.wallMedian)} |`);
    }
    lines.push(`| wasm メモリ最大 (MiB) | ${fmt(baseWasm)} | ${fmt(headWasm)} | ${formatRatio(baseWasm, headWasm)} |`);
    lines.push(`| 待機時 描画回数/秒 (GPU submit + GL draw) | ${fmt(baseIdle.drawsPerSec)} [${formatRange(baseIdle.drawsPerSecRange ? [baseIdle.drawsPerSecRange.min, baseIdle.drawsPerSecRange.max] : [])}] | ${fmt(headIdle.drawsPerSec)} [${formatRange(headIdle.drawsPerSecRange ? [headIdle.drawsPerSecRange.min, headIdle.drawsPerSecRange.max] : [])}] | ${formatRatio(baseIdle.drawsPerSec, headIdle.drawsPerSec)} |`);
    lines.push(`| 待機時 GPU submit/秒 | ${fmt(baseIdle.gpuSubmitsPerSec)} | ${fmt(headIdle.gpuSubmitsPerSec)} | ${formatRatio(baseIdle.gpuSubmitsPerSec, headIdle.gpuSubmitsPerSec)} |`);
    lines.push(`| 待機時 GL draw/秒 | ${fmt(baseIdle.glDrawsPerSec)} | ${fmt(headIdle.glDrawsPerSec)} | ${formatRatio(baseIdle.glDrawsPerSec, headIdle.glDrawsPerSec)} |`);
    lines.push(`| 待機時 rAF/秒 | ${fmt(baseIdle.rafPerSec, 1)} | ${fmt(headIdle.rafPerSec, 1)} | ${formatRatio(baseIdle.rafPerSec, headIdle.rafPerSec)} |`);
    lines.push(`| スクロール停止直後の1枚 中央値 / 最悪 (ms) | ${fmt(baseStop.median)} / ${fmt(baseStop.worst)} | ${fmt(headStop.median)} / ${fmt(headStop.worst)} | ${formatRatio(baseStop.median, headStop.median)} |`);

    const phases = samples.filter(sample => sample.checks.paintMarks).map(sample => ({
        side: sample.side,
        open: paintPhases('vectorOpen', sample.checks.paintMarks.vectorOpen),
        undo: paintPhases('vectorUndo', sample.checks.paintMarks.vectorUndo),
    }));
    if (phases.some(p => p.open && p.undo)) {
        lines.push('', '### ペイントの区間別中央値（ms）', '',
            'GPU提出は描画コマンドを渡す時点。GPUの完了は含みません。各行を個別に集計しています。', '',
            '| 区間 | base | head |', '| --- | ---: | ---: |');
        for (const [scene, key, label] of [
            ['open', 'submit', 'コスチュームの押下から読み込み後のGPU提出まで'],
            ['open', 'scene', 'アセットのデコードとSVG読み込み、木の構築'],
            ['undo', 'wait', '元に戻すキーから該当UIパスの開始まで'],
            ['undo', 'scene', '描画木と境界の更新'],
            ['undo', 'canvas', 'キャンバス画像の更新'],
            ['undo', 'raster', '　うちラスタライズ'],
            ['undo', 'texture', '　うちテクスチャ登録と画像配置'],
            ['undo', 'otherUI', 'その他のUI処理と履歴操作'],
            ['undo', 'export', 'SVG書き出し'],
            ['undo', 'send', 'JSON変換とホストへの送信'],
            ['undo', 'queue', '送信後の描画処理とVM呼び出し待ち'],
            ['undo', 'vm', 'VM呼び出し後の同期処理'],
            ['undo', 'submit', '元に戻すキーからGPU提出まで'],
        ]) {
            const values = ['base', 'head'].map(side =>
                median(phases.filter(p => p.side === side).map(p => p[scene]?.[key])));
            lines.push(`| ${label} | ${fmt(values[0])} | ${fmt(values[1])} |`);
        }
    }

    lines.push('', '### 計測が操作をしたことの確認', '');
    if (samples.length) {
        const first = {base: samples.find(sample => sample.side === 'base'), head: samples.find(sample => sample.side === 'head')};
        const summarizeChecks = sample => {
            const c = sample?.checks || {};
            return [
                `読み込み: ${c.load?.targets} targets / ${c.load?.heavyBlocks} blocks / ${c.load?.heavyCostumes} costumes / ${c.load?.variables} variables / lists ${JSON.stringify(c.load?.lists)}`,
                `重いスプライト選択: ${c.selectHeavy?.target}(workspace 変化 ${c.selectHeavy?.workspaceChangedPixels} px, poll ${JSON.stringify(c.selectHeavy?.poll)})`,
                `ブロックドラッグ: ${c.blockDrag?.blockId} ${JSON.stringify(c.blockDrag?.from)}→${JSON.stringify(c.blockDrag?.to)}`,
                `点滅スクリプト: ${c.runningBlink?.runs} 回実行 (${c.runningBlink?.blinkBefore}→${c.runningBlink?.blinkAfter})`,
                `実行中スクロール/拡大: スクロール変化 ${c.runningScroll?.scrollChangedPixels} px / 拡大変化 ${c.runningScroll?.zoomChangedPixels} px / 枠線 ${c.runningScroll?.glowPixels} px`,
                `ワークスペーススクロール: 変化 ${c.workspaceScroll?.changedPixels} px, 描画 ${c.workspaceScroll?.paintedFrames} 枚, 停止後 ${c.workspaceScroll?.stopFrames} 枚 (最大 ${c.workspaceScroll?.stopFrame} ms)`,
                `コスチューム一覧: offset ${c.costumeScroll?.offsetBefore}→${c.costumeScroll?.offsetAfter}`,
                `スプライト一覧: 変化 ${c.spriteScroll?.changedPixels} px, タイル再クリックで ${c.spriteScroll?.before}→${c.spriteScroll?.after}`,
                `ベクター線: paths ${c.vectorLine?.pathsBefore}→${c.vectorLine?.pathsAfter}, len ${c.vectorLine?.lenBefore}→${c.vectorLine?.lenAfter}`,
                ...(c.vectorEdit ? [`多数図形: ${c.vectorEdit.rects} rects, paths ${c.vectorEdit.paths}→${c.vectorUndo?.paths}`] : []),
                `変数管理タブ: click ${JSON.stringify(c.variableManagerTab?.click)}, 変化 ${c.variableManagerTab?.changedPixels} px`,
                `実行: Run Counter ${c.variableRun?.counterBefore}→${c.variableRun?.counterAfter}, BloodWarp 実行 ${c.variableRun?.bloodRunning}, getVariables ${c.variableRun?.getVariablesCalls} 回`,
                `待機: 描画 ${c.idle?.drawsPerSec}/s, rAF ${c.idle?.rafPerSec}/s`,
            ].join(' / ');
        };
        for (const side of ['base', 'head']) {
            if (first[side]) lines.push(`- ${side}: ${summarizeChecks(first[side])}`);
        }
        if (!failure && samples.length === pairs * (a11yOff ? 3 : 2)) {
            lines.push(`- 全 ${samples.length} サンプルで同じ確認が通りました。`);
        }
    }
    if (visual) {
        lines.push(
            '',
            '### 実行中の枠線の見た目 (base と head の同じ場面の画像差)',
            '',
            `- 場面: ${visual.scene}、切り抜き ${JSON.stringify(visual.clip)}、${visual.samples} サンプルと base を比較`,
            `- 差のある画素 (合計差分 > 24/1023): 最大 ${visual.maxChangedPixels} / ${visual.totalPixels} (${(100 * visual.maxChangedPixels / visual.totalPixels).toFixed(2)}%)、許容 ${visual.limit}`,
            `- 画像: ${visual.base} / ${visual.head}`,
        );
    }
    const consoleErrors = samples.flatMap(sample => [
        ...(sample.errors?.main?.consoleErrors || []).map(text => `${sample.side}: ${text}`),
        ...(sample.errors?.variable?.consoleErrors || []).map(text => `${sample.side}: ${text}`),
    ]);
    if (consoleErrors.length) {
        lines.push('', `コンソールエラー ${consoleErrors.length} 件 (失敗条件ではありません):`, '',
            ...consoleErrors.slice(0, 10).map(text => `- ${text}`));
    }
    if (failure) {
        lines.push('', '### 失敗', '', '```', String(failure.stack || failure), '```');
    }
    return lines.join('\n') + '\n';
}

async function main() {
    const args = process.argv.slice(2);
    let pairsArg = null;
    for (const arg of args) {
        if (arg.startsWith('--pairs=')) pairsArg = arg.slice('--pairs='.length);
    }
    const pairs = Number(process.env.UI_SPEED_PAIRS ?? pairsArg ?? 4);
    if (!Number.isInteger(pairs) || pairs < 1 || pairs > 20) {
        throw new Error(`pairs must be an integer from 1 to 20, got ${pairs}`);
    }
    const a11yOff = process.env.UI_SPEED_A11Y_OFF === '1';
    const baseDir = resolve(process.env.UI_SPEED_BASE ?? 'perf-dist/base');
    const headDir = resolve(process.env.UI_SPEED_HEAD ?? 'perf-dist/head');
    const outputDir = resolve(process.env.UI_SPEED_OUTPUT ?? 'perf-results/ui');
    const baseSha = process.env.UI_SPEED_BASE_SHA ?? 'base';
    const headSha = process.env.UI_SPEED_HEAD_SHA ?? 'head';
    const visualLimit = Number(process.env.UI_SPEED_VISUAL_MAX_CHANGED ?? 3000);
    if (!Number.isInteger(visualLimit) || visualLimit < 0) {
        throw new Error(`visual max changed pixels must be a non-negative integer, got ${process.env.UI_SPEED_VISUAL_MAX_CHANGED}`);
    }
    await mkdir(outputDir, {recursive: true});
    const fixture = buildFixture();
    await writeFile(join(outputDir, 'fixture.json'), JSON.stringify({info: fixture.info, bytes: fixture.bytes.length}, null, 2) + '\n');
    await writeFile(join(outputDir, 'samples.jsonl'), '');

    const servers = {
        base: await serveDist(baseDir),
        head: await serveDist(headDir),
    };
    if (a11yOff) servers['head-off'] = await serveDist(headDir);
    const sideQuery = {'head-off': 'a11y=0'};
    let browser = null;
    let browserVersion = 'unknown';
    let failure = null;
    const samples = [];
    try {
        browser = await chromium.launch({channel: 'chromium', headless: true, args: launchArgs});
        browserVersion = browser.version();
        for (let pair = 0; pair < pairs; pair++) {
            // Two sides alternate A B B A. Three sides rotate through all positions so no side
            // is stuck in the same slot: A B C / B C A / C A B.
            const order = a11yOff
                ? [['base', 'head', 'head-off'], ['head', 'head-off', 'base'], ['head-off', 'base', 'head']][pair % 3]
                : (pair % 2 === 0 ? ['base', 'head'] : ['head', 'base']);
            for (const side of order) {
                const iteration = samples.filter(sample => sample.side === side).length + 1;
                const started = Date.now();
                console.log(`[pair ${pair + 1}/${pairs}] measuring ${side} (sample ${iteration})`);
                const sample = await measureSample(browser, {
                    side,
                    pair: pair + 1,
                    origin: servers[side].origin,
                    query: sideQuery[side] || '',
                    fixture,
                    outputDir,
                    iteration,
                });
                sample.orderIndex = samples.length;
                samples.push(sample);
                await appendFile(join(outputDir, 'samples.jsonl'), JSON.stringify(sample) + '\n');
                const brief = SCENE_ORDER.map(scene => {
                    const value = sample.scenes[scene]?.p50;
                    return `${scene}=${Number.isFinite(value) ? value.toFixed(2) : 'n/a'}`;
                }).join(' ');
                console.log(`  ${side} sample ${iteration} done in ${((Date.now() - started) / 1000).toFixed(1)} s: ${brief}`);
                console.log(`  ${side} sample ${iteration} timings (s): ${JSON.stringify(sample.timings)}`);
            }
        }
    } catch (error) {
        failure = error;
        console.error(error?.stack || String(error));
    } finally {
        await browser?.close().catch(() => {});
        await servers.base.close().catch(() => {});
        await servers.head.close().catch(() => {});
        await servers['head-off']?.close().catch(() => {});
    }

    let visual = null;
    if (!failure) {
        const baseSample = samples.find(sample => sample.side === 'base' && sample.visual);
        const headSamples = samples.filter(sample => sample.side === 'head' && sample.visual);
        if (baseSample && headSamples.length) {
            const basePng = await readFile(join(outputDir, baseSample.visual));
            let maxChanged = 0;
            let totalPixels = 0;
            for (const sample of headSamples) {
                const diff = pixelDiff(basePng, await readFile(join(outputDir, sample.visual)));
                maxChanged = Math.max(maxChanged, diff.changed);
                totalPixels = diff.total;
            }
            visual = {
                scene: 'runningScroll',
                clip: STACK_GLOW_CLIP,
                base: baseSample.visual,
                head: headSamples[0].visual,
                samples: headSamples.length,
                changedPixels: maxChanged,
                maxChangedPixels: maxChanged,
                totalPixels,
                limit: visualLimit,
            };
            await writeFile(join(outputDir, 'visual.json'), JSON.stringify(visual, null, 2) + '\n');
            if (maxChanged > visualLimit) {
                failure = new Error(
                    `running-script glow visual diff ${maxChanged}/${totalPixels} px exceeds the limit ${visualLimit} ` +
                    `(${baseSample.visual} vs ${headSamples[0].visual})`,
                );
            }
        }
    }
    const summary = buildSummary({
        baseSha,
        headSha,
        browserVersion,
        platform: `${process.platform} ${process.arch}`,
        pairs,
        samples,
        fixture,
        failure,
        visual,
        a11yOff,
    });
    const payload = {
        generatedAt: new Date().toISOString(),
        base: {sha: baseSha, dir: baseDir},
        head: {sha: headSha, dir: headDir},
        platform: `${process.platform} ${process.arch}`,
        browser: browserVersion,
        pairs,
        order: a11yOff ? 'A B C C B A ...' : 'A B B A ...',
        a11yOff,
        fixture: fixture.info,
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
    console.error('[ui-speed]', error);
    process.exit(1);
});
