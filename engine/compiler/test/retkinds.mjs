import fs from 'node:fs';
import assert from 'node:assert/strict';
import { mock, fill } from './mockrt.mjs';

const root = new URL('../../', import.meta.url).pathname;
const bwc = new WebAssembly.Module(fs.readFileSync(root + 'dist/bwc.wasm'));

function bw(p) {
  const e = new WebAssembly.Instance(bwc, {}).exports;
  e.__wasm_call_ctors?.();
  const src = Buffer.from(JSON.stringify(p));
  const q = e.bwc_alloc(src.length) >>> 0;
  new Uint8Array(e.memory.buffer).set(src, q);
  const c = e.bwc_parse(q, src.length) >>> 0;
  const m = mock();
  const base = m.alloc(e.bwc_size(c));
  e.bwc_emit(c, base);
  const r = new Uint32Array(e.memory.buffer, c, 8);
  const b = i => new Uint8Array(e.memory.buffer, r[i], r[i + 1]).slice();
  new Uint8Array(m.memory.buffer).set(b(2), base);
  const info = JSON.parse(new TextDecoder().decode(b(4)));
  const mod = new WebAssembly.Module(b(0));
  const I = new WebAssembly.Instance(mod, fill(mod, m)).exports;
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 }));
  for (let k = 0; k < 5000 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  const D = new DataView(m.memory.buffer), o = {};
  for (const v of info.targets.flatMap(t => t.variables)) o[v.name] = m.dec(D.getBigInt64(v.addr, true));
  return o;
}

const numberInput = x => [1, [4, x === 0 && 1 / x < 0 ? '-0' : String(x)]];
const textInput = x => [1, [10, String(x)]];

function builder() {
  const blocks = {};
  const block = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const id = 'k' + Object.keys(blocks).length;
    blocks[id] = { opcode, inputs, fields, parent: null, next: null, shadow: false, topLevel: false, ...extra };
    return id;
  };
  const chain = (...ids) => {
    ids = ids.flat().filter(x => x);
    for (let i = 1; i < ids.length; i++) {
      blocks[ids[i - 1]].next = ids[i];
      blocks[ids[i]].parent = ids[i - 1];
    }
    return ids[0];
  };
  return { blocks, block, chain };
}

function project(define, main, variables = { total: ['total', 0], x: ['x', 0] }) {
  const { blocks, block, chain } = builder();
  const procs = [];
  const api = {
    block,
    chain,
    num: numberInput,
    text: textInput,
    variable: name => [3, [12, name, name], [10, '']],
    arg: name => [3, block('argument_reporter_string_number', {}, { VALUE: [name, null] }), [10, '']],
    set: (name, x) => block('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] }),
    ret: x => block('procedures_return', { VALUE: x }),
    stopThis: () => block('control_stop', {}, { STOP_OPTION: ['this script', null] }),
    wait: x => block('control_wait', { DURATION: x }),
    add: (a, b) => [3, block('operator_add', { NUM1: a, NUM2: b }), [10, '']],
    sub: (a, b) => [3, block('operator_subtract', { NUM1: a, NUM2: b }), [10, '']],
    mul: (a, b) => [3, block('operator_multiply', { NUM1: a, NUM2: b }), [10, '']],
    div: (a, b) => [3, block('operator_divide', { NUM1: a, NUM2: b }), [10, '']],
    join: (a, b) => [3, block('operator_join', { STRING1: a, STRING2: b }), [10, '']],
    sqrt: a => [3, block('operator_mathop', { NUM: a }, { OPERATOR: ['sqrt', null] }), [10, '']],
    eq: (a, b) => [2, block('operator_equals', { OPERAND1: a, OPERAND2: b })],
    lte: (a, b) => [2, block('operator_lt', { OPERAND1: a, OPERAND2: b })],
    ifElse: (cond, yes, no) => block('control_if_else', { CONDITION: cond, SUBSTACK: [2, chain(yes)], SUBSTACK2: [2, chain(no)] }),
    if: (cond, yes) => block('control_if', { CONDITION: cond, SUBSTACK: [2, chain(yes)] }),
    declare: (name, args) => {
      const ids = args.map((_, i) => 'a' + i);
      const proccode = name + (args.length ? ' ' + args.map(() => '%s').join(' ') : '');
      const mutation = { tagName: 'mutation', children: [], proccode, argumentids: JSON.stringify(ids), warp: 'true' };
      const p = { name, args, proccode, ids, mutation };
      procs.push(p);
      return p;
    },
    fill: (p, body) => {
      const proto = block('procedures_prototype', {}, {}, { shadow: true,
        mutation: { ...p.mutation, argumentnames: JSON.stringify(p.args), argumentdefaults: JSON.stringify(p.args.map(() => '')) } });
      const definition = block('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
      blocks[proto].parent = definition;
      chain(definition, ...body(p.ids));
    },
    def: (name, args, body) => {
      const p = api.declare(name, args);
      api.fill(p, body);
    },
    call: (name, vals = []) => {
      const p = procs.find(x => x.name === name);
      const inputs = Object.fromEntries(p.ids.map((id, i) => [id, vals[i]]));
      return [3, block('procedures_call', inputs, {}, { mutation: p.mutation }), [10, '']];
    },
  };
  define(api);
  const body = main(api);
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), ...[].concat(body));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables,
    lists: {}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

function check(name, define, main, variable, want) {
  const actual = bw(project(define, main, { total: ['total', 0], x: ['x', 0] }))[variable];
  assert.ok(Object.is(actual, want) || actual === want, `${name}: got ${actual}, want ${want}`);
}

check('numeric return', b => {
  b.def('f', [], () => [b.ret(b.add(b.num(2), b.num(3)))]);
}, b => b.set('total', b.add(b.call('f'), b.num(1))), 'total', 6);

check('recursive return', b => {
  b.def('fact', ['n'], () => [
    b.if(b.lte(b.arg('n'), b.num(1)), [b.ret(b.num(1))]),
    b.ret(b.mul(b.arg('n'), b.call('fact', [b.sub(b.arg('n'), b.num(1))]))),
  ]);
}, b => b.set('total', b.call('fact', [b.num(5)])), 'total', 120);

check('mutual recursion', b => {
  const even = b.declare('even', ['n']);
  const odd = b.declare('odd', ['n']);
  b.fill(even, () => [
    b.if(b.eq(b.arg('n'), b.num(0)), [b.ret(b.num(1))]),
    b.ret(b.call('odd', [b.sub(b.arg('n'), b.num(1))])),
  ]);
  b.fill(odd, () => [
    b.if(b.eq(b.arg('n'), b.num(0)), [b.ret(b.num(0))]),
    b.ret(b.call('even', [b.sub(b.arg('n'), b.num(1))])),
  ]);
}, b => b.set('total', b.call('even', [b.num(8)])), 'total', 1);

check('implicit empty fallback', b => {
  b.def('maybe', ['n'], () => [
    b.if(b.eq(b.arg('n'), b.num(1)), [b.ret(b.num(7))]),
  ]);
}, b => b.set('total', b.call('maybe', [b.num(0)])), 'total', '');

check('no return statement falls back to empty text', b => {
  b.def('silent', [], () => [b.set('x', b.num(1))]);
}, b => b.set('total', b.call('silent')), 'total', '');

check('stop this script falls back to empty text', b => {
  b.def('stopped', [], () => [b.stopThis(), b.ret(b.num(7))]);
}, b => b.set('total', b.call('stopped')), 'total', '');

check('yielding numeric reporter stays unsupported', b => {
  const p = b.declare('yieldnum', []);
  p.mutation.warp = 'false';
  b.fill(p, () => [b.wait(b.num(0)), b.ret(b.num(7))]);
}, b => b.set('total', b.add(b.call('yieldnum'), b.num(1))), 'total', 1);

check('non-warp recursive reporter stays unsupported', b => {
  const p = b.declare('countdown', ['n']);
  p.mutation.warp = 'false';
  b.fill(p, () => [
    b.if(b.eq(b.arg('n'), b.num(0)), [b.ret(b.num(7))]),
    b.ret(b.call('countdown', [b.sub(b.arg('n'), b.num(1))])),
  ]);
}, b => b.set('total', b.call('countdown', [b.num(1)])), 'total', 0);

check('string return', b => {
  b.def('pick', ['n'], () => [
    b.ifElse(b.eq(b.arg('n'), b.num(1)), [b.ret(b.text('abc'))], [b.ret(b.text('de'))]),
  ]);
}, b => b.set('total', b.call('pick', [b.num(0)])), 'total', 'de');

check('boolean return', b => {
  b.def('yes', [], () => [b.ret(b.eq(b.num(1), b.num(1)))]);
}, b => b.set('total', b.call('yes')), 'total', true);

check('NaN return is exact in arithmetic', b => {
  b.def('nan', [], () => [b.ret(b.sqrt(b.num(-1)))]);
}, b => b.set('total', b.add(b.call('nan'), b.num(1))), 'total', 1);

for (const [name, variable, want] of [['side-effecting NaN return runs once', 'x', 1], ['side-effecting NaN arithmetic', 'total', 1]]) {
  check(name, b => {
    b.def('nan', [], () => [b.set('x', b.add(b.variable('x'), b.num(1))), b.ret(b.sqrt(b.num(-1)))]);
  }, b => [b.set('x', b.num(0)), b.set('total', b.add(b.call('nan'), b.num(1)))], variable, want);
}

check('infinity return', b => {
  b.def('inf', [], () => [b.ret(b.div(b.num(1), b.num(0)))]);
}, b => b.set('total', b.call('inf')), 'total', Infinity);

check('infinity multiplication keeps NaN in the return type', b => {
  b.def('infnan', [], () => [b.ret(b.mul(b.num(0), b.num(Infinity)))]);
}, b => b.set('total', b.add(b.call('infnan'), b.num(1))), 'total', 1);

check('NaN return stays NaN as a value', b => {
  b.def('nanvalue', [], () => [b.ret(b.sqrt(b.num(-1)))]);
}, b => b.set('total', b.call('nanvalue')), 'total', NaN);

check('signed zero return', b => {
  b.def('z', [], () => [b.ret(b.num(-0))]);
}, b => b.set('total', b.div(b.num(1), b.call('z'))), 'total', -Infinity);

check('numeric string argument', b => {
  b.def('inc', ['n'], () => [b.ret(b.add(b.arg('n'), b.num(1)))]);
}, b => b.set('total', b.call('inc', [b.text('2')])), 'total', 3);

check('noncanonical numeric text stays text', b => {
  b.def('id', ['n'], () => [b.ret(b.arg('n'))]);
}, b => b.set('total', b.join(b.call('id', [b.text('1.0')]), b.text(''))), 'total', '1.0');

// Random numeric return expressions. The oracle is JavaScript arithmetic because
// every argument is already numeric and Scratch's arithmetic delegates these cases to it.
let seed = 97531;
const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
for (let k = 0; k < 24; k++) {
  const xs = [-8, -0.5, 0.25, 2, 7, 1e100];
  const a = xs[Math.floor(rnd() * xs.length)];
  const c = xs[Math.floor(rnd() * xs.length)];
  const d = xs[Math.floor(rnd() * xs.length)];
  const op = ['add', 'sub', 'mul', 'div'][Math.floor(rnd() * 4)];
  const calc = { add: (x, y) => x + y, sub: (x, y) => x - y, mul: (x, y) => x * y, div: (x, y) => x / y }[op];
  const want = calc(calc(a, c), d || 1);
  check('random numeric return ' + k, b => {
    b.def('f', ['n'], () => [b.ret(b[op](b[op](b.arg('n'), b.num(c)), b.num(d || 1)))]);
  }, b => b.set('total', b.call('f', [b.num(a)])), 'total', want);
}

console.log('return kind boundaries, recursion and random cases passed');
