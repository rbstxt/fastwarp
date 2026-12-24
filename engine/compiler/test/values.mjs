// Constants the compiler reads itself: the bounds of "pick random", the count of "repeat" and Infinity with
// whitespace beside "=". What Scratch answers is worked out here with JavaScript's own Number and Math.round, as
// scratch-vm's Cast and its blocks do.
// usage: imported by fuzz.mjs; `run` is its bw().
import assert from 'node:assert/strict';

const texts = ['0', '1', '3', '0.5', '5e-1', '0x10', '0x1.8', '0X1f', '0b11', '0B1\f', '0o17', '0x2c25d28cbeff7180', '\u00a00x10', ' 5 ', '\u30007', '+3', '+0.5', '+ 3', '5.', '5.0', '.5e1', '-2', '-0x10', 'abc', '', 'a.b', 'true', 'NaN', 'Infinity', '1.5e400', '1e21'];
const counts = ['0.49999999999999994', '0.5', '0.4', '1.4999999999999998', '1.5', '2.4999999999999996', '2.5', '-0.5', '-3', 'x', '2', '0x2', '\u00a02'];
const infinite = ['Infinity', 'Infinity ', 'Infinity\t', ' Infinity\n', 'Infinity\u2003', '1e400'], others = ['Infinity x', 'infinity ', '-Infinity ', 'Infinityx', 'Information'];
const DRAW = 0.3;

const number = x => { const n = Number(x); return n !== n ? 0 : n; }, isInt = x => !x.includes('.');
function pickRandom (a, b, joinedEnd) {
  const x = number(a), y = number(b), lo = x <= y ? x : y, hi = x <= y ? y : x;
  if (lo === hi) return lo;
  // After a constant with a fraction the draw runs from the first bound to the second, as in TurboWarp's compiler:
  // the same range, and as likely, but another number for the same draw.
  if (joinedEnd && !isInt(a) && x !== Math.floor(x)) return DRAW * (y - x) + x;
  return isInt(a) && isInt(b) ? lo + Math.floor(DRAW * (hi + 1 - lo)) : DRAW * (hi - lo) + lo;
}

// Cast.compare: as numbers when both are, else as lower-case text. None of these texts is zero.
const equal = (a, b) => (Number.isNaN(Number(a)) || Number.isNaN(Number(b)) ? a.toLowerCase() === b.toLowerCase() : Number(a) === Number(b));

export function checkValues (run) {
  const blocks = {}, want = [], of = [], random = Math.random; let id = 0, last;
  const add = (b, chain) => { const k = 'b' + id++; blocks[k] = { next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...b }; if (chain) { if (last) blocks[last].next = k; last = k; } return k; };
  const lit = x => [1, [10, x]], joined = x => [3, add({ opcode: 'operator_join', inputs: { STRING1: lit(x), STRING2: lit('') } }), [10, '']];
  const out = (item, chain) => add({ opcode: 'data_addtolist', inputs: { ITEM: item }, fields: { LIST: ['out', 'id_out'] } }, chain);
  add({ opcode: 'event_whenflagclicked', topLevel: true }, true);
  for (const a of texts) for (const b of texts) for (const [x, y, end] of [[lit(a), lit(b)], [lit(a), joined(b), true], [joined(a), lit(b)]]) {
    out([3, add({ opcode: 'operator_random', inputs: { FROM: x, TO: y } }), [10, '']], true);
    want.push(pickRandom(a, b, end)); of.push(`pick random ${JSON.stringify(a)} to ${JSON.stringify(b)}`);
  }
  for (const a of infinite) for (const b of [...infinite, ...others]) for (const [x, y] of [[lit(a), lit(b)], [lit(b), lit(a)], [lit(a), joined(b)], [lit(b), joined(a)]]) {
    out([2, add({ opcode: 'operator_equals', inputs: { OPERAND1: x, OPERAND2: y } })], true);
    want.push(equal(a, b)); of.push(`${JSON.stringify(a)} = ${JSON.stringify(b)}`);
  }
  for (const n of counts) for (const x of [lit(n), joined(n)]) {
    out(lit('start'), true); add({ opcode: 'control_repeat', inputs: { TIMES: x, SUBSTACK: [2, out(lit('once'))] } }, true);
    const times = Math.max(0, Math.round(number(n)));
    want.push('start', ...Array(times).fill('once')); of.push(...Array(times + 1).fill(`repeat ${JSON.stringify(n)}`));
  }
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  let got; Math.random = () => DRAW;
  try {
    got = run({ targets: [{ isStage: true, name: 'Stage', variables: {}, lists: { id_out: ['out', []] }, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } }).out;
  } finally { Math.random = random; }
  for (let i = 0; i < want.length; i++) assert.ok(got[i] === want[i] || (got[i] !== got[i] && want[i] !== want[i]), `${of[i]}: Scratch ${want[i]} / FastWarp ${got[i]}`);
  assert.equal(got.length, want.length);
  console.log(`constants: ${want.length} values`);
}
