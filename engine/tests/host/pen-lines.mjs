// Paired pen moves, byte for byte, and one pen-up move that must not write one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadProjectData } from '../../web/host/loader.js';
import HostAudio from '../../web/host/audio.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';
import { ProjectBuilder } from '../projects/builder.mjs';

const wasm = name => new Uint8Array(fs.readFileSync(process.env.DIST ? `${process.env.DIST}/${name}.wasm` : new URL(`../../dist/${name}.wasm`, import.meta.url)));

function project(miss) {
    const b = new ProjectBuilder('pen-lines');
    const down = b.stmt('pen_penDown');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    const g3hit = b.stmt('motion_gotoxy', { X: 12, Y: 7 });
    if (!miss) return b.flag([down, g1, g2, g3hit]) && b.json();
    const up = b.stmt('pen_penUp');
    const g3 = b.stmt('motion_gotoxy', { X: 20, Y: 7 });
    b.flag([down, g1, g2, up, g3]);
    return b.json();
}

function positionDependentProject() {
    const b = new ProjectBuilder('pen-lines-position-dependent');
    const xpos = b.expr('motion_xposition');
    const plus = b.expr('operator_add', { NUM1: xpos, NUM2: 1 });
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: plus, Y: 6 });
    b.flag([g1, g2]);
    return b.json();
}

function positionAddedProject() {
    const b = new ProjectBuilder('pen-lines-position-added');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_changexby', { DX: 1 });
    b.flag([g1, g2]);
    return b.json();
}

function largeProject() {
    const b = new ProjectBuilder('pen-lines-large');
    const down = b.stmt('pen_penDown');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    b.chain([g1, g2]);
    const rep = b.stmt('control_repeat', { TIMES: 9000, SUBSTACK: g1 });
    const proc = b.procedure('bench', [], [down, rep], { warp: true });
    b.flag([b.callProc(proc)]);
    return b.json();
}

function fenceProject(paired) {
    const b = new ProjectBuilder(paired ? 'pen-lines-fence-pair' : 'pen-lines-fence');
    const down = b.stmt('pen_penDown');
    const g230 = b.stmt('motion_gotoxy', { X: 230, Y: 0 });
    const g240 = b.stmt('motion_gotoxy', { X: 240, Y: 0 });
    const g300 = b.stmt('motion_gotoxy', { X: 300, Y: 0 });
    if (paired) {
        const home = b.stmt('motion_gotoxy', { X: 0, Y: 0 });
        b.flag([down, g230, g240, g300, home]);
    } else {
        const size = () => b.stmt('pen_setPenSizeTo', { SIZE: 1 });
        b.flag([down, g230, size(), g240, size(), g300]);
    }
    return b.json();
}

function randomPairsProject() {
    const b = new ProjectBuilder('pen-lines-random');
    let seed = 123456789;
    const rnd = scale => {
        seed = (seed * 1103515245 + 12345) >>> 0;
        return (seed / 4294967296 - 0.5) * scale;
    };
    const points = [];
    const statements = [b.stmt('pen_penDown')];
    for (let i = 0; i < 20; i++) {
        const x = rnd(400), y = rnd(300);
        points.push([x, y]);
        statements.push(b.stmt('motion_gotoxy', { X: x, Y: y }));
    }
    b.flag(statements);
    return [b.json(), points];
}

function staleColorProject(paired) {
    const b = new ProjectBuilder(paired ? 'pen-lines-stale-color' : 'pen-lines-stale-color-split');
    const down = b.stmt('pen_penDown');
    const color = b.stmt('pen_setPenColorToColor', { COLOR: 0xff0000 });
    const warm = b.stmt('motion_gotoxy', { X: 0, Y: 0 });
    const size = b.stmt('pen_setPenSizeTo', { SIZE: 1 });
    const warm2 = b.stmt('motion_gotoxy', { X: 0, Y: 0 });
    const menu = b.block('pen_menu_colorParam', { fields: { colorParam: ['color', null] }, shadow: true });
    const hue = b.stmt('pen_setPenColorParamTo', { COLOR_PARAM: menu, VALUE: 50 });
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const x2 = paired ? 11 : b.expr('operator_add', { NUM1: b.expr('motion_xposition'), NUM2: 1 });
    const g2 = b.stmt('motion_gotoxy', { X: x2, Y: 6 });
    b.flag([down, color, warm, size, warm2, hue, g1, g2]);
    return b.json();
}

function repeatingProject() {
    const b = new ProjectBuilder('pen-lines-repeat');
    const down = b.stmt('pen_penDown');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    b.chain([g1, g2]);
    const rep = b.stmt('control_repeat', { TIMES: 8, SUBSTACK: g1 });
    const size = b.stmt('pen_setPenSizeTo', { SIZE: 2 });
    const s1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const s2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    const color = b.stmt('pen_setPenColorToColor', { COLOR: 0xff0000 });
    const c1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const c2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    const proc = b.procedure('bench', [], [down, rep, size, s1, s2, color, c1, c2], { warp: true });
    b.flag([b.callProc(proc)]);
    return b.json();
}

function variableProject() {
    const b = new ProjectBuilder('pen-lines-variables');
    b.variable('k', 0);
    const down = b.stmt('pen_penDown');
    const firstSet = b.setVar('k', 10);
    const g1 = b.stmt('motion_gotoxy', { X: b.variableExpr('k'), Y: 5 });
    const between = b.setVar('k', 20);
    const g2 = b.stmt('motion_gotoxy', { X: b.variableExpr('k'), Y: 6 });
    const plus = b.expr('operator_add', { NUM1: b.variableExpr('k'), NUM2: 1 });
    const g3 = b.stmt('motion_gotoxy', { X: plus, Y: 7 });
    b.flag([down, firstSet, g1, between, g2, g3]);
    return b.json();
}

function cloneProject() {
    const b = new ProjectBuilder('pen-lines-clone');
    const menu = b.block('control_create_clone_of_menu', { fields: { CLONE_OPTION: ['_myself_', null] }, shadow: true });
    const create = b.stmt('control_create_clone_of', { CLONE_OPTION: menu });
    b.flag([create]);
    const hat = b.block('control_start_as_clone', { topLevel: true, x: 300, y: 40 });
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    const first = b.chain([g1, g2]);
    b.blocks[hat].next = first;
    b.blocks[first].parent = hat;
    return b.json();
}

function stageProject() {
    const b = new ProjectBuilder('pen-lines-stage');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    b.flag([g1, g2]);
    const out = b.json();
    out.targets[0].blocks = out.targets[1].blocks;
    out.targets[1].blocks = {};
    return out;
}

function invisibleProject() {
    const b = new ProjectBuilder('pen-lines-invisible');
    const hide = b.stmt('looks_hide');
    const g1 = b.stmt('motion_gotoxy', { X: 10, Y: 5 });
    const g2 = b.stmt('motion_gotoxy', { X: 11, Y: 6 });
    b.flag([hide, g1, g2]);
    return b.json();
}

async function runLoose(miss, pj = null, beforeStep = null, extraSteps = false) {
    const base = createFallbackRenderer(null);
    const frames = [];
    const renderer = Object.assign(Object.create(base), {
        drawFrame(memory, cmdPtr, targetPtrs) {
            const u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer);
            const at = cmdPtr >>> 0, lines = u32[(at + 4) >> 2], ptr = u32[at >> 2];
            const runCount = u32[(at + 28) >> 2], runPtr = u32[(at + 24) >> 2];
            frames.push({
                header: new Uint8Array(u8.slice(at, at + 64)),
                lines: new Uint8Array(u8.slice(ptr, ptr + lines * 32)),
                runs: new Uint8Array(u8.slice(runPtr, runPtr + runCount * 12)),
                target: new Uint8Array(u8.slice(targetPtrs[1], targetPtrs[1] + 272))
            });
        }
    });
    const { runtime } = await loadProjectData({
        projectBytes: new TextEncoder().encode(JSON.stringify(pj || project(miss))), assetBytes: async () => null,
        rtBytes: wasm('rt'), bwcBytes: wasm('bwc'), renderer, audio: new HostAudio({ headless: true }), monitors: null, env: {}
    });
    runtime.greenFlag();
    if (beforeStep) beforeStep(runtime);
    for (let k = 0; k < 100 && (runtime.threads.length || (extraSteps && k < 3)); k++) runtime.step();
    return { runtime, frames };
}

async function run(miss, pj = null) {
    const { frames } = await runLoose(miss, pj);
    assert.equal(frames.length, 1);
    return frames[0];
}

function fields(lines, n) {
    const d = new DataView(lines.buffer, lines.byteOffset + n * 32);
    return [...Array.from({ length: 6 }, (_, i) => d.getFloat32(i * 4, true)), d.getUint32(24, true), d.getFloat32(28, true)];
}
function line(width, len, x0, y0, dx, dy, ink = 0x00ff0000, alpha = 1) {
    return [x0, y0, dx, dy, width, len, ink, alpha].map((x, i) => i === 6 ? x : Math.fround(x));
}

const hit = await run(false);
const hitLines = new Uint32Array(hit.header.buffer, hit.header.byteOffset)[1];
assert.equal(hitLines, 4);
assert.deepEqual(Array.from(new Uint32Array(hit.runs.buffer, hit.runs.byteOffset, 3)), [0, 0, 4]);
assert.deepEqual(fields(hit.lines, 0), line(1, 0, 0.5, 0.5, 0, 0));
assert.deepEqual(fields(hit.lines, 1), line(1, Math.sqrt(125), 0.5, 0.5, 10, 5));
assert.deepEqual(fields(hit.lines, 2), line(1, Math.sqrt(2), 10.5, 5.5, 1, 1));
assert.deepEqual(fields(hit.lines, 3), line(1, Math.sqrt(2), 11.5, 6.5, 1, 1));
const miss = await run(true);
const missLines = new Uint32Array(miss.header.buffer, miss.header.byteOffset)[1];
assert.equal(missLines, 3);
const mt = new DataView(miss.target.buffer, miss.target.byteOffset);
assert.equal(mt.getFloat64(0, true), 20);
assert.equal(mt.getFloat64(8, true), 7);
const stalePair = await run(false, staleColorProject(true));
const staleSplit = await run(false, staleColorProject(false));
assert.deepEqual(stalePair.lines, staleSplit.lines);
assert.deepEqual(stalePair.runs, staleSplit.runs);

const repeated = await run(false, repeatingProject());
const repeatLines = new Uint32Array(repeated.header.buffer, repeated.header.byteOffset)[1];
assert.equal(repeatLines, 21);
assert.deepEqual(fields(repeated.lines, 0), line(1, 0, 0.5, 0.5, 0, 0));
assert.deepEqual(fields(repeated.lines, 1), line(1, Math.sqrt(125), 0.5, 0.5, 10, 5));
for (let i = 0; i < 7; i++) {
    assert.deepEqual(fields(repeated.lines, 3 + i * 2), line(1, Math.sqrt(2), 11.5, 6.5, -1, -1));
    assert.deepEqual(fields(repeated.lines, 4 + i * 2), line(1, Math.sqrt(2), 10.5, 5.5, 1, 1));
}
assert.deepEqual(fields(repeated.lines, 17), line(2, Math.sqrt(2), 11, 6, -1, -1));
assert.deepEqual(fields(repeated.lines, 18), line(2, Math.sqrt(2), 10, 5, 1, 1));
assert.deepEqual(fields(repeated.lines, 19).slice(0, 6), line(2, Math.sqrt(2), 11, 6, -1, -1).slice(0, 6));
assert.deepEqual(fields(repeated.lines, 20).slice(0, 6), line(2, Math.sqrt(2), 10, 5, 1, 1).slice(0, 6));
assert.deepEqual(fields(repeated.lines, 19).slice(6), [0x0000ff, 1]);
assert.deepEqual(fields(repeated.lines, 20).slice(6), [0x0000ff, 1]);
const dependent = await run(false, positionDependentProject());
const dt = new DataView(dependent.target.buffer, dependent.target.byteOffset);
assert.equal(dt.getFloat64(0, true), 11);
assert.equal(dt.getFloat64(8, true), 6);

const added = await run(false, positionAddedProject());
const da = new DataView(added.target.buffer, added.target.byteOffset);
assert.equal(da.getFloat64(0, true), 11);
assert.equal(da.getFloat64(8, true), 5);

const variables = await run(false, variableProject());
const dv = new DataView(variables.target.buffer, variables.target.byteOffset);
assert.equal(dv.getFloat64(0, true), 21);
assert.equal(dv.getFloat64(8, true), 7);
assert.deepEqual(fields(variables.lines, 3).slice(0, 6), line(1, Math.sqrt(2), 20.5, 6.5, 1, 1).slice(0, 6));

const cloneRun = await runLoose(false, cloneProject(), null, true);
const clone = cloneRun.runtime.targets.find(target => !target.isStage && !target.isOriginal);
assert.ok(clone);
assert.equal(clone.x, 11);
assert.equal(clone.y, 6);

const dragRun = await runLoose(false, project(false), runtime => {
    runtime.targets.find(target => !target.isStage).dragging = true;
});
const dragged = dragRun.runtime.targets.find(target => !target.isStage);
assert.equal(dragged.x, 0);
assert.equal(dragged.y, 0);

const stageRun = await runLoose(false, stageProject());
const stage = stageRun.runtime.targets.find(target => target.isStage);
assert.equal(stage.x, 0);
assert.equal(stage.y, 0);

const invisible = await run(false, invisibleProject());
const di = new DataView(invisible.target.buffer, invisible.target.byteOffset);
assert.equal(di.getFloat64(0, true), 11);
assert.equal(di.getFloat64(8, true), 6);

const large = await run(false, largeProject());
const largeHead = new Uint32Array(large.header.buffer, large.header.byteOffset);
assert.equal(largeHead[1], 18001);
assert.equal(largeHead[2], 32768);
assert.deepEqual(fields(large.lines, 18000), line(1, Math.sqrt(2), 10.5, 5.5, 1, 1));

const fence = await run(false, fenceProject(false));
const dfence = new DataView(fence.target.buffer, fence.target.byteOffset);
assert.equal(dfence.getFloat64(0, true), 245);
assert.deepEqual(fields(fence.lines, 2).slice(0, 6), line(1, 10, 230.5, 0.5, 10, 0).slice(0, 6));
assert.deepEqual(fields(fence.lines, 3).slice(0, 6), line(1, 5, 240.5, 0.5, 5, 0).slice(0, 6));

const fencePair = await run(false, fenceProject(true));
const dfp = new DataView(fencePair.target.buffer, fencePair.target.byteOffset);
assert.equal(dfp.getFloat64(0, true), 0);
assert.deepEqual(fields(fencePair.lines, 3).slice(0, 6), line(1, 5, 240.5, 0.5, 5, 0).slice(0, 6));
assert.deepEqual(fields(fencePair.lines, 4).slice(0, 6), line(1, 245, 245.5, 0.5, -245, 0).slice(0, 6));

const [randomProject, randomPoints] = randomPairsProject();
const randomHit = await run(false, randomProject);
assert.equal(new Uint32Array(randomHit.header.buffer, randomHit.header.byteOffset)[1], 21);
let px = 0, py = 0;
assert.deepEqual(fields(randomHit.lines, 0), line(1, 0, 0.5, 0.5, 0, 0));
for (let i = 0; i < randomPoints.length; i++) {
    const [nx, ny] = randomPoints[i];
    const x0 = px + 0.5, y0 = py + 0.5, x1 = nx + 0.5, y1 = ny + 0.5;
    const dx = x1 - x0, dy = y1 - y0;
    assert.deepEqual(fields(randomHit.lines, i + 1), line(1, Math.sqrt(dx * dx + dy * dy), x0, y0, dx, dy));
    px = nx; py = ny;
}
console.log('pen-lines: pair bytes, stale colour, pen-up miss, variables, clones, drag, stage, invisibility, arena and random input ok');
