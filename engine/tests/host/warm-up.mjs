// The sample that warms the compiler up must be a project that it can compile, or the warming does nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {features} from '../../web/host/loader.js';
import {source, warmUp} from '../../web/host/warm-up.js';

const compiler = new WebAssembly.Module(fs.readFileSync(new URL('../../dist/bwc.wasm', import.meta.url)));
const emitted = [];
const watched = {
    ...WebAssembly,
    instantiate: async (...args) => {
        const {exports} = await WebAssembly.instantiate(...args);
        return {exports: {...exports, bwc_emit: (...all) => {
            const at = exports.bwc_emit(...all) >>> 0, words = new Uint32Array(exports.memory.buffer, at, 8);
            emitted.push({wasm: new Uint8Array(exports.memory.buffer).slice(words[0], words[0] + words[1]), error: words[7]});
            return at;
        }}};
    }
};
// Nothing of the page or of the module may be needed: this is all that a worker has.
const run = async (module, time) => {
    let answer;
    const self = {postMessage: turns => { answer = turns; }};
    vm.runInNewContext(source, {self, WebAssembly: watched, TextEncoder, Uint8Array, performance});
    await self.onmessage({data: {compiler: module, features: features(), time}});
    return answer;
};
assert.ok(await run(compiler, 1) >= 1, 'compiled at least once');
assert.equal(emitted[0].error, 0, 'without an error');
assert.ok(emitted[0].wasm.length > 20000, `a project of some size: ${emitted[0].wasm.length} bytes`);
assert.ok(WebAssembly.validate(emitted[0].wasm), 'into a valid module');
assert.equal(await run(null, 1), 0, 'something that is not a compiler ends quietly');

// In the page: no worker, or too few processors, and it does nothing; a worker that fails does not hang.
const page = (Worker, hardwareConcurrency) => {
    globalThis.Worker = Worker;
    Object.defineProperty(globalThis, 'navigator', {value: {hardwareConcurrency}, configurable: true});
};
let ended = 0;
class Fake {
    constructor () { this.kind = Fake.kind; if (this.kind === 'refused') throw new Error('refused'); }
    postMessage () { setTimeout(() => (this.kind === 'good' ? this.onmessage({data: 7}) : this.onerror({}))); }
    terminate () { ended++; }
}
page(undefined, 8);
assert.equal(await warmUp(compiler, 0), 0);
page(Fake, 2);
assert.equal(await warmUp(compiler, 0), 0);
page(Fake, 8);
for (const [kind, turns] of [['good', 7], ['broken', 0], ['refused', 0]]) {
    Fake.kind = kind;
    assert.equal(await warmUp(compiler, 0), turns, kind);
}
assert.equal(ended, 2, 'the workers are gone');
console.log('ok - the compiler warms up');
