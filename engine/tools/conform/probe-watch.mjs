import {mkdirSync, writeFileSync} from 'node:fs';
import {ProjectBuilder} from '../../tests/projects/builder.mjs';
import {serve} from '../ref/server.mjs';
import {launch, openProject} from './common.mjs';

const root = new URL('../../corpus/probe/watch_probe/', import.meta.url).pathname;
const num = v => [4, String(v)];
const days = b => b.expr('sensing_dayssince2000');
const elapsed = b => b.expr('operator_multiply', {
    NUM1: b.expr('operator_subtract', {NUM1: days(b), NUM2: b.variableExpr('mark')}),
    NUM2: num(86400000)
});
function build() {
    const b = new ProjectBuilder('watch_probe');
    for (const v of ['tick', 'mark', 'done', 'noop', 'atdone']) b.variable(v, 0);
    const hold = b.procedure('hold', [['ms', 's']], [
        b.setVar('mark', days(b)),
        b.stmt('control_repeat_until', {
            CONDITION: b.expr('operator_gt', {OPERAND1: elapsed(b), OPERAND2: b.argExpr('ms')}),
            SUBSTACK: b.chain([b.changeVar('noop', num(1))])
        })
    ], {warp: true, x: 40, y: 350});
    const snap = b.procedure('snap', [], [
        b.setVar('atdone', b.variableExpr('tick'))
    ], {warp: true, x: 40, y: 450});
    const tests = b.procedure('tests', [], [
        b.stmt('control_wait', {DURATION: num(0)}),
        b.setVar('tick', num(0)),
        b.stmt('event_broadcast', {BROADCAST_INPUT: b.broadcast('go')}),
        b.callProc(hold, [num(700)]),
        b.callProc(snap, []),
        b.setVar('done', num(1))
    ], {warp: false, x: 40, y: 200});
    b.flag([b.callProc(tests, [])], 40, 40);
    const [, bid] = b.broadcast('go');
    const hat = b.block('event_whenbroadcastreceived', {topLevel: true, x: 300, y: 40, fields: {BROADCAST_OPTION: ['go', bid]}});
    const spark = b.changeVar('tick', num(1));
    const first = b.chain([b.stmt('control_forever', {SUBSTACK: b.chain([spark])})]);
    b.blocks[hat].next = first;
    b.blocks[first].parent = hat;
    const project = b.json();
    // move ticker hat to a second sprite (like ctrl_T), variables stay on Stage
    project.targets[0].variables = project.targets[1].variables;
    project.targets[0].lists = project.targets[1].lists;
    project.targets[1].variables = {};
    project.targets[1].lists = {};
    const moved = {};
    for (const id of [hat, first, spark]) { moved[id] = project.targets[1].blocks[id]; delete project.targets[1].blocks[id]; }
    const base = project.targets[1];
    project.targets.push({...structuredClone(base), name: 'ticker', variables: {}, blocks: moved, layerOrder: 2});
    base.layerOrder = 1;
    mkdirSync(root, {recursive: true});
    b.write(root);
    writeFileSync(root + 'project.json', JSON.stringify(project));
}
build();
const server = await serve(), browser = await launch();
try {
    const {page, errors} = await openProject(browser, server, 'bw', 'probe/watch_probe', {virtual: false, seed: 1});
    await page.evaluate(() => ref.flag());
    for (let i = 0; i < 10; i++) {
        const r = await page.evaluate(() => ref.step(1, {gpu: false}));
        const state = await page.evaluate(() => ref.state(false));
        const order = await page.evaluate(() => ref.player.runtime.threads.map(t => (t.target?.name || '?') + ':' + (t.script?.index ?? '?')).join(','));
        const vars = Object.fromEntries(state.find(t => t.name === 'Stage').vars);
        console.log('frame', i, 'cpu', r.cpu?.[0], 'threads', order, JSON.stringify(vars));
        if (vars.done === 1) break;
        await new Promise(ok => setTimeout(ok, 20));
    }
    console.log('errors', errors);
    // Parity trace: log slow scheduler passes (watchdog yields) with ctrl_tick before/after.
    const p2 = await browser.newPage({viewport: {width: 480, height: 360}});
    await p2.goto(`http://127.0.0.1:${server.address().port}/web/index.html?headless`);
    await p2.evaluate(() => ref.load('parity', {virtual: false}));
    await p2.evaluate(() => {
        const rt = ref.player.runtime;
        window.traceLog = [];
        const stage = () => rt.targets.find(t => t.isStage);
        const tickVar = () => stage().info.variables.find(v => v.name === 'ctrl_tick');
        const readTick = () => { try { return stage().readVariable(tickVar()); } catch { return '?'; } };
        const orig = rt.projectExports.threads;
        let frame = 0, pass = 0;
        window.traceFrame = () => { ++frame; pass = 0; };
        const tableInfo = () => {
            const sc = rt.scheduler, si = sc.statePtr >> 2;
            if (rt.values.memory.buffer !== rt.values._buffer) rt.values.refresh();
            const i32 = rt.values.i32;
            const count = i32[si + 1] >>> 0;
            const base = (i32[si] >>> 0) >> 2;
            const out = [];
            for (let k = 0; k < count; k++) {
                const d = i32[base + k] >>> 0;
                if (!d) { out.push('-'); continue; }
                const slot = i32[(d >> 2) + 5] >>> 0;
                const th = sc.slotThreads[slot];
                out.push(`${th?.target?.name || '?'}:${th?.script?.index ?? '?'}(${i32[(d >> 2) + 3]})`);
            }
            return count + '[' + out.join(',') + ']';
        };
        rt.projectExports = Object.assign({}, rt.projectExports, {
            threads (st) {
                const t0 = performance.now(), before = readTick();
                const tb = tableInfo();
                const r = orig(st);
                const dt = performance.now() - t0;
                ++pass;
                if (dt > 20) window.traceLog.push(`f${frame}p${pass} dt=${dt.toFixed(1)} tick ${before}->${readTick()} tableBefore=${tb} tableAfter=${tableInfo()}`);
                return r;
            }
        });
    });
    await p2.evaluate(() => ref.flag());
    for (let f = 0; f < 60; f++) {
        const info = await p2.evaluate(() => {
            window.traceFrame();
            ref.step(1, {gpu: false});
            const out = ref.list('output') ?? [];
            return {n: out.length, group: out.some(v => String(v).includes('Control: Watchdog And Frame Clock'))};
        });
        if (info.group) {
            console.log('PARITY TRACE\n' + (await p2.evaluate(() => window.traceLog)).join('\n'));
            console.log('OUT', JSON.stringify((await p2.evaluate(() => ref.list('output') ?? [])).filter(v => String(v).includes('Watchdog') || String(v).includes('watchdog') || String(v).includes('broadcast and wait inside'))));
            break;
        }
    }
    await p2.close();
} finally {
    await browser.close();
    server.close();
}
