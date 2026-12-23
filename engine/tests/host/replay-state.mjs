// Checks the replay state hash against the value pinned by scratch-bench's replay-state.test.ts
// (src/__snapshots__/replay-state.test.ts.snap at commit 2e07c81779cbc4d4af0880df99f39cae0358e2cb).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = globalThis;
new Function(readFileSync(new URL('../../tools/conform/replay-page.js', import.meta.url), 'utf8'))();
const { stateHash, stateText, fnv1aBytes } = window.Replay;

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
console.log('replay-state: ok, snapshot hash', base);
// The page's MessageChannel keeps Node alive; nothing else is pending.
process.exit(0);
