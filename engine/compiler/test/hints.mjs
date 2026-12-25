// Branch hints written by the compiler (hints.blood): every one must sit on an `if`, in order, with a side that calls and does not have the only loop.
// usage: imported by fuzz.mjs. `check(bytes)` returns how many there are, how many functions have some, and
// how many have none although calls stand on one side only: right where all those conditions are the project's own, which get no
// hint, and wrong where the compiler met an instruction it does not know. The first kind is rare.
import assert from 'node:assert/strict';

const NAME = 'metadata.code.branch_hint', HELPERS = 23;

export function check (u) {
  let p = 8, imports = 0, hints = new Map(), total = 0, told = 0, bare = 0;
  const rd = () => { let v = 0, s = 0, b; do { b = u[p++]; v |= (b & 127) << s; s += 7; } while (b & 128); return v >>> 0; };
  const type = () => { if (u[p] === 0x40 || (u[p] >= 0x60 && u[p] < 128)) p++; else rd(); };
  while (p < u.length) {
    const id = u[p++], size = rd(), end = p + size;
    if (id === 2) for (let n = rd(); n--;) {
      for (let k = 0; k < 2; k++) { const l = rd(); p += l; }
      const kind = u[p++];
      if (kind === 0) { rd(); imports++; } else { assert.equal(kind, 2); const f = u[p++]; rd(); if (f & 1) rd(); }
    }
    if (id === 0) {
      const l = rd(), name = new TextDecoder().decode(u.subarray(p, p + l)); p += l;
      if (name === NAME) {
        for (let n = rd(), last = -1; n--;) {
          const f = rd(), list = [];
          assert(f > last, 'functions in order'); last = f;
          for (let k = rd(); k--;) { const at = rd(); assert.equal(rd(), 1); list.push([at, u[p++]]); }
          hints.set(f, list);
        }
        assert.equal(p, end);
      }
    }
    if (id === 10) for (let n = rd(), f = imports; n--; f++) {
      const size = rd(), start = p, stop = p + size, ifs = new Map(), open = [];
      for (let k = rd(); k--;) { rd(); p++; }
      while (p < stop) {
        const at = p, op = u[p++];
        if (op === 3) for (const x of open) if (x) x.loops[x.side] = true;
        if (op === 2 || op === 3 || op === 4 || op === 6) { type(); open.push(op === 4 ? { at, sides: [false, false], loops: [false, false], side: 0 } : null); }
        else if (op === 5) open.at(-1).side = 1;
        else if (op === 0x0b) { const x = open.pop(); if (x) ifs.set(x.at - start, x); }
        else if (op === 0x10 || op === 0x11) { const g = rd(); if (op === 0x11) rd(); if (op === 0x11 || g < imports + HELPERS) { const x = open.findLast(x => x); if (x) x.sides[x.side] = true; } }
        else if (op === 0x0e) { for (let k = rd() + 1; k--;) rd(); }
        else if (op === 7 || op === 8 || op === 0x0c || op === 0x0d || (op >= 0x20 && op <= 0x24)) rd();
        else if (op >= 0x28 && op <= 0x3e) { rd(); rd(); }
        else if (op === 0x41 || op === 0x42) { while (u[p++] & 128); }
        else if (op === 0x44) p += 8;
        else if (op === 0xfc) { const k = rd(); p += k === 10 ? 2 : k === 11 ? 1 : 0; assert(k < 8 || k === 10 || k === 11); }
        else if (op === 0xfd) { const k = rd(); if (k < 12) { rd(); rd(); } else if (k === 12 || k === 13) p += 16; else if (k >= 21 && k <= 34) p++; }
        else assert(op < 2 || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4), `instruction ${op.toString(16)}`);
      }
      assert.equal(p, stop);
      const mine = hints.get(f) ?? [];
      let last = -1;
      for (const [at, likely] of mine) {
        const { sides, loops } = ifs.get(at) ?? {};
        assert(sides, `function ${f}: a hint at ${at}, which is no if`);
        assert(at > last, 'hints in order'); last = at;
        // The way into a loop whose values were checked at its entry is likely, whatever the loop calls.
        if (likely && loops[0]) continue;
        assert(sides[likely ? 1 : 0] && !sides[likely ? 0 : 1], `function ${f}: the hint at ${at} points at the slow side`);
        assert(!loops[likely ? 1 : 0] || loops[likely ? 0 : 1], `function ${f}: the hint at ${at} calls the only loop rare`);
      }
      total += mine.length;
      if (mine.length) told++;
      else if ([...ifs.values()].filter(x => x.sides[0] !== x.sides[1] && (!x.loops[x.sides[0] ? 0 : 1] || x.loops[x.sides[0] ? 1 : 0])).length > 8) { bare++; assert(f >= imports + HELPERS, `helper ${f - imports} has no hints`); }
    }
    p = end;
  }
  return { hints: total, told, bare };
}
