import {mkdirSync, writeFileSync} from 'node:fs';
import {ProjectBuilder} from '../../tests/projects/builder.mjs';
import {serve} from '../ref/server.mjs';
import {launch, openProject} from './common.mjs';

const root = new URL('../../corpus/probe/watch_probe/', import.meta.url).pathname;
const num = v => [4, String(v)];
const str = v => [10, String(v)];
const days = b => b.expr('sensing_dayssince2000');
const elapsed = b => b.expr('operator_multiply', {
    NUM1: b.expr('operator_subtract', {NUM1: days(b), NUM2: b.variableExpr('mark')}),
    NUM2: num(86400000)
});
function build() {
    const b = new ProjectBuilder('watch_probe');
    for (const v of ['tick', 'mark', 'done', 'spinwork', 'noop', 'atdone']) b.variable(v, 0);
    const spinWork = b.procedure('spin_work', [], [
        // heavy-ish body without any loop: read days repeatedly? use a bounded warp loop inside? Keep simple
        b.stmt('control_repeat', {
            TIMES: num(2000),
            SUBSTACK: b.chain([b.changeVar('spinwork', num(1))])
        })
    ], {warp: true, x: 40, y: 500});
    const hold = b.procedure('hold', [], [
        b.setVar('mark', days(b)),
        b.stmt('control_repeat_until', {
            CONDITION: b.expr('operator_gt', {OPERAND1: elapsed(b), OPERAND2: num(700)}),
            SUBSTACK: b.chain([b.changeVar('noop', num(1))])
        })
    ], {warp: true, x: 40, y: 350});
    b.flag([
        b.stmt('control_wait', {DURATION: num(0)}),
        b.setVar('tick', num(0)),
        b.stmt('event_broadcast', {BROADCAST_INPUT: b.broadcast('go')}),
        b.setVar('mark', days(b)),
        b.callProc(hold, []),
        b.setVar('atdone', b.variableExpr('tick')),
        b.setVar('done', num(1))
    ], 40, 40);
    const [, bid] = b.broadcast('go');
    const hat = b.block('event_whenbroadcastreceived', {topLevel: true, x: 300, y: 40, fields: {BROADCAST_OPTION: ['go', bid]}});
    const first = b.chain([
        b.stmt('control_forever', {SUBSTACK: b.chain([b.changeVar('tick', num(1))])})
    ]);
    b.blocks[hat].next = first;
    b.blocks[first].parent = hat;
    const project = b.json();
    project.targets[0].variables = project.targets[1].variables;
    project.targets[0].lists = project.targets[1].lists;
    project.targets[1].variables = {};
    project.targets[1].lists = {};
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
        const vars = Object.fromEntries(state.find(t => t.name === 'Stage').vars);
        console.log('frame', i, 'cpu', r.cpu?.[0], 'threads', r.threads, JSON.stringify(vars));
        if (vars.done === 1) break;
        await new Promise(ok => setTimeout(ok, 20));
    }
    console.log('errors', errors);
} finally {
    await browser.close();
    server.close();
}
