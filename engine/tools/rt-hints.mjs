// Adds WebAssembly branch hints to dist/rt.wasm. A branch is marked when exactly one side
// can only reach a trap: LLVM leaves the rare overflow and bounds checks in plain blocks, and
// without the hint it allocates the hot side as if the trap were just as likely.
// usage: node tools/rt-hints.mjs rt.wasm [out.wasm]
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const NAME = 'metadata.code.branch_hint';

function leb (u, at) {
    let v = 0, s = 0, p = at;
    for (;;) {
        if (p >= u.length) throw new Error('truncated LEB');
        const b = u[p++];
        v += (b & 127) * 2 ** s;
        if (!(b & 128)) return [v, p];
        s += 7;
        if (s > 63) throw new Error('LEB is too long');
    }
}
function putLeb (out, v) {
    do {
        let b = v % 128;
        v = Math.floor(v / 128);
        if (v) b |= 128;
        out.push(b);
    } while (v);
}
function concat (parts) {
    const n = parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(n);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}
function ascii (s) {
    return Array.from(s, c => c.charCodeAt(0));
}

function parseModule (u) {
    if (u.length < 8 || u[0] !== 0 || u[1] !== 0x61 || u[2] !== 0x73 || u[3] !== 0x6d || u[4] !== 1) throw new Error('not a wasm module');
    const sections = [];
    let p = 8, imports = 0, code = null;
    const name = at => {
        const [n, q] = leb(u, at);
        return [new TextDecoder().decode(u.subarray(q, q + n)), q + n];
    };
    const limits = at => {
        const [flags, q] = leb(u, at);
        const [, r] = leb(u, q);
        return flags & 1 ? leb(u, r)[1] : r;
    };
    while (p < u.length) {
        const start = p, id = u[p++];
        const [size, body] = leb(u, p), end = body + size;
        if (end > u.length) throw new Error('truncated section');
        p = body;
        let customName = '';
        if (id === 0) [customName, p] = name(p);
        if (id === 2) {
            const [count, q] = leb(u, p);
            p = q;
            for (let i = 0; i < count; i++) {
                [, p] = name(p);
                [, p] = name(p);
                const kind = u[p++];
                if (kind === 0) {
                    [, p] = leb(u, p);
                    imports++;
                } else if (kind === 1) {
                    [, p] = leb(u, p);
                    p = limits(p);
                } else if (kind === 2) {
                    p = limits(p);
                } else if (kind === 3) {
                    [, p] = leb(u, p);
                    p++;
                } else if (kind === 4) {
                    p++;
                    [, p] = leb(u, p);
                } else throw new Error(`unknown import kind ${kind}`);
            }
        }
        if (id === 10) {
            if (code) throw new Error('two code sections');
            code = {at: body, end};
        }
        sections.push({id, customName, start, end, raw: u.subarray(start, end)});
        p = end;
    }
    if (!code) throw new Error('no code section');
    return {sections, imports, code};
}

function parseFunction (u, start, end, index) {
    let p = start;
    const instrs = [], func = {kind: 'func', start: 0, elseAt: -1, end: -1}, stack = [func];
    const target = depth => {
        if (depth >= stack.length) throw new Error(`function ${index}: bad branch depth ${depth}`);
        return stack[stack.length - 1 - depth];
    };
    const read = () => {
        const r = leb(u, p);
        p = r[1];
        return r[0];
    };
    const skipLeb = () => { p = leb(u, p)[1]; };
    const memarg = () => { read(); read(); };
    const [groups, q] = leb(u, p);
    p = q;
    for (let i = 0; i < groups; i++) {
        read();
        skipLeb();
    }
    let finalEnd = -1;
    while (p < end) {
        const at = p - start, op = u[p++], ins = {op, at};
        const i = instrs.length;
        instrs.push(ins);
        if (op === 0x02 || op === 0x03 || op === 0x04) {
            skipLeb();
            const frame = {kind: op === 0x02 ? 'block' : op === 0x03 ? 'loop' : 'if', start: i, elseAt: -1, end: -1};
            ins.frame = frame;
            stack.push(frame);
        } else if (op === 0x05) {
            const frame = stack.at(-1);
            if (!frame || frame.kind !== 'if' || frame.elseAt !== -1) throw new Error(`function ${index}: misplaced else`);
            frame.elseAt = i;
            ins.frame = frame;
        } else if (op === 0x0b) {
            const frame = stack.pop();
            if (!frame) throw new Error(`function ${index}: misplaced end`);
            frame.end = i;
            ins.frame = frame;
            if (frame.kind === 'func') {
                finalEnd = i;
                if (p !== end) throw new Error(`function ${index}: bytes after the end`);
            }
        } else if (op === 0x0c || op === 0x0d) {
            ins.depth = read();
            ins.target = target(ins.depth);
        } else if (op === 0x0e) {
            const n = read();
            ins.targets = [];
            for (let k = 0; k < n; k++) ins.targets.push(target(read()));
            ins.targets.push(target(read()));
        } else if (op === 0x10 || op === 0x12) {
            ins.func = read();
        } else if (op === 0x11 || op === 0x13) {
            read();
            read();
        } else if (op === 0x1c) {
            const n = read();
            for (let k = 0; k < n; k++) skipLeb();
        } else if (op >= 0x20 && op <= 0x26) {
            read();
        } else if (op >= 0x28 && op <= 0x3e) {
            memarg();
        } else if (op === 0x3f || op === 0x40) {
            read();
        } else if (op === 0x41 || op === 0x42 || op === 0xd0) {
            skipLeb();
        } else if (op === 0x43) {
            p += 4;
        } else if (op === 0x44) {
            p += 8;
        } else if (op === 0xd2) {
            read();
        } else if (op === 0xfc) {
            const kind = read();
            if (kind <= 7) {
            } else if (kind === 8 || kind === 10 || kind === 12 || kind === 14) {
                read();
                read();
            } else if (kind === 9 || kind === 11 || kind === 13 || (kind >= 15 && kind <= 17)) {
                read();
            } else throw new Error(`function ${index}: unknown misc opcode ${kind}`);
        } else if (op === 0xfd) {
            const kind = read();
            if (kind <= 11) {
                memarg();
            } else if (kind === 12 || kind === 13) {
                p += 16;
            } else if (kind >= 21 && kind <= 34) {
                p++;
            } else if (kind >= 84 && kind <= 91) {
                memarg();
                p++;
            } else if (kind === 92 || kind === 93) {
                memarg();
            }
        } else if (!(op < 2 || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1)) {
            throw new Error(`function ${index}: unknown opcode ${op.toString(16)}`);
        }
        ins.len = p - start - at;
    }
    if (finalEnd < 0 || p !== end) throw new Error(`function ${index}: bad end`);
    return {instrs, finalEnd, start, end};
}

function parseCode (u, code) {
    let p = code.at;
    const [count, q] = leb(u, p);
    p = q;
    const functions = [];
    for (let i = 0; i < count; i++) {
        const [size, body] = leb(u, p), end = body + size;
        if (end > code.end) throw new Error(`function ${i}: truncated body`);
        functions.push(parseFunction(u, body, end, i));
        p = end;
    }
    if (p !== code.end) throw new Error('bytes after the last function');
    return functions;
}

function graph (f, coldFunctions) {
    const n = f.instrs.length, succ = Array.from({length: n}, () => []), labels = new Array(n);
    const after = i => i + 1;
    const label = frame => frame.kind === 'loop' ? frame.start : frame.end;
    for (let i = 0; i < n; i++) {
        const ins = f.instrs[i];
        if (ins.op === 0x00 || ins.op === 0x0f) continue;
        if (ins.op === 0x02 || ins.op === 0x03) {
            succ[i].push(i + 1);
        } else if (ins.op === 0x04) {
            const other = ins.frame.elseAt === -1 ? ins.frame.end : ins.frame.elseAt + 1;
            succ[i].push(i + 1, other);
            labels[i] = [i + 1, other];
        } else if (ins.op === 0x05) {
            succ[i].push(ins.frame.end);
        } else if (ins.op === 0x0b) {
            if (ins.frame.kind !== 'func') succ[i].push(after(i));
        } else if (ins.op === 0x0c) {
            succ[i].push(label(ins.target));
        } else if (ins.op === 0x0d) {
            succ[i].push(label(ins.target), after(i));
            labels[i] = [label(ins.target), after(i)];
        } else if (ins.op === 0x0e) {
            for (const frame of ins.targets) succ[i].push(label(frame));
        } else if (ins.op === 0x10 && coldFunctions[ins.func]) {
            // A cold function never comes back.
        } else if (ins.op === 0x12) {
            // A tail call leaves this function either way, so it is a normal end for the caller.
        } else if (i + 1 < n) {
            succ[i].push(after(i));
        }
    }
    return {succ, labels};
}

function coldIn (f, coldFunctions) {
    const {succ, labels} = graph(f, coldFunctions), n = f.instrs.length, cold = new Uint8Array(n), normal = new Uint8Array(n);
    const pred = Array.from({length: n}, () => []), left = new Uint32Array(n), queue = [], ordinary = [];
    for (let i = 0; i < n; i++) {
        left[i] = succ[i].length;
        for (const to of succ[i]) pred[to].push(i);
    }
    for (let i = 0; i < n; i++) {
        const ins = f.instrs[i];
        if (ins.op === 0x00 || ((ins.op === 0x10 || ins.op === 0x12) && coldFunctions[ins.func])) {
            cold[i] = 1;
            queue.push(i);
        }
        if (ins.op === 0x0f || (ins.op === 0x12 && !coldFunctions[ins.func]) || (ins.op === 0x0b && ins.frame.kind === 'func')) {
            normal[i] = 1;
            ordinary.push(i);
        }
    }
    for (let at = 0; at < queue.length; at++) {
        for (const from of pred[queue[at]]) {
            if (!cold[from] && --left[from] === 0) {
                cold[from] = 1;
                queue.push(from);
            }
        }
    }
    for (let at = 0; at < ordinary.length; at++) {
        for (const from of pred[ordinary[at]]) {
            if (!normal[from]) {
                normal[from] = 1;
                ordinary.push(from);
            }
        }
    }
    return {cold, normal, labels};
}

function analyse (u) {
    const m = parseModule(u), functions = parseCode(u, m.code), coldFunctions = new Uint8Array(m.imports + functions.length), details = [];
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < functions.length; i++) {
            const detail = coldIn(functions[i], coldFunctions);
            details[i] = detail;
            const index = m.imports + i;
            if (detail.cold[0] && !coldFunctions[index]) {
                coldFunctions[index] = 1;
                changed = true;
            }
        }
    }
    return {m, functions, coldFunctions, details};
}

function hintBytes (u) {
    const a = analyse(u), payload = [];
    putLeb(payload, NAME.length);
    payload.push(...ascii(NAME));
    const funcs = [];
    for (let i = 0; i < a.functions.length; i++) {
        const f = a.functions[i], detail = a.details[i], hints = [];
        for (let k = 0; k < f.instrs.length; k++) {
            const ins = f.instrs[k], sides = detail.labels[k];
            if (!sides || (ins.op !== 0x04 && ins.op !== 0x0d)) continue;
            const yesCold = detail.cold[sides[0]], noCold = detail.cold[sides[1]];
            const yesNormal = detail.normal[sides[0]], noNormal = detail.normal[sides[1]];
            // The value is the truth of the condition: the then side of if, the taken side of br_if.
            if (yesCold && !noCold && noNormal) hints.push([ins.at, 0]);
            else if (noCold && !yesCold && yesNormal) hints.push([ins.at, 1]);
        }
        if (hints.length) funcs.push([a.m.imports + i, hints]);
    }
    putLeb(payload, funcs.length);
    let count = 0;
    for (const [index, hints] of funcs) {
        putLeb(payload, index);
        putLeb(payload, hints.length);
        for (const [at, value] of hints) {
            putLeb(payload, at);
            putLeb(payload, 1);
            putLeb(payload, value);
            count++;
        }
    }
    if (!count) return {bytes: u, hints: 0, functions: 0, coldFunctions: 0, changed: false};
    const custom = [0];
    putLeb(custom, payload.length);
    custom.push(...payload);
    const parts = [u.subarray(0, 8)];
    let inserted = false;
    for (const section of a.m.sections) {
        if (section.customName === NAME) continue;
        if (section.id === 10 && !inserted) {
            parts.push(Uint8Array.from(custom));
            inserted = true;
        }
        parts.push(section.raw);
    }
    return {
        bytes: concat(parts), hints: count, functions: funcs.length,
        coldFunctions: a.coldFunctions.reduce((n, x) => n + x, 0), changed: true
    };
}

export {hintBytes, analyse};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const file = process.argv[2];
    if (!file) throw new Error('usage: node tools/rt-hints.mjs rt.wasm [out.wasm]');
    const before = new Uint8Array(readFileSync(file)), result = hintBytes(before);
    if (result.changed) writeFileSync(process.argv[3] ?? file, Buffer.from(result.bytes));
    console.log(`rt-hints: ${result.hints} hints in ${result.functions} functions (${result.coldFunctions} cold functions)`);
}
