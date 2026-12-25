// The branch-hint custom section in dist/rt.wasm: shape, order, position, and instruction offsets.
// The runtime itself is checked by the other tests here; unknown custom sections do not change it.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {hintBytes} from '../../tools/rt-hints.mjs';

const NAME = 'metadata.code.branch_hint';
const bytes = new Uint8Array(fs.readFileSync(new URL('../../dist/rt.wasm', import.meta.url)));
const leb = (u, at) => {
    let v = 0, s = 0;
    for (;;) {
        const b = u[at++];
        v += (b & 127) * 2 ** s;
        if (!(b & 128)) return [v, at];
        s += 7;
    }
};
const text = (u, at) => {
    const [n, p] = leb(u, at);
    return [new TextDecoder().decode(u.subarray(p, p + n)), p + n];
};
const skipType = (u, p) => leb(u, p)[1];
const skipMemarg = (u, p) => leb(u, leb(u, p)[1])[1];
const skipLimits = (u, p) => {
    const [flags, q] = leb(u, p);
    const [, r] = leb(u, q);
    return flags & 1 ? leb(u, r)[1] : r;
};

const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};
const byte = (...values) => new Uint8Array(values);
const custom = (name, payload) => concat(byte(0, name.length + payload.length + 1, name.length), new TextEncoder().encode(name), payload);

// A direction test on a small valid module. In function 1, br_if 0 takes the path that calls cold function 0
// and traps; the fallthrough returns normally. Its hint must be 0 at the br_if opcode, function-body offset 5.
function synthetic () {
    const type = byte(1, 4, 1, 0x60, 0, 0);
    const funcs = byte(3, 3, 2, 0, 0);
    const f0 = byte(0, 0x00, 0x0b);
    const f1 = byte(
        0,
        0x02, 0x40,
        0x41, 0x00,
        0x0d, 0x00,
        0x0f,
        0x0b,
        0x10, 0x00,
        0x00,
        0x0b,
    );
    assert.equal(f0.length, 3);
    assert.equal(f1.length, 13);
    const code = byte(10, 1 + 1 + f0.length + 1 + f1.length, 2, f0.length, ...f0, f1.length, ...f1);
    return concat(byte(0, 97, 115, 109, 1, 0, 0, 0), type, funcs, code);
}
const input = synthetic();
assert.equal(WebAssembly.validate(input), true, 'the synthetic direction module validates');
const output = hintBytes(input);
const expected = concat(
    input.subarray(0, input.length - 21),
    custom(NAME, byte(1, 1, 1, 5, 1, 0)),
    input.subarray(input.length - 21),
);
assert.equal(Buffer.from(output.bytes).equals(Buffer.from(expected)), true, 'a cold br_if target gets hint 0 at its own offset');
assert.equal(output.hints, 1);

// Instruction boundaries, independently from the writer. Only the immediate lengths matter here.
function boundaries (u, start, end) {
    let p = start;
    const [groups, q] = leb(u, p);
    p = q;
    for (let i = 0; i < groups; i++) {
        p = leb(u, p)[1];
        p = skipType(u, p);
    }
    const ops = new Map();
    while (p < end) {
        const at = p - start, op = u[p++];
        ops.set(at, op);
        if (op === 2 || op === 3 || op === 4) p = skipType(u, p);
        else if (op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12 || op === 0xd2 || (op >= 0x20 && op <= 0x26) || op === 0x3f || op === 0x40) p = leb(u, p)[1];
        else if (op === 0x11 || op === 0x13) p = leb(u, leb(u, p)[1])[1];
        else if (op === 0x0e) {
            const [n, r] = leb(u, p);
            p = r;
            for (let k = 0; k <= n; k++) p = leb(u, p)[1];
        } else if (op === 0x1c) {
            const [n, r] = leb(u, p);
            p = r;
            for (let k = 0; k < n; k++) p = skipType(u, p);
        } else if (op >= 0x28 && op <= 0x3e) p = skipMemarg(u, p);
        else if (op === 0x41 || op === 0x42 || op === 0xd0) p = leb(u, p)[1];
        else if (op === 0x43) p += 4;
        else if (op === 0x44) p += 8;
        else if (op === 0xfc) {
            const [kind, r] = leb(u, p);
            p = r;
            if (kind <= 7) {
            } else if (kind === 8 || kind === 10 || kind === 12 || kind === 14) p = leb(u, leb(u, p)[1])[1];
            else if (kind === 9 || kind === 11 || kind === 13 || (kind >= 15 && kind <= 17)) p = leb(u, p)[1];
            else throw new Error(`misc opcode ${kind}`);
        } else if (op === 0xfd) {
            const [kind, r] = leb(u, p);
            p = r;
            if (kind <= 11) p = skipMemarg(u, p);
            else if (kind === 12 || kind === 13) p += 16;
            else if (kind >= 21 && kind <= 34) p++;
            else if (kind >= 84 && kind <= 91) {
                p = skipMemarg(u, p);
                p++;
            } else if (kind === 92 || kind === 93) p = skipMemarg(u, p);
        } else if (!(op < 2 || op === 5 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1)) throw new Error(`opcode ${op.toString(16)}`);
    }
    assert.equal(p, end);
    return ops;
}

assert.equal(WebAssembly.validate(bytes), true, 'rt.wasm validates');
let p = 8, hintsAt = -1, hintPayload = null, codeAt = -1, codePayload = -1, codeEnd = -1, order = 0, imports = 0;
while (p < bytes.length) {
    const id = bytes[p++];
    const [size, at] = leb(bytes, p), end = at + size;
    if (id === 0) {
        const [name, payload] = text(bytes, at);
        if (name === NAME) {
            assert.equal(hintsAt, -1, 'one branch-hint section');
            hintsAt = order;
            hintPayload = [payload, end];
        }
    } else if (id === 2) {
        let q = at;
        const [count, r] = leb(bytes, q);
        q = r;
        for (let i = 0; i < count; i++) {
            [, q] = text(bytes, q);
            [, q] = text(bytes, q);
            const kind = bytes[q++];
            if (kind === 0) {
                q = leb(bytes, q)[1];
                imports++;
            } else if (kind === 1) {
                q = skipType(bytes, q);
                q = skipLimits(bytes, q);
            } else if (kind === 2) q = skipLimits(bytes, q);
            else if (kind === 3) {
                q = skipType(bytes, q);
                q++;
            } else if (kind === 4) {
                q++;
                q = leb(bytes, q)[1];
            } else throw new Error(`import kind ${kind}`);
        }
        assert.equal(q, end, 'import section ends exactly');
    } else if (id === 10) {
        codeAt = order;
        codePayload = at;
        codeEnd = end;
    }
    order++;
    p = end;
}
assert.notEqual(hintsAt, -1, 'branch-hint section exists');
assert.notEqual(codeAt, -1, 'code section exists');
assert(hintsAt < codeAt, 'branch hints stand before the code section');

const bodies = [];
const [count, first] = leb(bytes, codePayload);
p = first;
for (let i = 0; i < count; i++) {
    const [size, start] = leb(bytes, p), end = start + size;
    bodies.push([start, end]);
    p = end;
}
assert.equal(p, codeEnd);

p = hintPayload[0];
const [fnCount, fnStart] = leb(bytes, p);
p = fnStart;
let lastFn = -1, total = 0;
for (let n = 0; n < fnCount; n++) {
    const [fn, q] = leb(bytes, p);
    assert(fn > lastFn, 'functions in order');
    assert(fn >= imports && fn - imports < count, 'function index exists');
    lastFn = fn;
    p = q;
    const [hintCount, hintStart] = leb(bytes, p);
    p = hintStart;
    const ops = boundaries(bytes, ...bodies[fn - imports]);
    let lastAt = -1;
    for (let k = 0; k < hintCount; k++) {
        const [at, q] = leb(bytes, p);
        assert(at > lastAt, 'hints in order');
        lastAt = at;
        p = q;
        const [size, r] = leb(bytes, p);
        assert.equal(size, 1, 'branch-hint payload size');
        const [value, s] = leb(bytes, r);
        assert(value === 0 || value === 1, 'branch-hint value');
        assert(ops.get(at) === 4 || ops.get(at) === 0x0d, `hint at ${at} in function ${fn} is on if or br_if`);
        p = s;
        total++;
    }
}
assert.equal(p, hintPayload[1], 'branch-hint section ends exactly');
assert(total > 0, 'the runtime has hints');

const again = hintBytes(bytes);
assert.equal(again.hints, total, 'reading the hints back is stable');
assert.equal(Buffer.from(again.bytes).equals(Buffer.from(bytes)), true, 'adding the hints again is byte-identical');
console.log(`rt hints: ${total} hints in ${fnCount} functions`);
