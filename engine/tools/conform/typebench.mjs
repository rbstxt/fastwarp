import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { mock, fill } from '../../compiler/test/mockrt.mjs';

const args = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) {
  const eq = args[i].indexOf('=');
  if (eq > 0) opt[args[i].slice(2, eq)] = args[i].slice(eq + 1);
  else opt[args[i].slice(2)] = args[++i];
}
if (!opt.main || !opt.branch) throw new Error('usage: typebench.mjs --main bwc.wasm --branch bwc.wasm [--reps 7]');
const reps = +(opt.reps ?? 7);

function project(kind, count) {
  const blocks = {};
  const block = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const id = 'k' + Object.keys(blocks).length;
    blocks[id] = { opcode, inputs, fields, parent: null, next: null, shadow: false, topLevel: false, ...extra };
    return id;
  };
  const chain = (...ids) => {
    for (let i = 1; i < ids.length; i++) {
      blocks[ids[i - 1]].next = ids[i];
      blocks[ids[i]].parent = ids[i - 1];
    }
    return ids[0];
  };
  const num = x => [1, [4, String(x)]];
  const variable = name => [3, [12, name, name], [10, '']];
  const expr = (op, left, right) => [3, block('operator_' + op, { NUM1: left, NUM2: right }), [10, '']];
  const set = (name, x) => block('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] });
  const change = (name, x) => block('data_changevariableby', { VALUE: x }, { VARIABLE: [name, name] });
  const mathop = (op, x) => [3, block('operator_mathop', { NUM: x }, { OPERATOR: [op, null] }), [10, '']];
  const mutation = { tagName: 'mutation', children: [], proccode: kind, argumentids: '[]', warp: 'true' };
  const proto = block('procedures_prototype', {}, {}, { shadow: true,
    mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
  const definition = block('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
  blocks[proto].parent = definition;
  let helperCall = null;
  if (kind === 'returnmix') {
    const hm = { tagName: 'mutation', children: [], proccode: 'calc %s', argumentids: '["a"]', warp: 'true' };
    const hp = block('procedures_prototype', {}, {}, { shadow: true,
      mutation: { ...hm, argumentnames: '["n"]', argumentdefaults: '[""]' } });
    const hd = block('procedures_definition', { custom_block: [1, hp] }, {}, { topLevel: true });
    blocks[hp].parent = hd;
    const arg = [3, block('argument_reporter_string_number', {}, { VALUE: ['n', null] }), [10, '']];
    const value = expr('divide', expr('multiply', expr('add', arg, num(3)), expr('add', arg, num(4))), num(5));
    chain(hd, block('procedures_return', { VALUE: value }));
    helperCall = x => [3, block('procedures_call', { a: x }, {}, { mutation: hm }), [10, '']];
  }
  let body;
  if (kind === 'rootmix') {
    const x = variable('level');
    const sum = expr('add', mathop('sqrt', x),
      expr('add', mathop('sqrt', expr('add', x, num(8))), mathop('sqrt', expr('add', x, num(27)))));
    body = chain(set('level', num(1)), set('total', num(0)), block('control_repeat', {
      TIMES: num(count),
      SUBSTACK: [2, chain(change('level', num(1)), change('total', sum))],
    }));
  } else if (kind === 'returnmix') {
    const x = variable('level');
    body = chain(set('level', num(1)), set('total', num(0)), block('control_repeat', {
      TIMES: num(count),
      SUBSTACK: [2, chain(change('level', num(1)), change('total', helperCall(x)))],
    }));
  } else {
    const x = variable('climb');
    const sum = expr('add', expr('divide', num(5), x),
      expr('add', expr('divide', num(11), expr('add', x, num(2))), expr('divide', num(3), expr('add', x, num(4)))));
    body = chain(set('climb', num(1)), set('total', num(0)), block('control_repeat', {
      TIMES: num(count),
      SUBSTACK: [2, chain(change('climb', num(1)), change('total', sum))],
    }));
  }
  chain(definition, body);
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), block('procedures_call', {}, {}, { mutation }));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks,
    variables: { level: ['level', 0], climb: ['climb', 0], total: ['total', 0] },
    lists: {}, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

async function compileProject(compilerFile, source) {
  const mod = await WebAssembly.compile(readFileSync(compilerFile));
  const inst = await WebAssembly.instantiate(mod, {});
  const e = inst.exports;
  e.__wasm_call_ctors?.();
  const q = e.bwc_alloc(source.length) >>> 0;
  new Uint8Array(e.memory.buffer).set(source, q);
  const c = e.bwc_parse(q, source.length) >>> 0;
  const staticSize = e.bwc_size(c) >>> 0;
  const res = e.bwc_emit(c, 1024 + staticSize) >>> 0;
  const dv = new DataView(e.memory.buffer), w = [];
  for (let i = 0; i < 8; i++) w.push(dv.getUint32(res + i * 4, true));
  const bytes = i => new Uint8Array(e.memory.buffer, w[i], w[i + 1]).slice();
  const error = new TextDecoder().decode(bytes(6));
  if (error) throw new Error(error);
  return { wasm: bytes(0), image: bytes(2), info: JSON.parse(new TextDecoder().decode(bytes(4))), staticSize };
}

async function prepared(compiled) {
  const mod = await WebAssembly.compile(compiled.wasm);
  const m = mock();
  const base = m.alloc(compiled.staticSize);
  new Uint8Array(m.memory.buffer).set(compiled.image, base);
  const I = (await WebAssembly.instantiate(mod, fill(mod, m))).exports;
  return { m, I, info: compiled.info };
}

function execute(runner) {
  const { m, I, info } = runner;
  const th = info.scripts.filter(x => x.hat === 'flag').map(x => ({ x, f: x.frame ? m.alloc(x.frame) : 0 }));
  for (let k = 0; k < 100 && th.length; k++) if (!I.run(th[0].x.func, info.targets[th[0].x.target].ptr, th[0].f)) th.shift();
  if (th.length) throw new Error('script did not finish');
  const D = new DataView(m.memory.buffer);
  for (const v of info.targets.flatMap(t => t.variables)) if (v.name === 'total') return m.dec(D.getBigInt64(v.addr, true));
  throw new Error('total missing');
}

function median(xs) {
  return [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
}
const round = x => Math.round(x * 1000) / 1000;

const shapes = [
  ['rootmix', 60000],
  ['reciprocalmix', 60000],
  ['returnmix', 60000],
];
console.log('| shape | main ms median | branch ms median | branch / main time | generated wasm bytes main→branch |');
console.log('| --- | ---: | ---: | ---: | ---: |');
for (const [kind, baseCount] of shapes) {
  const count = Math.max(1, Math.round(baseCount * +(opt.scale ?? 1)));
  const source = Buffer.from(JSON.stringify(project(kind, count)));
  const compilers = {
    main: await compileProject(opt.main, source),
    branch: await compileProject(opt.branch, source),
  };
  const expected = execute(await prepared(compilers.main));
  const actual = execute(await prepared(compilers.branch));
  if (!Object.is(expected, actual) && expected !== actual) throw new Error(`${kind}: checksum mismatch ${expected} vs ${actual}`);
  const times = { main: [], branch: [] };
  for (const side of ['main', 'branch']) execute(await prepared(compilers[side]));
  for (let i = 0; i < reps; i++) {
    for (const side of i % 2 ? ['branch', 'main'] : ['main', 'branch']) {
      const runner = await prepared(compilers[side]);
      const t0 = performance.now();
      execute(runner);
      times[side].push(performance.now() - t0);
    }
  }
  const ratio = median(times.branch) / median(times.main);
  console.log(`| ${kind} | ${round(median(times.main))} | ${round(median(times.branch))} | ${round(ratio)} | ${compilers.main.wasm.length}→${compilers.branch.wasm.length} |`);
}
