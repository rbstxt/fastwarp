// Checks the replay state hash against the value pinned by scratch-bench's replay-state.test.ts
// (src/__snapshots__/replay-state.test.ts.snap at commit 2e07c81779cbc4d4af0880df99f39cae0358e2cb).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = globalThis;
new Function(readFileSync(new URL('../../tools/conform/replay-page.js', import.meta.url), 'utf8'))();
const { stateHash, stateText, fnv1aBytes, bwListView } = window.Replay;

const sprite = (over = {}) => ({
  stage: false, original: true, name: 'Cat', x: 10, y: -5, direction: 90, size: 100, costume: 0,
  visible: true, rotationStyle: 'all around', draggable: false, layer: 1,
  effects: { ghost: 0 }, variables: [['score', 3]], lists: [['items', [1, 'a']]], ...over,
});
const stage = (over = {}) => ({
  stage: true, original: true, name: 'Stage', costume: 0, effects: {}, variables: [['level', '1']], lists: [], ...over,
});
const base = stateHash([stage(), sprite()]);
assert.equal(base, '76e285c6');
assert.equal(stateHash([sprite(), stage()]), base);
// A number kept as text, text kept as a number, rounding past 3 decimals, -0.
assert.equal(stateHash([stage({ variables: [['level', 1]] }), sprite({ variables: [['score', '3']] })]), base);
assert.equal(stateHash([stage(), sprite({ x: 10.0001, y: -5.0004 })]), base);
assert.equal(stateHash([stage(), sprite({ effects: { ghost: -0, color: 0 } })]), base);
assert.equal(stateHash([stage(), sprite({ variables: [['b', 1], ['a', 2]] })]), stateHash([stage(), sprite({ variables: [['a', 2], ['b', 1]] })]));
assert.equal(stateHash([stage(), sprite({ layer: 7 })]), base);
// It does change with the state.
assert.notEqual(stateHash([stage(), sprite({ x: 11 })]), base);
assert.notEqual(stateHash([stage(), sprite({ variables: [['score', '3.0']] })]), base);
assert.notEqual(stateHash([stage(), sprite({ variables: [['score', 3], ['score', 3]] })]), base);
assert.notEqual(stateHash([stage(), sprite(), sprite({ original: false })]), base);
assert.notEqual(stateHash([stage(), sprite({ lists: [['items', [1, 'b']]] })]), base);
// Non-ASCII text is hashed as UTF-8; the records are sorted by code point.
assert.match(stateHash([stage({ variables: [['u', '日本語😀']] }), sprite()]), /^[0-9a-f]{8}$/);
assert.equal(fnv1aBytes(''), '811c9dc5');
assert.equal(fnv1aBytes('a'), 'e40c292c');
assert.ok(stateText([stage(), sprite()]).startsWith('stage\x1fStage\x1f0'));
// A list over 10,000 items is sampled at 1000 evenly spaced positions.
const long = Array.from({ length: 10001 }, (_, i) => i);
const longText = stateText([stage({ lists: [['big', long]] }), sprite()]);
assert.ok(longText.includes('big#10001#' + Array.from({ length: 1000 }, (_, i) => String(Math.floor(i * (10001 / 1000)))).join('\x1e')));

const virtualList = length => {
  const entry = { name: 'big' };
  const reads = [];
  const target = {
    listLength: e => {
      assert.equal(e, entry);
      return length;
    },
    readListItems: (e, first = 0, count = Infinity) => {
      assert.equal(e, entry);
      const n = Math.max(0, Math.min(length - first, count));
      reads.push([first, n]);
      return Array.from({ length: n }, (_, i) => first + i);
    },
  };
  return { entry, reads, target };
};
const sampledText = length => {
  const count = length <= 10000 ? length : 1000;
  const step = length / 1000;
  const values = Array.from({ length: count }, (_, i) => String(length <= 10000 ? i : Math.floor(i * step)));
  return `big#${length}#${values.join('\x1e')}`;
};
const viewState = length => {
  const v = virtualList(length);
  const view = bwListView(v.target, v.entry);
  return { text: stateText([stage({ lists: [['big', view]] }), sprite()]), reads: v.reads };
};
for (const length of [9999, 10000, 10001]) {
  const r = viewState(length);
  const arrayText = stateText([stage({ lists: [['big', Array.from({ length }, (_, i) => i)]] }), sprite()]);
  assert.equal(r.text, arrayText, `boundary ${length} matches the copied-array state text`);
  assert.ok(r.text.includes(sampledText(length)), `boundary ${length} keeps the old state text`);
  if (length <= 10000) assert.deepEqual(r.reads, [[0, length]], `boundary ${length} reads the whole short list once`);
  else {
    const positions = Array.from({ length: 1000 }, (_, i) => [Math.floor(i * (length / 1000)), 1]);
    assert.deepEqual(r.reads, positions, `boundary ${length} reads only old sample positions`);
  }
}
const hugeLength = 67108864;
const huge = viewState(hugeLength);
const hugePositions = Array.from({ length: 1000 }, (_, i) => [Math.floor(i * (hugeLength / 1000)), 1]);
const hugeBacking = new Proxy({ length: hugeLength }, {
  get: (target, key) => {
    if (key === 'length') return hugeLength;
    if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) return Number(key);
    return target[key];
  },
});
assert.equal(huge.text, stateText([stage({ lists: [['big', hugeBacking]] }), sprite()]), 'virtual huge list matches indexed backing state text');
assert.ok(huge.text.includes(sampledText(hugeLength)), 'virtual huge list keeps the old sampled state text');
assert.deepEqual(huge.reads, hugePositions, 'virtual huge list reads exactly 1000 sampled items');
assert.equal(huge.reads.reduce((n, r) => n + r[1], 0), 1000);
console.log('replay-state: ok, snapshot hash', base);
// The page's MessageChannel keeps Node alive; nothing else is pending.
process.exit(0);
