// The compiler keeps the value of a calculation that is written more than once, and works out before a loop what the loop
// does not change. Random scripts use a few calculations again and again between statements that change what they read;
// a plain interpreter below says what each must give.
// usage: node share.mjs [seed] [projects]
import {run} from './project.mjs';
let s = +(process.argv[2] ?? 1) || 1;
const rounds = +(process.argv[3] ?? 150), rnd = () => (s = s * 48271 % 2147483647) / 2147483647, ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const V = ['a', 'b', 'c', 'd'], L = ['in', 'M'], words = ['0', 1, 2, 3, '2', 4.5, -1, '', 'abc', 'last', '1.5', 7, '007', ' 3 '];

const num = v => { if (typeof v === 'number') return Number.isNaN(v) ? 0 : v; const n = Number(v); return Number.isNaN(n) ? 0 : n; };
const mod = (a, b) => { let r = a % b; if (r / b < 0) r += b; return r; };
const place = (i, n) => { if (typeof i !== 'number' && i === 'last') return n ? n : 0; const k = Math.floor(num(i)); return k >= 1 && k <= n ? k : 0; };
// What the x and y blocks give: a whole number when they are next to one.
const near = x => (Math.abs(x - Math.round(x)) < 1e-9 ? Math.round(x) : x);
const sin = x => parseFloat(Math.sin(Math.PI * x / 180).toFixed(10));

// [block, what it gives]
const two = (op, a, b, f) => [[op, {NUM1: a[0], NUM2: b[0]}], w => f(num(a[1](w)), num(b[1](w)))];
const one = (name, a, f) => [['operator_mathop', {NUM: a[0]}, {OPERATOR: name}], w => f(num(a[1](w)))];
function leaf () {
    const k = ri(12);
    if (k < 5) { const v = pick(V); return [['data_variable', {}, {VARIABLE: v}], w => w.v[v]]; }
    if (k < 7) return [['motion_xposition'], w => near(w.x)];
    if (k === 7) return [['motion_yposition'], w => near(w.y)];
    if (k === 8) return [['motion_direction'], w => w.dir];
    if (k === 9) { const l = pick(L); return [['data_lengthoflist', {}, {LIST: l}], w => w.l[l].length]; }
    const x = pick([0, 1, 2, 3, 0.5, 10]); return [x, () => x];
}
function make (d) {
    if (d <= 0) return leaf();
    const k = ri(13), a = make(d - 1), b = make(d - 1);
    if (k < 2) return two('operator_add', a, b, (x, y) => x + y);
    if (k < 4) return two('operator_subtract', a, b, (x, y) => x - y);
    if (k < 6) return two('operator_multiply', a, b, (x, y) => x * y);
    if (k === 6) return two('operator_divide', a, b, (x, y) => x / y);
    if (k === 7) return two('operator_mod', a, b, mod);
    if (k === 8) return one('floor', a, Math.floor);
    if (k === 9) return one('abs', a, Math.abs);
    if (k === 10) return one('sin', a, sin);
    const l = pick(L);
    return [['data_itemoflist', {INDEX: a[0]}, {LIST: l}], w => { const p = place(a[1](w), w.l[l].length); return p ? w.l[l][p - 1] : ''; }];
}

function script () {
    const pool = Array.from({length: 5}, () => make(1 + ri(3))), procs = [];
    // Mostly one of the few, or something built on one of them.
    const use = () => { const e = rnd() < .9 ? pick(pool) : make(1); return rnd() < .25 ? two('operator_add', e, pick(pool), (x, y) => x + y) : e; };
    const small = () => two('operator_mod', use(), [40, () => 40], mod);
    const finite = x => Number.isFinite(x) ? x : 0;
    const test = () => { const a = use(), b = use(), k = ri(3); return [[['operator_lt', 'operator_gt', 'operator_equals'][k], {OPERAND1: a[0], OPERAND2: b[0]}], w => { const c = compare(a[1](w), b[1](w)); return k === 0 ? c < 0 : k === 1 ? c > 0 : c === 0; }]; };
    const out = () => { const e = use(); return [['data_addtolist', {ITEM: e[0]}, {LIST: 'out'}], w => { w.l.out.push(e[1](w)); }]; };
    // a and b change by what only c and d, or a and b, go into.
    const flat = () => { const v = () => { const x = pick(['c', 'c', 'd', 'd', 'a']); return [['data_variable', {}, {VARIABLE: x}], w => w.v[x]]; }, e = two('operator_divide', v(), v(), (x, y) => x / y); return rnd() < .5 ? e : two('operator_multiply', e, v(), (x, y) => x * y); };
    const flats = [flat(), flat(), flat()];
    const change = () => { const v = pick(['a', 'b']), e = pick(flats); return [['data_changevariableby', {VALUE: e[0]}, {VARIABLE: v}], w => { w.v[v] = num(w.v[v]) + num(e[1](w)); }]; };
    // Changes in a row are worked out together, with what was worked out before the loop.
    const list = (d, n) => { const a = Array.from({length: n}, () => (rnd() < .12 ? Array.from({length: 4 + ri(3)}, change) : [statement(d)])).flat(); return [a.map(x => x[0]), w => { for (const x of a) x[1](w); }]; };
    function statement (d) {
        const k = ri(d > 0 ? 26 : 16);
        if (k < 7) return out();
        if (k < 9) { const v = pick(V), e = use(); return [['data_setvariableto', {VALUE: e[0]}, {VARIABLE: v}], w => { w.v[v] = e[1](w); }]; }
        if (k === 9) { const v = pick(V); return [['data_changevariableby', {VALUE: 1}, {VARIABLE: v}], w => { w.v[v] = num(w.v[v]) + 1; }]; }
        if (k < 12) { const l = pick(L), i = use(), e = use(); return [['data_replaceitemoflist', {INDEX: i[0], ITEM: e[0]}, {LIST: l}], w => { const p = place(i[1](w), w.l[l].length), x = e[1](w); if (p) w.l[l][p - 1] = x; }]; }
        if (k === 12) { const l = pick(L), e = use(); return [['data_addtolist', {ITEM: e[0]}, {LIST: l}], w => { w.l[l].push(e[1](w)); }]; }
        if (k === 13) { const e = small(); return [['motion_setx', {X: e[0]}], w => { w.x = finite(e[1](w)); }]; }
        if (k === 14) { const a = small(), b = small(); return [['motion_gotoxy', {X: a[0], Y: b[0]}], w => { const x = finite(a[1](w)), y = finite(b[1](w)); w.x = x; w.y = y; }]; }
        if (k === 15) { const e = small(); return [['motion_pointindirection', {DIRECTION: e[0]}], w => { w.dir = finite(e[1](w)); }]; }
        if (k < 18) { const c = test(), a = list(d - 1, 1 + ri(3)); return [['control_if', {CONDITION: c[0], SUBSTACK: a[0]}], w => { if (c[1](w)) a[1](w); }]; }
        if (k === 18) { const c = test(), a = list(d - 1, 1 + ri(3)), b = list(d - 1, 1 + ri(3)); return [['control_if_else', {CONDITION: c[0], SUBSTACK: a[0], SUBSTACK2: b[0]}], w => { (c[1](w) ? a : b)[1](w); }]; }
        if (k < 24) { const n = ri(4), a = list(d - 1, 1 + ri(4)); return [['control_repeat', {TIMES: n, SUBSTACK: a[0]}], w => { for (let i = 0; i < n; i++) a[1](w); }]; }
        // Ends after a few turns whatever the test says.
        const c = test(), v = 'n' + ri(1e9), a = list(d - 1, 1 + ri(3)), turns = 1 + ri(4);
        extra.push(v);
        const until = [['control_repeat_until', {CONDITION: ['operator_or', {OPERAND1: c[0], OPERAND2: ['operator_gt', {OPERAND1: ['data_variable', {}, {VARIABLE: v}], OPERAND2: turns}]}], SUBSTACK: [...a[0], ['data_changevariableby', {VALUE: 1}, {VARIABLE: v}]]}],
            w => { while (!(c[1](w) || w.v[v] > turns)) { a[1](w); w.v[v]++; } }];
        return until;
    }
    const extra = [], body = list(3, 14);
    return {body, extra};
}
function compare (a, b) {
    const blank = v => typeof v === 'string' && v.trim() === '';
    let x = Number(a), y = Number(b);
    if (blank(a)) x = NaN; if (blank(b)) y = NaN;
    if (Number.isNaN(x) || Number.isNaN(y)) { const p = String(a).toLowerCase(), q = String(b).toLowerCase(); return p < q ? -1 : p > q ? 1 : 0; }
    return x === y ? 0 : x - y;
}

let values = 0, bad = 0;
for (let round = 0; round < rounds; round++) {
    const seed = s, {body, extra} = script(), start = V.map(() => pick(words)), lists = {in: Array.from({length: 6}, () => pick(words)), M: Array.from({length: 4}, () => ri(12) / 2), out: []};
    const w = {v: Object.fromEntries([...V.map((v, i) => [v, start[i]]), ...extra.map(v => [v, 0])]), l: structuredClone(lists), x: 0, y: 0, dir: 90};
    body[1](w);
    // Far too much for a small test: values that grow at every turn.
    if (w.l.out.length > 5000) continue;
    const first = V.map((v, i) => ['data_setvariableto', {VALUE: start[i]}, {VARIABLE: v}]);
    const got = await run([...V, ...extra], structuredClone(lists), [...first, ...body[0]], {sprites: [{}], warp: rnd() < .8});
    const want = w.l.out.map(String), have = got.map(String);
    values += want.length;
    const at = want.length === have.length ? want.findIndex((x, i) => x !== have[i]) : -2;
    if (at !== -1) { if (bad++ < 5) console.log(`seed ${seed}: at ${at} of ${want.length}/${have.length}, want ${want[at]}, got ${have[at]}`); }
}
console.log(`${rounds} projects, ${values} values, ${bad} bad`);
process.exit(bad ? 1 : 0);
