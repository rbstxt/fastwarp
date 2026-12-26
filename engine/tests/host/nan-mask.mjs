import assert from 'node:assert/strict';
import {run, get, set} from './project.mjs';

const div = (a, b) => ['operator_divide', {NUM1: a, NUM2: b}];
const out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}];
const script = [];
for (const v of [div(0, 0), div(1, 0), div(-1, 0), div(0, -1), div(9, 2)]) {
    script.push(set('x', v), out(['operator_multiply', {NUM1: get('x'), NUM2: 2}]));
}
for (const warp of [false, true]) {
    assert.deepEqual(await run(['x'], {out: []}, script, {warp}), [0, Infinity, -Infinity, -0, 9]);
}
