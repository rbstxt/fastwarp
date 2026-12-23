// Independent warp workloads. Run with --time for a local comparison of two compiler builds.
import assert from 'node:assert/strict';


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
  const body = kind === 'table'
    ? chain(add('phase', value(1)), add('total', item(variable('phase'))))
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
  chain(definition, set('phase', value(start)), set('total', value(0)), loop);
  chain(block('event_whenflagclicked', {}, {}, { topLevel: true }), block('procedures_call', {}, {}, { mutation }));
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  const samples = Array.from({ length: 41 }, (_, i) => (i * i - 11) / 8);
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { phase: ['phase', 0], total: ['total', 0] },
    lists: { samples: ['samples', samples] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}

export async function checkRanges(bw, tw) {
  for (const args of [
    ['square', 103], ['square', 0, 7], ['square', 416, 2, 2], ['phase', 500], ['phase', 0], ['phase', -2], ['phase', 2.5], ['phase', 3, -6, 3, 3],
    ['phase', 4, 2147483646], ['phase', 3, 9007199254740991], ['phase', 2, 0, -1, -3],
    ['phase', 2, 0, 1, 0], ['phase', 3, 'Infinity'], ['phase', 3, '1.0'], ['phase', 3, ' '],
    ['phase', 3, 0, 1, 9, false], ['table', 3], ['table', 1, -1], ['table', 2, 1],
  ]) {
    const p = project(...args);
    const expected = await tw(p), actual = bw(p);
    for (const v of ['phase', 'total']) assert.equal(actual[v], expected[v], args.join(' ') + ' ' + v);
  }
}

if (process.argv.includes('--time')) {
  const { bw } = await import('./fuzz.mjs');
  for (const [kind, count] of [['phase', 5000000], ['table', 120000]]) {
    const p = project(kind, count);
    const expected = bw(p).total;
    const times = [];
    for (let i = 0; i < 11; i++) {
      const t = performance.now();
      assert.equal(bw(p).total, expected);
      times.push(performance.now() - t);
    }
    console.log(kind, expected, 'median ms', times.sort((a, b) => a - b)[5]);
  }
}
