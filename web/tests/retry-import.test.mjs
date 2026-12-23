import assert from 'node:assert/strict';
import test from 'node:test';
import {retryImport} from '../retry-import.js';

const missing = () => Object.assign(new Error('Loading chunk 37 failed.'), {name: 'ChunkLoadError'});

test('a bundle that arrives late is loaded', async () => {
    let calls = 0;
    const load = async () => { if (++calls < 3) throw missing(); return 'module'; };
    assert.equal(await retryImport(load, [0, 0, 0]), 'module');
    assert.equal(calls, 3);
});

test('a bundle that never arrives fails with its own error', async () => {
    let calls = 0;
    await assert.rejects(retryImport(async () => { calls++; throw missing(); }, [0, 0]), {name: 'ChunkLoadError'});
    assert.equal(calls, 3);
});

test('an error inside the bundle is not retried', async () => {
    let calls = 0;
    await assert.rejects(retryImport(async () => { calls++; throw new TypeError('bug'); }, [0, 0]), TypeError);
    assert.equal(calls, 1);
});
