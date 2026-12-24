// Checks that a replay stopped by a cut, an error or an incomplete run never counts as a pass,
// and that a normal TurboWarp time-budget stop still reports how far the states were compared.
import assert from 'node:assert/strict';
import test from 'node:test';
import { comparePair, summarizeProject, projectFailed } from '../../tools/conform/replay.mjs';

const run = (engine, over = {}) => ({
  engine, cut: false, error: undefined, frames: 300, recorded: 300,
  checkpoints: { 1: 1, 2: 2, 80: 80 }, states: { 1: 'a', 2: 'a', 80: 'a' },
  stateTexts: { 1: 'stage\x1fStage\x1fscore=1', 2: 'stage\x1fStage\x1fscore=1', 80: 'stage\x1fStage\x1fscore=1' },
  ...over,
});

test('a TurboWarp time-budget stop with agreeing states passes and shows the compared frame', () => {
  const tw = run('tw', { frames: 80, recorded: 300 });
  const bw = run('bw');
  const pair = comparePair(tw, bw);
  assert.equal(pair.compared, true);
  assert.equal(pair.agreed, true);
  assert.equal(pair.comparedThrough, 80);
  assert.match(pair.reason, /TurboWarp stopped at the time budget after 80\/300 frames; compared through frame 80/);
  const project = { runs: [tw, bw], pairs: [{ rep: 1, ...pair }] };
  project.summary = summarizeProject(project);
  assert.equal(project.summary.agreed, true);
  assert.deepEqual(project.summary.comparedThrough, [80]);
  assert.equal(projectFailed(project), false);
});

test('a FastWarp cut is NO even when the one compared checkpoint agrees', () => {
  const tw = run('tw', { frames: 300, checkpoints: { 1: 1 }, states: { 1: 'a' }, stateTexts: { 1: 'stage\x1fStage\x1fscore=1' } });
  const bw = run('bw', { cut: true, frames: 1, recorded: 300, checkpoints: { 1: 1 }, states: { 1: 'a' }, stateTexts: { 1: 'stage\x1fStage\x1fscore=1' } });
  const pair = comparePair(tw, bw);
  assert.equal(pair.compared, true);
  assert.equal(pair.agreed, false);
  assert.match(pair.reason, /FastWarp cut after 1\/300 frames/);
  const project = { runs: [tw, bw], pairs: [{ rep: 1, ...pair }] };
  project.summary = summarizeProject(project);
  assert.equal(project.summary.agreed, false);
  assert.match(project.summary.reason, /FastWarp cut/);
  assert.equal(projectFailed(project), true);
});

test('a cut before any checkpoint is NO rather than an empty agreement', () => {
  const tw = run('tw');
  const bw = run('bw', { cut: true, frames: 0, recorded: 300, checkpoints: {}, states: {}, stateTexts: {} });
  const pair = comparePair(tw, bw);
  assert.equal(pair.compared, false);
  assert.equal(pair.agreed, false);
  assert.match(pair.reason, /FastWarp cut after 0\/300 frames/);
});

test('an error is NO and keeps the error as the reason', () => {
  const tw = run('tw');
  const bw = run('bw', { error: 'boom', checkpoints: {}, states: {}, stateTexts: {} });
  const pair = comparePair(tw, bw);
  assert.equal(pair.agreed, false);
  assert.match(pair.reason, /FastWarp error: boom/);
  const project = { runs: [tw, bw], pairs: [{ rep: 1, ...pair }] };
  project.summary = summarizeProject(project);
  assert.equal(projectFailed(project), true);
});

test('a browser page error is NO and fails the project', () => {
  const tw = run('tw');
  const bw = run('bw', { errors: ['TypeError: boom'] });
  const pair = comparePair(tw, bw);
  assert.equal(pair.agreed, false);
  assert.match(pair.reason, /FastWarp page error: TypeError: boom/);
  const project = { runs: [tw, bw], pairs: [{ rep: 1, ...pair }] };
  project.summary = summarizeProject(project);
  assert.equal(project.summary.agreed, false);
  assert.equal(projectFailed(project), true);
});

test('a FastWarp time-budget stop before the end is an incomplete run and NO', () => {
  const tw = run('tw');
  const bw = run('bw', { frames: 200, recorded: 300 });
  const pair = comparePair(tw, bw);
  assert.equal(pair.agreed, false);
  assert.match(pair.reason, /FastWarp stopped at the time budget after 200\/300 frames/);
});

test('a differing state is NO with the first differing frame in the reason', () => {
  const tw = run('tw', {
    checkpoints: { 1: 1, 200: 200 }, states: { 1: 'a', 200: 'b' },
    stateTexts: { 1: 'stage\x1fStage\x1fscore=1', 200: 'stage\x1fStage\x1fscore=1' },
  });
  const bw = run('bw', {
    checkpoints: { 1: 1, 200: 200 }, states: { 1: 'a', 200: 'c' },
    stateTexts: { 1: 'stage\x1fStage\x1fscore=1', 200: 'stage\x1fStage\x1fscore=2' },
  });
  const pair = comparePair(tw, bw);
  assert.equal(pair.agreed, false);
  assert.equal(pair.firstDiffFrame, 200);
  assert.equal(pair.detail.field, 'variable score');
  assert.match(pair.reason, /states differ at frame 200/);
  const project = { runs: [tw, bw], pairs: [{ rep: 1, ...pair }] };
  project.summary = summarizeProject(project);
  assert.equal(project.summary.agreed, false);
  assert.equal(projectFailed(project), true);
});
