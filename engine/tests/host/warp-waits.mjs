// Waits inside a block without screen refresh. What they wait for cannot come in the same step, so Scratch turns in circles
// for half a second and then ends the step. Here the step ends at once, and the scripts go on in the same order.
import assert from 'node:assert/strict';
import {run, get, set} from './project.mjs';

const out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}], equals = (a, b) => ['operator_equals', {OPERAND1: a, OPERAND2: b}];
const send = ['event_broadcastandwait', {BROADCAST_INPUT: 'go'}], receiver = [['event_whenbroadcastreceived', {BROADCAST_OPTION: 'go'}], out('b1'), ['control_wait', {DURATION: 0}], out('b2')];
const timed = async (...project) => { const t = performance.now(), list = await run(...project); return [list.join(' '), performance.now() - t]; };
const cases = {
    'broadcast and wait': [[out('a1'), send, out('a2')], [receiver], 'a1 b1 b2 a2', 0],
    'wait seconds': [[out('a1'), ['control_wait', {DURATION: 0.1}], out('a2')], [[['event_whenflagclicked', {}], out('c1')]], 'a1 c1 a2', 100],
    'wait until': [[out('a1'), ['control_wait_until', {CONDITION: equals(get('v'), 1)}], out('a2')], [[['event_whenflagclicked', {}], out('c1'), ['control_wait', {DURATION: 0}], out('c2'), set('v', 1)]], 'a1 c1 c2 a2', 0]
};
await run(['v'], {out: []}, [out('warm')], {warp: true});
for (const [name, [script, more, want, least]] of Object.entries(cases)) {
    const [list, ms] = await timed(['v'], {out: []}, script, {warp: true, more});
    assert.equal(list, want, name);
    console.log(`${name}: ${ms.toFixed(0)} ms`);
    if (!process.env.OLD) assert.ok(ms >= least && ms < least + 400, `${name}: ${ms} ms`);
}
console.log('waits in warp PASS');
process.exit(0);
