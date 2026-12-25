// 空文字とのjoinとrepeatの連結について、控えに当たる回数と、外れたときの答えを確かめる。
import assert from 'node:assert/strict';
import {bw} from './fuzz.mjs';
import {project} from './exact.mjs';

const get = v => ['data_variable', {}, {VARIABLE: v}], set = (v, x) => ['data_setvariableto', {VALUE: x}, {VARIABLE: v}], add = (v, x) => ['data_changevariableby', {VALUE: x}, {VARIABLE: v}];
const out = x => ['data_addtolist', {ITEM: x}, {LIST: 'out'}], repeat = (n, body) => ['control_repeat', {TIMES: n, SUBSTACK: body}], when = (c, body) => ['control_if', {CONDITION: c, SUBSTACK: body}];
const join = (a, b) => ['operator_join', {STRING1: a, STRING2: b}], same = (a, b) => ['operator_equals', {OPERAND1: a, OPERAND2: b}];

// 0.25から5までを二度綴る。一度目だけがrtへ行き、二度目は控えに当たる。空でない文字とのjoinは毎回rtへ行く。
{
  const cast = join(get('x'), ''), backwards = join('', get('x'));
  const script = [set('x', 0), repeat(2, [repeat(20, [
    add('x', 0.25), set('t', cast), out(get('t')), set('t', backwards), out(get('t')), when(same(get('x'), 5), [set('x', 0)])
  ])]), out(join(get('x'), '!')), out(join('!', get('x')))];
  const got = bw(project({}, ['x', 't'], script)).out.map(String), want = [];
  for (let round = 0; round < 2; round++) for (let i = 1; i <= 20; i++) want.push(String(i / 4), String(i / 4));
  want.push('0!', '!0');
  assert.deepEqual(got, want);
  assert.ok(bw.mock.counts.join <= 48, `empty casts reached rt ${bw.mock.counts.join} times`);
}

// 同じ連れ立ちと回数ならrepeatの連結はrtへ戻らない。片や回数が違うものは外れ、答えは変わらない。
{
  const build = (piece, times) => [set('s', ''), repeat(times, [set('s', join(get('s'), piece))]), out(get('s'))];
  const script = [...build('ab', 50), ...build('ab', 50), ...build('cd', 50), ...build('cd', 50), ...build('cd', 25)];
  const got = bw(project({}, ['s'], script)).out.map(String);
  assert.deepEqual(got, ['ab'.repeat(50), 'ab'.repeat(50), 'cd'.repeat(50), 'cd'.repeat(50), 'cd'.repeat(25)]);
  assert.ok(bw.mock.counts.joinRun <= 3, `repeated joins reached rt ${bw.mock.counts.joinRun} times`);
}

console.log('text fast paths: ok');
