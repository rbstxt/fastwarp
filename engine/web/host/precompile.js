// Makes V8 compile the runtime's exported wasm functions while a project is still loading.
// V8 compiles wasm functions lazily, on their first call, so the first frame of a project pays for
// every runtime function it reaches. Calling each export once on a throwaway instance of the same
// module leaves the machine code in V8's shared NativeModule without touching the running one.

const TYPES = {0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64'};

function leb (b, i) {
    let r = 0, s = 0;
    for (;;) {
        const x = b[i++];
        r |= (x & 127) << s;
        s += 7;
        if (!(x & 128)) return [r, i];
    }
}

/** The function exports of a wasm module and their parameter types, read from its bytes. */
export function wasmExports (b) {
    let i = 8, types = [], funcTypes = [], imported = 0;
    const out = [];
    while (i < b.length) {
        const id = b[i++];
        let size;
        [size, i] = leb(b, i);
        const end = i + size;
        if (id === 1) {
            let n, k;
            [n, k] = leb(b, i);
            types = [];
            for (let t = 0; t < n; t++) {
                k++; // 0x60
                let np;
                [np, k] = leb(b, k);
                const params = [];
                for (let q = 0; q < np; q++) params.push(TYPES[b[k++]] || null);
                let nr;
                [nr, k] = leb(b, k);
                for (let q = 0; q < nr; q++) k++;
                types.push(params);
            }
        } else if (id === 2) {
            let n, k;
            [n, k] = leb(b, i);
            for (let t = 0; t < n; t++) {
                let l;
                [l, k] = leb(b, k); k += l;
                [l, k] = leb(b, k); k += l;
                const kind = b[k++];
                if (kind === 0) {
                    let ty;
                    [ty, k] = leb(b, k);
                    imported++;
                } else if (kind === 1) {
                    k++;
                    const flags = b[k++];
                    [, k] = leb(b, k);
                    if (flags) [, k] = leb(b, k);
                } else if (kind === 2) {
                    const flags = b[k++];
                    [, k] = leb(b, k);
                    if (flags) [, k] = leb(b, k);
                } else if (kind === 3) {
                    k += 2;
                } else break;
            }
        } else if (id === 3) {
            let n, k;
            [n, k] = leb(b, i);
            for (let t = 0; t < n; t++) {
                let ty;
                [ty, k] = leb(b, k);
                funcTypes.push(ty);
            }
        } else if (id === 7) {
            let n, k;
            [n, k] = leb(b, i);
            for (let t = 0; t < n; t++) {
                let l;
                [l, k] = leb(b, k);
                const name = new TextDecoder().decode(b.subarray(k, k + l));
                k += l;
                const kind = b[k++];
                let idx;
                [idx, k] = leb(b, k);
                if (kind === 0) {
                    const params = types[funcTypes[idx - imported]];
                    if (params) out.push({name, params});
                }
            }
        }
        i = end;
    }
    return out;
}

/**
 * Calls every exported function of the runtime module once or twice on a throwaway instance, with
 * zero and one as arguments, until the budget runs out. Traps only end that call; its function has
 * been compiled by then.
 */
export async function warmRuntimeExports (source, bytes, budgetMs, now) {
    const started = now();
    if (!bytes || budgetMs <= 0) return {ms: 0, calls: 0};
    let inst;
    try {
        const src = await source;
        const r = await WebAssembly.instantiate(src);
        inst = r.instance || r;
    } catch (_) {
        return {ms: now() - started, calls: 0};
    }
    const ex = inst.exports;
    try { if (ex.rt_init) ex.rt_init(); } catch (_) { /* only warms */ }
    let calls = 0;
    for (const entry of wasmExports(bytes)) {
        const fn = ex[entry.name];
        if (typeof fn !== 'function') continue;
        if (now() - started >= budgetMs) break;
        for (let one = 0; one < 2; one++) {
            const args = entry.params.map(t => t === 'i64' ? (one ? 0x3ff0000000000000n : 0n) : (one ? 1 : 0));
            try { fn(...args); calls++; } catch (_) { /* a trap is fine */ }
        }
    }
    return {ms: now() - started, calls};
}
