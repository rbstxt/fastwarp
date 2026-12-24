// Independent warp workloads. Run with --time for a comparison of two compiler builds.
import assert from 'node:assert/strict';

// 正規表記の数字だけの文字列と数値は、データを外から見ない限り区別できない
const norm = v => Array.isArray(v) ? v.map(norm) : typeof v === 'string' && v !== 'NaN' && String(Number(v)) === v ? Number(v) : v;

function project(kind, count, start = 0, stride = 3, divisor = 17, warp = true) {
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
  const value = x => [1, [10, String(x)]];
  const variable = name => [3, [12, name, name], [10, '']];
  const expr = (op, left, right) => [3, block('operator_' + op, { NUM1: left, NUM2: right }), [10, '']];
  const set = (name, x) => block('data_setvariableto', { VALUE: x }, { VARIABLE: [name, name] });
  const add = (name, x) => block('data_changevariableby', { VALUE: x }, { VARIABLE: [name, name] });
  const table = { LIST: ['samples', 'samples'] };
  const item = index => [3, block('data_itemoflist', { INDEX: index }, table), [10, '']];
  const residue = expr('mod', variable('phase'), value(divisor));
  const even = block('operator_equals', { OPERAND1: expr('mod', variable('phase'), value(2)), OPERAND2: value(0) });
  const evenadd = block('control_if', { CONDITION: [2, even], SUBSTACK: [2, add('total', value(1))] });
  const body = kind === 'sign' ? set('total', expr('divide', value(1), residue)) : kind === 'zeromod' ? set('total', residue) : kind === 'latetotal'
    ? chain(add('phase', value(stride)), add('total', variable('phase'))) : kind === 'evenmod'
    ? chain(evenadd, add('phase', value(stride))) : kind === 'table'
    ? chain(add('phase', value(1)), add('total', item(variable('phase'))))
    : kind === 'modrec'
      ? chain(add('phase', value(1)), set('total', expr('mod',
        expr('add', expr('multiply', variable('total'), value(31)), variable('phase')), value(divisor))))
      : kind === 'ringmod'
        ? chain(add('u', variable('v')), add('v', variable('w')), add('w', value(1)),
          set('u', expr('mod', variable('u'), value(divisor))),
          set('v', expr('mod', variable('v'), value(divisor))),
          set('w', expr('mod', variable('w'), value(divisor))))
        : kind === 'ordermod'
          ? chain(add('u', value(-7)), set('total', expr('mod', expr('add', variable('total'), variable('u')), value(divisor))))
        : kind === 'infmod' || kind === 'nanmod'
          ? (() => {
            const inf = () => expr('multiply', value(1e308), value(10));
            const initial = kind === 'infmod' ? inf() : expr('subtract', inf(), inf());
            return chain(set('phase', initial), evenadd);
          })()
        : chain(add('total', residue), add('phase', value(stride)));
  const repeat = (times, substack) => block('control_repeat', { TIMES: value(times), SUBSTACK: [2, substack] });
  const until = () => block('control_repeat_until', {
    CONDITION: [2, block('operator_gt', { OPERAND1: expr('multiply', variable('phase'), variable('phase')), OPERAND2: value(count) })],
    SUBSTACK: [2, body],
  });
  const loop = kind === 'square' ? until() : kind === 'table'
    ? repeat(count, chain(set('phase', value(start)), repeat(41, body)))
    : repeat(count, body);
  const mutation = { tagName: 'mutation', children: [], proccode: 'sample', argumentids: '[]', warp: String(warp) };
  const proto = block('procedures_prototype', {}, {}, { shadow: true,
    mutation: { ...mutation, argumentnames: '[]', argumentdefaults: '[]' } });
  const definition = block('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
  blocks[proto].parent = definition;
  let work = loop;
  if (kind === 'each') {
    work = block('control_for_each', { VALUE: value(count), SUBSTACK: [2, add('total', item(variable('phase')))] },
      { VARIABLE: ['phase', 'phase'] });
  }
  if (kind === 'tree' || kind === 'helper') {
    const m = { ...mutation, proccode: 'take %s', argumentids: '["x"]' };
    const head = block('procedures_prototype', {}, {}, { shadow: true,
      mutation: { ...m, argumentnames: '["x"]', argumentdefaults: '[""]' } });
    const def = block('procedures_definition', { custom_block: [1, head] }, {}, { topLevel: true });
    blocks[head].parent = def;
    const arg = () => [3, block('argument_reporter_string_number', {}, { VALUE: ['x', null] }), [10, '']];
    const call = x => block('procedures_call', { x }, {}, { mutation: m });
    if (kind === 'tree') {
      const down = () => call(expr('subtract', arg(), value(1)));
      chain(def, add('phase', value(1)), block('control_if_else', {
        CONDITION: [2, block('operator_gt', { OPERAND1: arg(), OPERAND2: value(0) })],
        SUBSTACK: [2, chain(down(), add('total', arg()), down())],
        SUBSTACK2: [2, add('total', value(2))],
      }));
      work = call(value(count));
    } else {
      chain(def, add('total', arg()));
      work = repeat(count, chain(add('phase', value(1)), call(variable('phase'))));
    }
  }
  const finish = kind === 'ringmod' ? [set('total', expr('add', variable('u'), expr('add', variable('v'), variable('w'))))]
    : kind === 'ordermod' ? [set('total', expr('divide', value(1), variable('total')))] : [];
  const resume = kind === 'resume' ? [block('control_wait', { DURATION: value(0) }), add('total', variable('phase'))] : [];
  chain(definition, set('phase', value(start)), set('total', value(0)),
    set('u', value(start)), set('v', value(Number(start) + 1)), set('w', value(Number(start) + 2)), work, ...finish, ...resume);
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), block('procedures_call', {}, {}, { mutation }));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  const samples = Array.from({ length: 41 }, (_, i) => (i * i - 11) / 8);
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { phase: ['phase', 0], total: ['total', 0], u: ['u', 0], v: ['v', 0], w: ['w', 0] },
    lists: { samples: ['samples', samples] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

export async function checkRanges(bw, tw) {
  for (const args of [
    ['resume', 0], ['resume', 15], ['each', 41], ['each', 42], ['each', 2.5], ['each', 0, 13], ['sign', 1, -6, 1, 3], ['sign', 1, 0, 1, 3], ['tree', 6], ['helper', 8],
    ['square', 103], ['square', 0, 7], ['square', 416, 2, 2], ['modrec', 500], ['modrec', 500, 0, 3, 1000003], ['modrec', 0], ['modrec', 20, 0, 3, 1],
    ['ringmod', 500], ['ringmod', 500, 0, 3, 1000003], ['ringmod', 0], ['ringmod', 20, 0, 3, 1], ['ordermod', 4, 21, 3, 7],
    ['zeromod', 1, -4, 3, 2], ['zeromod', 1, '-0', 3, 2], ['zeromod', 1, 4, 3, 2], ['zeromod', 1, -5, 3, 2], ['evenmod', 20, 0, 0.5],
    ['infmod', 5], ['nanmod', 5], ['ringmod', 20, -5], ['ringmod', 20, 0.5], ['ringmod', 20, '-0'], ['ringmod', 20, 0, 3, -3], ['ringmod', 20, 0, 3, 2.5], ['ringmod', 20, 0, 3, 0],
    ['phase', 500], ['phase', 0], ['phase', -2], ['phase', 2.5], ['phase', 3, -6, 3, 3],
    ['phase', 4, 2147483646], ['phase', 3, 9007199254740991], ['phase', 2, 0, -1, -3], ['latetotal', 2, 1073740823, 1000], ['latetotal', 2, -1073740824, -1000],
    ['phase', 2, 0, 1, 0], ['phase', 3, 'Infinity'], ['phase', 3, '1.0'], ['phase', 3, ' '],
    ['phase', 3, 0, 1, 9, false], ['table', 3], ['table', 4], ['table', 1, -1], ['table', 2, 1],
  ]) {
    const p = project(...args);
    if (args[0] === 'table' && args[1] === 4) p.targets[0].lists.samples[1].splice(3, 4, '1.0', ' ', '水', -2);
    const expected = await tw(p), actual = bw(p);
    for (const v of ['phase', 'total']) {
      const a = norm(actual[v]), e = norm(expected[v]);
      const bit = args[0] === 'zeromod' && v === 'total';
      const same = Object.is(a, e) || (!bit && a === e);
      assert.ok(same, args.join(' ') + ' ' + v + ': ' + actual[v] + '/' + expected[v]);
    }
  }
}

if (process.argv.includes('--time')) {
  const { bw } = await import('./fuzz.mjs');
  for (const args of [['phase', 5000000], ['modrec', 5000000], ['ringmod', 2000000], ['evenmod', 2000000, 0, 0.5], ['table', 120000], ['tree', 20], ['helper', 2000000]]) {
    const p = project(...args);
    const expected = bw(p).total;
    const times = [];
    for (let i = 0; i < 11; i++) {
      const t = performance.now();
      assert.equal(bw(p).total, expected);
      times.push(performance.now() - t);
    }
    console.log(args.join(' '), expected, 'median ms', times.sort((a, b) => a - b)[5]);
  }
}
