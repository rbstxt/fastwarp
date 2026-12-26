// Waits inside a block without screen refresh. What they wait for cannot come in the same step, so Scratch turns in circles
// for half a second and then ends the step. With quickWaits the step ends at once, and the scripts go on in the same order.
import assert from 'node:assert/strict';
import {run, get, set} from './project.mjs';

const out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}], equals = (a, b) => ['operator_equals', {OPERAND1: a, OPERAND2: b}];
const send = ['event_broadcastandwait', {BROADCAST_INPUT: 'go'}], receiver = [['event_whenbroadcastreceived', {BROADCAST_OPTION: 'go'}], out('b1'), ['control_wait', {DURATION: 0}], out('b2')];
const timed = async (...project) => { const t = performance.now(), list = await run(...project); return [list.join(' '), performance.now() - t]; };
const cases = {
    'broadcast and wait': [[out('a1'), send, out('a2')], [receiver], 'a1 b1 b2 a2'],
    'wait until': [[out('a1'), ['control_wait_until', {CONDITION: equals(get('v'), 1)}], out('a2')], [[['event_whenflagclicked', {}], out('c1'), ['control_wait', {DURATION: 0}], out('c2'), set('v', 1)]], 'a1 c1 c2 a2']
};
await run(['v'], {out: []}, [out('warm')], {warp: true});
for (const [name, [script, more, want]] of Object.entries(cases)) for (const quickWaits of [false, true]) {
    const [list, ms] = await timed(['v'], {out: []}, script, {warp: true, more, config: {quickWaits}});
    assert.equal(list, want, name);
    console.log(`${name}${quickWaits ? ', quickWaits' : ''}: ${ms.toFixed(0)} ms`);
    assert.ok(quickWaits ? ms < 400 : ms >= 499, `${name}: ${ms} ms`);
}
console.log('waits in warp PASS');
process.exit(0);
