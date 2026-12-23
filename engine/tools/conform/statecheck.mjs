// Builds a stand-in for scratch-bench's state-check project (projects/REPLAY.md, "State"). The
// pinned scratch-bench branch (2e07c817) only carries projects/state-check/recording.json, not the
// project it describes, so this generator writes a project with the same edge cases (numbers past
// 1e21, -0, NaN, Infinity, number-like and non-ASCII text, two variables of one name, a 10,001-item
// list, a clone, effects, a clamped size, a direction and a rotation style) and a 30-frame recording.
//
// usage: node tools/conform/statecheck.mjs [--dir corpus/replay/state-check]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProjectBuilder, N, PN, S } from '../../tests/projects/builder.mjs';

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i] === '--dir') opt.dir = argv[++i];
const dir = resolve(opt.dir ?? 'corpus/replay/state-check');
const b = new ProjectBuilder('state-check');

const setV = (v, value) => b.stmt('data_setvariableto', { VALUE: value }, { VARIABLE: v });
const getV = v => b.expr('data_variable', {}, { VARIABLE: v });
const twinA = ['twin', 'v_twin_a'], twinB = ['twin', 'v_twin_b'];
b.variables['v_twin_a'] = ['twin', 0];
b.variables['v_twin_b'] = ['twin', 0];

// Variables and lists, moved to the stage below where wanted.
const huge = b.variable('huge', 0), minusZero = b.variable('minusZero', 0);
const notANumber = b.variable('notANumber', 0), infinity = b.variable('infinity', 0);
const textNumber = b.variable('textNumber', ''), textPadded = b.variable('textPadded', '');
const textDecimal = b.variable('textDecimal', ''), textExponent = b.variable('textExponent', '');
const unicode = b.variable('unicode', ''), boolTrue = b.variable('boolTrue', 0);
const flag = b.variable('flag', false);
const big = b.list('big'), small = b.list('small');
b.variable('i', 0);

const bigBody = b.chain([
  b.stmt('data_addtolist', { ITEM: b.expr('operator_mod', {
    NUM1: b.expr('operator_multiply', { NUM1: getV(b.variable('i')), NUM2: N(7) }), NUM2: N(1000),
  }) }, { LIST: big }),
  b.changeVar('i', N(1)),
]);

const setupBody = [
  setV(huge, N('1e25')),
  setV(minusZero, b.expr('operator_multiply', { NUM1: N(0), NUM2: PN(-1) })),
  setV(notANumber, b.expr('operator_divide', { NUM1: N(0), NUM2: N(0) })),
  setV(infinity, b.expr('operator_divide', { NUM1: N(1), NUM2: N(0) })),
  setV(textNumber, S('10')),
  setV(textPadded, S(' 10')),
  setV(textDecimal, S('10.0')),
  setV(textExponent, S('1e3')),
  setV(unicode, S('日本語😀 café')),
  setV(boolTrue, S('true')),
  setV(flag, b.expr('operator_gt', { OPERAND1: N(2), OPERAND2: N(1) })),
  setV(twinA, S('A')),
  setV(twinB, N(7)),
  setV(b.variable('i'), N(0)),
  b.clearList('big'),
  b.clearList('small'),
  b.stmt('control_repeat', { TIMES: N(10001), SUBSTACK: bigBody }),
  b.addList('small', N(1)),
  b.addList('small', S('10')),
  b.addList('small', S(' 10')),
  b.addList('small', S('x')),
  b.addList('small', b.expr('operator_equals', { OPERAND1: N(1), OPERAND2: N(1) })),
  b.stmt('motion_setx', { X: PN(-10) }),
  b.stmt('motion_sety', { Y: PN(20) }),
  b.stmt('motion_pointindirection', { DIRECTION: PN(-45) }),
  b.stmt('looks_setsizeto', { SIZE: N(250) }),
  b.stmt('looks_seteffectto', { VALUE: N(25) }, { EFFECT: ['COLOR', null] }),
  b.stmt('looks_seteffectto', { VALUE: N(40) }, { EFFECT: ['GHOST', null] }),
  b.stmt('looks_seteffectto', { VALUE: PN(-10) }, { EFFECT: ['BRIGHTNESS', null] }),
  b.stmt('looks_setrotationstyle', {}, { STYLE: ["don't rotate", null] }),
  b.stmt('looks_nextcostume'),
  b.stmt('looks_show'),
  b.stmt('control_create_clone_of', { CLONE_OPTION: (() => b.block('control_create_clone_of_menu', { fields: { CLONE_OPTION: ['_myself_', null] }, shadow: true }))() }),
];
const setup = b.procedure('setup', [], setupBody, { warp: true, x: 40, y: 200 });
b.flag([b.callProc(setup, [])], 40, 40);

// Keep one thread alive for the whole recording, so every frame makes the recorded one pass.
b.flag([b.stmt('control_forever', { SUBSTACK: b.chain([b.stmt('control_wait', { DURATION: PN(1) })]) })], 380, 40);

const cloneHat = b.block('control_start_as_clone', { topLevel: true, x: 380, y: 200 });
const cloneBody = b.chain([
  b.stmt('motion_setx', { X: N(50) }),
  b.stmt('motion_sety', { Y: PN(-30) }),
  b.stmt('looks_setsizeto', { SIZE: N(500) }),
  b.stmt('looks_seteffectto', { VALUE: N(60) }, { EFFECT: ['GHOST', null] }),
  b.stmt('looks_seteffectto', { VALUE: PN(-30) }, { EFFECT: ['COLOR', null] }),
  b.stmt('motion_pointindirection', { DIRECTION: N(135) }),
  b.stmt('looks_setrotationstyle', {}, { STYLE: ['left-right', null] }),
  b.stmt('looks_show'),
]);
b.blocks[cloneHat].next = cloneBody;
b.blocks[cloneBody].parent = cloneHat;

b.write(dir);
const j = b.json();
const stage = j.targets[0], sprite = j.targets[1];
sprite.name = 'StateSprite';
sprite.draggable = true;
// Put the big list and the unusual numbers on the stage.
for (const [id, name] of [[big[1], 'big']]) { stage.lists[id] = sprite.lists[id]; delete sprite.lists[id]; }
for (const key of ['huge', 'minusZero', 'notANumber', 'infinity', 'textNumber', 'textPadded', 'textDecimal', 'textExponent', 'unicode', 'boolTrue', 'flag']) {
  const id = 'v_' + key;
  stage.variables[id] = sprite.variables[id];
  delete sprite.variables[id];
}
writeFileSync(join(dir, 'project.json'), JSON.stringify(j));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'recording.json'), JSON.stringify({
  framerate: 30, frames: 30, passes: Array(30).fill(1), inputs: [{ frame: 0, type: 'greenFlag' }],
}));
console.log(`wrote ${dir}/project.json and recording.json`);
