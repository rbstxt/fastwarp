// Self-authored scheduler problems, timed in TurboWarp and FastWarp in turns.
// usage: node tools/conform/sched-own.mjs [--reps 3] [--generate]
import {mkdirSync, writeFileSync} from 'node:fs';
import {ProjectBuilder, N, PN, S} from '../../tests/projects/builder.mjs';
import {serve} from '../ref/server.mjs';
import {launch, openProject, parseArgs, median} from './common.mjs';

const {opt} = parseArgs(), reps = +(opt.reps ?? 3);
const root = new URL('../../corpus/sched_own/', import.meta.url).pathname;
const num = v => [4, String(v)];
const str = v => [10, String(v)];
const emit = (b, name) => {
    const project = b.json();
    // Variables on the stage are shared by the original sprite and its clones.
    project.targets[0].variables = project.targets[1].variables;
    project.targets[0].lists = project.targets[1].lists;
    project.targets[1].variables = {};
    project.targets[1].lists = {};
    const dir = root + name;
    b.write(dir);
    writeFileSync(dir + '/project.json', JSON.stringify(project));
};
const receiver = (b, message, statements, x, y) => {
    const [, name, id] = b.broadcast(message);
    const hat = b.block('event_whenbroadcastreceived', {topLevel: true, x, y, fields: {BROADCAST_OPTION: [name, id]}});
    const first = b.chain(statements);
    b.blocks[hat].next = first;
    if (first) b.blocks[first].parent = hat;
};
const days = b => b.expr('sensing_dayssince2000');
const elapsed = b => b.expr('operator_multiply', {
    NUM1: b.expr('operator_subtract', {NUM1: days(b), NUM2: b.variableExpr('mark')}),
    NUM2: num(86400000)
});
const untilElapsed = (b, ms) => b.expr('operator_gt', {OPERAND1: elapsed(b), OPERAND2: num(ms)});

function courierClock() {
    const b = new ProjectBuilder('courier_clock');
    for (const v of ['mark', 'ticks', 'checks', 'span', 'done']) b.variable(v, 0);
    const everyFifth = b.expr('operator_equals', {
        OPERAND1: b.expr('operator_mod', {NUM1: b.variableExpr('ticks'), NUM2: num(5)}),
        OPERAND2: num(0)
    });
    const loop = b.stmt('control_repeat_until', {
        CONDITION: untilElapsed(b, 75),
        SUBSTACK: b.chain([
            b.changeVar('ticks', num(1)),
            b.stmt('control_if', {CONDITION: everyFifth, SUBSTACK: b.chain([b.changeVar('checks', num(1))])})
        ])
    });
    b.flag([
        b.setVar('done', num(0)),
        b.setVar('ticks', num(0)),
        b.setVar('checks', num(0)),
        b.setVar('mark', days(b)),
        loop,
        b.setVar('span', elapsed(b)),
        b.setVar('done', num(1))
    ]);
    emit(b, 'courier_clock');
}

function duetRelay() {
    const b = new ProjectBuilder('duet_relay');
    for (const v of ['mark', 'pulses', 'hitsA', 'hitsB', 'span', 'done', 'check']) b.variable(v, 0);
    b.flag([
        b.setVar('done', num(0)),
        b.setVar('pulses', num(0)),
        b.setVar('hitsA', num(0)),
        b.setVar('hitsB', num(0)),
        b.setVar('mark', days(b)),
        b.stmt('control_repeat_until', {
            CONDITION: untilElapsed(b, 80),
            SUBSTACK: b.chain([
                b.stmt('event_broadcastandwait', {BROADCAST_INPUT: b.broadcast('duo')}),
                b.changeVar('pulses', num(1))
            ])
        }),
        b.setVar('span', elapsed(b)),
        b.setVar('check', b.expr('operator_subtract', {
            NUM1: b.variableExpr('hitsA'),
            NUM2: b.expr('operator_multiply', {NUM1: b.variableExpr('hitsB'), NUM2: num(2)})
        })),
        b.setVar('done', num(1))
    ], 40, 40);
    receiver(b, 'duo', [b.changeVar('hitsA', num(1))], 40, 300);
    receiver(b, 'duo', [b.changeVar('hitsB', num(1)), b.changeVar('hitsA', num(1))], 40, 420);
    emit(b, 'duet_relay');
}

function watcherGate() {
    const b = new ProjectBuilder('watcher_gate');
    for (const v of ['gate', 'seen', 'work', 'mark', 'span', 'done', 'check']) b.variable(v, 0);
    const menu = b.block('control_create_clone_of_menu', {fields: {CLONE_OPTION: ['_myself_', null]}, shadow: true});
    const spawn = b.procedure('spawn_watchers', [], [
        b.stmt('control_repeat', {
            TIMES: num(69),
            SUBSTACK: b.chain([b.stmt('control_create_clone_of', {CLONE_OPTION: menu})])
        })
    ], {warp: true, x: 40, y: 500});
    b.flag([
        b.setVar('done', num(0)),
        b.setVar('gate', num(0)),
        b.setVar('seen', num(0)),
        b.setVar('work', num(0)),
        b.callProc(spawn, []),
        b.stmt('event_broadcast', {BROADCAST_INPUT: b.broadcast('watch')}),
        b.setVar('mark', days(b)),
        b.stmt('control_repeat_until', {
            CONDITION: untilElapsed(b, 80),
            SUBSTACK: b.chain([b.changeVar('work', num(1))])
        }),
        b.setVar('span', elapsed(b)),
        b.setVar('gate', num(1)),
        b.stmt('control_wait_until', {
            CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('seen'), OPERAND2: num(70)})
        }),
        b.setVar('check', b.variableExpr('seen')),
        b.setVar('done', num(1))
    ], 40, 40);
    receiver(b, 'watch', [
        b.stmt('control_wait_until', {
            CONDITION: b.expr('operator_equals', {OPERAND1: b.variableExpr('gate'), OPERAND2: num(1)})
        }),
        b.changeVar('seen', num(1))
    ], 40, 300);
    emit(b, 'watcher_gate');
}

function beaconRestart() {
    const b = new ProjectBuilder('beacon_restart');
    for (const v of ['mark', 'sends', 'spark', 'span', 'done', 'check']) b.variable(v, 0);
    b.flag([
        b.setVar('done', num(0)),
        b.setVar('sends', num(0)),
        b.setVar('spark', num(0)),
        b.setVar('mark', days(b)),
        b.stmt('control_repeat_until', {
            CONDITION: untilElapsed(b, 80),
            SUBSTACK: b.chain([
                b.stmt('event_broadcast', {BROADCAST_INPUT: b.broadcast('beacon')}),
                b.changeVar('sends', num(1))
            ])
        }),
        b.setVar('span', elapsed(b)),
        b.setVar('check', num(1)),
        b.setVar('done', num(1))
    ], 40, 40);
    receiver(b, 'beacon', [
        b.stmt('control_repeat', {
            TIMES: num(8),
            SUBSTACK: b.chain([b.changeVar('spark', num(1))])
        })
    ], 40, 300);
    emit(b, 'beacon_restart');
}

const problems = [
    {name: 'courier_clock', ops: 'ticks', check: null, what: 'single thread, clocked loop'},
    {name: 'duet_relay', ops: 'pulses', check: 'check', what: 'broadcast and wait, two receivers'},
    {name: 'watcher_gate', ops: 'work', check: 'check', what: '70 idle wait-until clones'},
    {name: 'beacon_restart', ops: 'sends', check: 'check', what: 'broadcast restarting a receiver'}
];

if (opt.generate) {
    mkdirSync(root, {recursive: true});
    courierClock(); duetRelay(); watcherGate(); beaconRestart();
    console.log('generated');
    process.exit(0);
}

async function measure(server, browser, engine, problem) {
    const {page, errors} = await openProject(browser, server, engine, 'sched_own/' + problem.name, {virtual: false, seed: 1});
    try {
        await page.evaluate(() => ref.flag());
        const start = Date.now();
        let vars = null;
        while (Date.now() - start < 5000) {
            const r = await page.evaluate(() => ref.step(1, {gpu: false, budget: 20000}));
            if (!r.cpu.length) break;
            const state = await page.evaluate(() => ref.state(false));
            const stage = state.find(t => t.name === 'Stage');
            vars = Object.fromEntries(stage.vars);
            if (vars.done === 1) break;
        }
        const pageErrors = [...errors, ...(await page.evaluate(() => ref.errors ?? []))];
        return {vars, errors: pageErrors};
    } finally {
        await page.close().catch(() => {});
    }
}

for (const name of ['courier_clock', 'duet_relay', 'watcher_gate', 'beacon_restart']) {
    if (name === 'courier_clock') { mkdirSync(root, {recursive: true}); courierClock(); }
    if (name === 'duet_relay') duetRelay();
    if (name === 'watcher_gate') watcherGate();
    if (name === 'beacon_restart') beaconRestart();
}
const server = await serve(), browser = await launch();
const results = {tw: {}, bw: {}};
try {
    for (const problem of problems) {
        const values = {tw: [], bw: []}, checks = {tw: [], bw: []};
        for (let rep = 0; rep < reps; rep++) {
            for (const engine of rep % 2 ? ['bw', 'tw'] : ['tw', 'bw']) {
                const {vars, errors} = await measure(server, browser, engine, problem);
                if (!vars || vars.done !== 1 || errors.length) {
                    console.error(engine, problem.name, 'FAILED', JSON.stringify(vars), errors.slice(0, 2).join(' ; '));
                    process.exitCode = 1;
                    continue;
                }
                const rate = vars[problem.ops] / vars.span;
                values[engine].push(rate);
                checks[engine].push(problem.check ? vars[problem.check] : '-');
                console.error(`${problem.name} ${engine} rep${rep + 1}: ${problem.ops}=${vars[problem.ops]} span=${vars.span.toFixed(2)}ms rate=${rate.toFixed(2)}/ms check=${problem.check ? vars[problem.check] : '-'}`);
            }
        }
        results.tw[problem.name] = {rate: median(values.tw), checks: checks.tw};
        results.bw[problem.name] = {rate: median(values.bw), checks: checks.bw};
    }
} finally {
    await browser.close();
    server.close();
}
console.log('| problem | what | TurboWarp ops/ms | FastWarp ops/ms | FastWarp / TurboWarp | check TW / BW |');
console.log('| --- | --- | ---: | ---: | ---: | --- |');
for (const p of problems) {
    const a = results.tw[p.name].rate, b = results.bw[p.name].rate;
    console.log(`| ${p.name} | ${p.what} | ${a?.toFixed(2)} | ${b?.toFixed(2)} | ${a && b ? (b / a).toFixed(2) : '-'} | ${results.tw[p.name].checks[0]} / ${results.bw[p.name].checks[0]} |`);
}
