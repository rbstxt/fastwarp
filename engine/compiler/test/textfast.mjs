// 空文字とのjoinについて、控えに当たる回数と、外れたときの答えを確かめる。
import assert from 'node:assert/strict';
import {bw} from './fuzz.mjs';
import {project} from './exact.mjs';

const i64const = v => {
  const out = [0x42];
  for (;;) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40));
    out.push(done ? b : b | 0x80);
    if (done) return out;
  }
};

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
  assert.equal(bw.mock.counts.join, 2);
  assert.equal(bw.mock.counts.spellAt, 20);
}

// ASCIIの文字列定数との等号。長さが同じでも違うもの、大文字小文字、U+212A、複数の語、外部に中身がある文字列を確かめる。
{
  const vals = ['quad', 'QUAD', 'quae', 'quat', 'qua', 'quadd', 'xxky', 'xx\u212ay', 'xxk\u212a', '\u212axky', 'k', '\u212a', 'ab', 'AB', 'aB', 'abc ', 'information', 'Information', 'infinity ', 'Infinity ', '\u0130nformation', 'ébc', '', '0', ' ', 'abc', 'ABC', 'abcdefghijkl', 'ABCDEFGHIJKL', 'abcdefghijklm', 'ab\\cd'];
  const tests = ['quad', 'xxky', 'k', 'ab', 'abc ', 'information', 'infinity ', '', 'abcdefghijkl', 'abcdefghijklm', 'ab\\cd'];
  const script = [set('i', 1), repeat(vals.length, [
    set('p', ['data_itemoflist', { INDEX: get('i') }, { LIST: 'in' }]),
    ...tests.map(w => out(same(get('p'), w))),
    out(same(join('infor', 'mation'), 'information')),
    out(same(join('qu', 'ad'), 'quad')),
    out(same(join('', get('p')), '')),
    out(same(join(get('p'), 'd'), 'abcd')),
    add('i', 1)
  ])];
  const got = bw(project({ in: vals }, ['i', 'p'], script)).out.map(String);
  const want = [];
  const eqText = (a, b) => a.toLowerCase() === b.toLowerCase();
  for (const v of vals) {
    for (const w of tests) want.push(String(v === '' ? w === '' : w !== '' && eqText(v, w)));
    want.push('true', 'true', String(v === ''), String(eqText(v + 'd', 'abcd')));
  }
  assert.deepEqual(got, want);
  const packed = i64const(0x0064006100750071n);
  const hasPacked = bw.wasm.some((x, i) => x === 0x42 && packed.slice(1).every((b, j) => bw.wasm[i + j + 1] === b));
  // quadを並べたi64定数が出ることで、呼び出しでなくその場の語比較になったことを確かめる。
  assert.ok(hasPacked);
}

console.log('text fast paths: ok');
