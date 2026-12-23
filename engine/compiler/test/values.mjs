// Single reporters and loops whose operands the compiler reads at compile time, with what Scratch answers.
// usage: imported by fuzz.mjs; `run` is its bw().
import assert from 'node:assert/strict';

const cases = [];
const lit = x => [1, [10, x]];
const equal = (a, b, want) => cases.push({ opcode: 'operator_equals', inputs: { OPERAND1: lit(a), OPERAND2: lit(b) }, bool: true, want });

// "pick random" of one number twice is that number, however it is written.
for (const [text, want] of [['5', 5], ['', 0], ['x', 0], [' 5', 5], ['5\t', 5], ['\u00a05', 5], ['+3', 3], ['0x10', 16], ['0b11', 3], ['5.e1', 50], ['1e3', 1000], ['-0.5', -0.5]]) {
  cases.push({ opcode: 'operator_random', inputs: { FROM: lit(text), TO: lit(text) }, want });
}
// Whitespace outside ASCII is whitespace: such a text may be a number.
for (const w of ['\u00a0', '\u1680', '\u2003', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']) {
  equal(w + '5', '5', true); equal('5', w + '5' + w, true); equal('0', w + '0', true); equal('0', w, false); equal(w + 'Infinity', 'Infinity', true); equal('Infinity' + w, 'Infinity', true);
}
equal('Infinity ', 'Infinity', true); equal('Infinityx', 'Infinity', false); equal('\u200b5', '5', false); equal('\u00e9', '\u00c9', true); equal('\u3042', '\u3042', true); equal('\u3042', '0', false);
// Math.round of the largest number below a half is 0.
const loops = [['0.49999999999999994', 0], ['0.5', 1], ['1.4999999999999998', 1], ['1.5', 2], ['-0.5', 0], ['x', 0], ['2', 2]];
const joined = x => ({ opcode: 'operator_join', inputs: { STRING1: lit(x), STRING2: lit('') } });

export function checkValues (run) {
  const blocks = {}; let id = 0, last;
  const add = (b, chain) => { const k = 'b' + id++; blocks[k] = { next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...b }; if (chain) { if (last) blocks[last].next = k; last = k; } return k; };
  const out = (item, chain) => add({ opcode: 'data_addtolist', inputs: { ITEM: item }, fields: { LIST: ['out', 'id_out'] } }, chain);
  add({ opcode: 'event_whenflagclicked', topLevel: true }, true);
  for (const { opcode, inputs, bool } of cases) { const k = add({ opcode, inputs }); out(bool ? [2, k] : [3, k, [10, '']], true); }
  for (const [times] of loops) for (const t of [lit(times), [3, add(joined(times)), [10, '']]]) {
    out(lit('start'), true); add({ opcode: 'control_repeat', inputs: { TIMES: t, SUBSTACK: [2, out(lit('once'))] } }, true);
  }
  const got = run({ targets: [{ isStage: true, name: 'Stage', variables: {}, lists: { id_out: ['out', []] }, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } }).out;
  const want = [...cases.map(c => c.want), ...loops.flatMap(([, n]) => { const one = ['start', ...Array(n).fill('once')]; return [...one, ...one]; })];
  assert.deepEqual(got.slice(0, cases.length).map((v, i) => [JSON.stringify(Object.values(cases[i].inputs).map(x => x[1][1])), v]), cases.map(c => [JSON.stringify(Object.values(c.inputs).map(x => x[1][1])), c.want]));
  assert.deepEqual(got.slice(cases.length), want.slice(cases.length));
}
