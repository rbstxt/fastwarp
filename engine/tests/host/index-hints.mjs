import assert from 'node:assert/strict';
import {run, set, item, add, repeat} from './project.mjs';

const read = ['data_addtolist', {ITEM: item('i')}, {LIST: 'out'}];
for (const warp of [false, true]) {
    const out = await run(['i'], {in: [7, 'abc', 2], out: []}, [
        set('i', -1), repeat(6, [read, add('i')]), set('i', 'last'), read,
        set('i', 1.9), read, set('i', 4294967297), read
    ], {warp});
    assert.deepEqual(out.map(String), ['', '', '7', 'abc', '2', '', '2', '7', '']);
}
