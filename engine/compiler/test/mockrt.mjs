// rt.wasmのJSによる代用品。コンパイラだけを試すためのもので、意味はTurboWarpのjsexecute.jsを写している
const dv = new DataView(new ArrayBuffer(8));
const f2i = f => (dv.setFloat64(0, f), dv.getBigInt64(0)), i2f = i => (dv.setBigInt64(0, i), dv.getFloat64(0));
const u = i => BigInt.asUintN(64, i), TB = 0xFFF9n << 48n, TS = 0xFFFAn << 48n;
export function mock() {
  const memory = new WebAssembly.Memory({ initial: 256, maximum: 65536 }); let top = 4096, D;
  const need = n => { while (top + n > memory.buffer.byteLength) memory.grow(256); if (D?.buffer !== memory.buffer) D = new DataView(memory.buffer); return D; };
  const alloc = n => { need(n + 32); const p = top; top = (top + n + 31) & ~15; return p; };
  const d = () => D?.buffer === memory.buffer ? D : (D = new DataView(memory.buffer));
  const enc = v => { if (typeof v === 'number') return f2i(v); if (typeof v === 'boolean') return BigInt.asIntN(64, TB | (v ? 1n : 0n)); v = String(v); const p = alloc(16 + v.length * 2); d().setUint32(p, v.length, true); if (v.length & 1 || !v.length) { const n = +v; D.setUint8(p + 4, n !== n ? 2 : '' + n === v && !Object.is(n, -0) ? 3 : 4); D.setFloat64(p + 8, n, true); } for (let i = 0; i < v.length; i++) D.setUint16(p + 16 + i * 2, v.charCodeAt(i), true); return BigInt.asIntN(64, TS | BigInt(p)); };
  const dec = i => { const x = u(i); if (x < TB) return i2f(i); if (x < TS) return !!(x & 1n); const p = Number(x & 0xFFFFFFFFn), n = d().getUint32(p, true); let s = ''; const at = D.getUint32(p + 4, true) & 0x100 ? D.getUint32(p + 16, true) : p + 16; for (let k = 0; k < n; k++) s += String.fromCharCode(D.getUint16(at + k * 2, true)); return s; };
  const notz = v => typeof v === 'string' && !/[0-9\t]/.test(v), num = v => { const n = +v; return n === n ? n : 0; }, lo = v => ('' + v).toLowerCase();
  const eq = (a, b) => { if (typeof a === 'number' && typeof b === 'number' && a === a && b === b || a === b) return a === b; const x = +a, y = +b; if (x !== x || (x === 0 && notz(a)) || y !== y || (y === 0 && notz(b))) return lo(a) === lo(b); return x === y; };
  const cmp = (a, b, f) => { let x = +a, y = +b; if (x === 0 && notz(a)) x = NaN; else if (y === 0 && notz(b)) y = NaN; return x !== x || y !== y ? f(lo(a), lo(b)) : f(x, y); };
  const L = l => { const p = d().getUint32(l, true), n = D.getUint32(l + 4, true), r = []; for (let i = 0; i < n; i++) r.push(dec(D.getBigInt64(p + i * 8, true))); return r; };
  // 置き場所のすぐ後ろの見張り。リストの外へ書いたら、作品の答えが合っていても見つける
  const guard = 0x5AFE5AFE5AFE5AFEn, guards = [];
  const intact = () => { d(); return guards.every(at => D.getBigInt64(at, true) === guard); };
  const setL = (l, a) => { const cap = a.length + (a.length % 3 ? 2 + (a.length >> 1) : a.length * 2 + 8), p = alloc(cap * 8 + 16); const w = a.map(enc); d(); w.forEach((x, i) => D.setBigInt64(p + i * 8, x, true)); D.setUint32(l, p, true); D.setUint32(l + 4, a.length, true); D.setUint32(l + 8, cap, true); guards.push(p + cap * 8); D.setBigInt64(p + cap * 8, guard, true); D.setUint32(l + 12, a.every(x => typeof x === 'number' && x === x) ? 1 : 0, true); };
  const toNum = v => { if (typeof v === 'number') return Number.isNaN(v) ? 0 : v; const x = Number(v); return Number.isNaN(x) ? 0 : x; };
  const ix = (i, n) => { if (typeof i !== 'number') { if (i === 'last') return n > 0 ? n - 1 : -1; if (i === 'random' || i === 'any') return n > 0 ? Math.floor(Math.random() * n) : -1; } i = Math.floor(toNum(i)); return i < 1 || i > n ? -1 : i - 1; };
  const fix10 = x => parseFloat(x.toFixed(10)), rad = x => Math.PI * x / 180;
  const offTan = a => { a %= 360; if (a === -270 || a === 90) return Infinity; if (a === -90 || a === 270) return -Infinity; return Math.tan(rad(a)); };
  // Matches rt_letter_cmp: lower_unit keeps multi-unit/İ mappings simple, and an absent
  // letter is the empty string. A tab is numeric zero in Scratch, hence equals "0".
  const letterCmp = (i, s, unit, op) => {
    const k = +i - 1;
    const ch = k >= 0 ? ('' + dec(s)).charAt(k) : '';
    if (!ch) return +(op === 1);
    const raw = ch.charCodeAt(0);
    if (raw === 9 && unit === 48) return +(op === 0);
    if (raw === 0x130) return +(op === 0 ? 0 : op === 1 ? 105 < unit : unit <= 105);
    let low = ch.toLowerCase();
    if (low.length !== 1) low = ch;
    const c = low.charCodeAt(0);
    return +(op === 0 ? c === unit : op === 1 ? c < unit : c > unit);
  };
  const letterAt = (i, s) => { const k = +i - 1; return enc(k >= 0 ? ('' + dec(s)).charAt(k) : ''); };
  // The table of one-character texts, which compiled code reads itself (C_ONES).
  const ones = alloc(8192);
  for (let i = 0; i < 256; i++) { d().setUint32(ones + i * 32, 1, true); D.setUint16(ones + i * 32 + 16, i, true); }
  D.setUint32(1112, ones, true);
  // The number spellings and last repeated join that compiled code may read itself.
  const spelled = alloc(131072), counts = {join: 0, joinRun: 0, spellAt: 0};
  D.setUint32(1144, spelled, true);
  const GOLDEN = 0x9e3779b97f4a7c15n, MASK64 = (1n << 64n) - 1n;
  const spell = v => {
    const uv = u(v);
    if (uv >= TB) return v;
    d();
    const home = Number((((uv * GOLDEN) & MASK64) >> 51n) & 8191n);
    const empty = spelled + home * 16;
    if (D.getBigUint64(empty, true) === uv && D.getBigUint64(empty + 8, true) !== 0n) return BigInt.asIntN(64, D.getBigUint64(empty + 8, true));
    const text = enc(String(i2f(v)));
    D.setBigUint64(empty, uv, true);
    D.setBigUint64(empty + 8, u(text), true);
    return text;
  };
  const io = alloc(512), T = {}, log = [];
  const set = (t, o, x) => d().setFloat64(t + o, x, true), stub = k => (...a) => { log.push([k, ...a]); return 0; };
  // A text whose characters are somewhere else, as the real one keeps what it joins.
  const write = (q, s) => { d().setUint32(q, s.length, true); D.setUint32(q + 4, 0x100, true); D.setFloat64(q + 8, 0, true); D.setUint32(q + 16, q + 32, true); for (let i = 0; i < s.length; i++) D.setUint16(q + 32 + i * 2, s.charCodeAt(i), true); };
  const grown = s => { if (s.length < 3) return enc(s); const q = alloc(32 + s.length * 2); write(q, s); return BigInt.asIntN(64, TS | BigInt(q)); };
  // A text with room behind it (rt_join_own): +20 says where the place begins that holds its characters, first how many fit and how many there are.
  const roomy = (q, s) => { d().setUint32(q, s.length, true); D.setUint32(q + 4, 0x100, true); D.setFloat64(q + 8, 0, true); D.setUint32(q + 16, q + 48, true); D.setUint32(q + 20, q + 32, true); D.setUint32(q + 32, 2000, true); D.setUint32(q + 36, s.length, true); for (let i = 0; i < s.length; i++) D.setUint16(q + 48 + i * 2, s.charCodeAt(i), true); };
  const rt = { memory, rt_io: () => io, rt_alloc: alloc, rt_free() {}, rt_root_add() {}, rt_root_remove() {}, rt_num: v => num(dec(v)), rt_bool: v => { v = dec(v); return +(typeof v === 'string' ? !(v === '' || v === '0' || v.toLowerCase() === 'false') : !!v); },
    rt_eq: (a, b) => +eq(dec(a), dec(b)), rt_lt: (a, b) => +cmp(dec(a), dec(b), (x, y) => x < y), rt_gt: (a, b) => +cmp(dec(a), dec(b), (x, y) => x > y), rt_join: (a, b) => { counts.join++; return grown('' + dec(spell(a)) + dec(spell(b))); }, rt_spell_at: (v, slot) => {
      counts.spellAt++;
      const text = spell(v), at = Number(BigInt.asUintN(64, slot));
      D.setBigUint64(at, u(v), true); D.setBigUint64(at + 8, u(text), true);
      return text;
    }, rt_join5: (a, b, c, d, e) => grown('' + dec(spell(a)) + dec(spell(b)) + dec(spell(c)) + dec(spell(d)) + dec(spell(e))), rt_letter: (i, s) => letterAt(i, s), rt_letter_32: (i, s) => letterAt(i, s), rt_canon: v => { const s = dec(v); return typeof s === 'string' && s !== 'Infinity' && s !== '-Infinity' && s !== 'NaN' && String(+s) === s ? enc(+s) : v; }, rt_fix10: fix10, rt_has_letter: (a, u) => +('' + dec(a)).toLowerCase().includes(String.fromCharCode(u).toLowerCase()), rt_letter_cmp: letterCmp, rt_letter_is: (i, s, u) => letterCmp(i, s, u, 0), rt_eq_join: (a, b, c) => +eq('' + dec(a) + dec(b), dec(c)), rt_length: v => ('' + dec(v)).length, rt_contains: (a, b) => +lo(dec(a)).includes(lo(dec(b))),
    rt_mod: (n, m) => { let r = n % m; if (r / m < 0) r += m; return r; }, rt_sin: x => fix10(Math.sin(rad(x))), rt_cos: x => fix10(Math.cos(rad(x))), rt_tan: a => fix10(offTan(a)), rt_asin: x => Math.asin(x) * 180 / Math.PI, rt_acos: x => Math.acos(x) * 180 / Math.PI, rt_atan: x => Math.atan(x) * 180 / Math.PI, rt_ln: Math.log, rt_log: x => Math.log(x) / Math.LN10, rt_exp: Math.exp, rt_pow10: x => 10 ** x, rt_random: (r, a, b) => { a = dec(a); b = dec(b); const x = num(a), y = num(b), lo = x <= y ? x : y, hi = x <= y ? y : x, int = v => (typeof v === 'string' ? !v.includes('.') : typeof v === 'boolean' || v !== v || v === Math.floor(v)); return lo === hi ? lo : int(a) && int(b) ? lo + Math.floor(r * (hi + 1 - lo)) : r * (hi - lo) + lo; },
    rt_list_get: (l, i) => { const a = L(l), k = ix(dec(i), a.length); return enc(k < 0 ? '' : a[k]); }, rt_list_push: (l, v) => { const a = L(l); a.push(dec(v)); setL(l, a); }, rt_list_insert: (l, i, v) => { const a = L(l), k = ix(dec(i), a.length + 1); if (k >= 0) { a.splice(k, 0, dec(v)); setL(l, a); } }, rt_list_replace: (l, i, v) => { const a = L(l), k = ix(dec(i), a.length); if (k >= 0) { d().setBigInt64(D.getUint32(l, true) + k * 8, v, true); const x = dec(v); if (typeof x !== 'number' || x !== x) D.setUint32(l + 12, D.getUint32(l + 12, true) & ~1, true); } }, rt_list_delete: (l, i) => { i = dec(i); if (i === 'all') return setL(l, []); const a = L(l), k = ix(i, a.length); if (k >= 0) { a.splice(k, 1); setL(l, a); } }, rt_list_clear: l => setL(l, []),
    // Reuses the text's own memory like the real one, so a text that is wrongly shared changes in the test too.
    rt_join_own: (a, b) => { const p = Number(u(a) & 0xFFFFFFFFn), s = '' + dec(a) + dec(b), add = '' + dec(b); if (!add) return a; let q = p; if (typeof dec(a) !== 'string' || p !== d().getUint32(1164, true) || s.length > 2000) { if (s.length > 2000) return enc(s); q = alloc(4096); } roomy(q, s); D.setUint32(1164, q, true); return BigInt.asIntN(64, TS | BigInt(q)); },
    rt_list_insert_delete: (l, i, v, gone) => { rt.rt_list_insert(l, i, v); rt.rt_list_delete(l, gone); }, rt_list_delete_insert: (l, gone, i, v) => { rt.rt_list_delete(l, gone); rt.rt_list_insert(l, i, v); },
    rt_join_run: (v, s, n) => {
      counts.joinRun++;
      if (n <= 0n) return v;
      v = spell(v); s = spell(s);
      const av = '' + dec(v), sv = '' + dec(s), ap = Number(u(v) & 0xffffffffn), sp = Number(u(s) & 0xffffffffn);
      const key = BigInt(ap) | (BigInt(sp) << 32n), times = BigInt.asUintN(64, n);
      d();
      if (D.getBigUint64(1248, true) === key && D.getBigUint64(1256, true) === times) {
        const made = D.getBigUint64(1264, true), at = Number(made & 0xffffffffn);
        if (at && D.getUint32(at, true) === av.length + sv.length * Number(n)) return BigInt.asIntN(64, made);
      }
      const made = enc(av + sv.repeat(Number(n)));
      D.setBigUint64(1248, key, true); D.setBigUint64(1256, times, true); D.setBigUint64(1264, u(made), true);
      return made;
    }, rt_list_delete_run: (l, i, n) => { while (n-- > 0n) rt.rt_list_delete(l, i); },
    rt_list_find: (l, v) => { v = dec(v); return L(l).findIndex(x => eq(x, v)) + 1; }, rt_list_has: (l, v) => { v = dec(v); return +L(l).some(x => eq(x, v)); }, rt_list_string: l => { const a = L(l); return enc(a.every(x => typeof x === 'string' && x.length === 1) ? a.join('') : a.join(' ')); },
    rt_goto: (t, x, y) => { set(t, 0, x); set(t, 8, y); } };
  return { memory, rt, counts, intact, h: { sin: Math.sin, cos: Math.cos, tan: offTan, asin: Math.asin, acos: Math.acos, atan: Math.atan, ln: Math.log, log10: Math.log10, exp: Math.exp, pow: Math.pow, random: () => Math.random(), now: () => Date.now(), days: () => Date.now(), busy: () => 0, delete_clone: () => 0 }, enc, dec, L, alloc, io, log, stub };
}
// 足りない関数は記録するだけの空関数で埋める
export function fill(mod, m) { const r = { rt: { ...m.rt }, h: { ...m.h } }; for (const i of WebAssembly.Module.imports(mod)) if (!(i.name in r[i.module])) r[i.module][i.name] = m.stub(i.name); return r; }
