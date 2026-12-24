import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectBuilder, N, S } from './projects/builder.mjs';
import { foldProjectBytes, foldProjectData } from '../web/host/fold.js';

function make(bodyFor, { warp = true, cloudX = false } = {}) {
  const P = new ProjectBuilder('foldtest');
  const body = bodyFor(P);
  const proc = P.procedure('main', [], body, { warp });
  P.flag([P.callProc(proc, [])]);
  const project = P.json();
  if (cloudX) {
    const sprite = project.targets[1];
    if (sprite.variables.v_x) sprite.variables.v_x = ['x', 0, true];
  }
  const result = foldProjectData(project);
  return { P, project, result, target: project.targets[1] };
}
function defChain(target) {
  const def = Object.values(target.blocks).find(b => b.opcode === 'procedures_definition');
  const out = [];
  for (let id = def.next; id; id = target.blocks[id]?.next) out.push(target.blocks[id]);
  return out;
}
function repeat(times, body, P) {
  return P.stmt('control_repeat', { TIMES: [6, String(times)], SUBSTACK: P.chain(body) });
}
function generatedSets(chain) {
  return chain.filter(b => b.opcode === 'data_setvariableto' && b.inputs.VALUE && String(b.fields.VARIABLE[1]).startsWith('v_'));
}
test('basic constant propagation', () => {
  const { target, result } = make(P => [P.setVar('x', N(0)), repeat(3, [P.changeVar('x', N(1))], P)]);
  assert.equal(result.stats.folded, 1);
  assert.equal(result.stats.iterations > 0, true);
  const chain = defChain(target);
  assert.equal(chain.some(b => b.opcode === 'control_repeat'), false);
  const sets = generatedSets(chain).filter(b => b.fields.VARIABLE[0] === 'x');
  assert.equal(sets.at(-1).inputs.VALUE[1][1], '3');
});

test('zero, negative, NaN and below-half iteration counts write nothing', () => {
  for (const times of ['0', '-1', 'NaN', '0.49999999999999994']) {
    const { target, result } = make(P => [P.setVar('x', N(5)), repeat(times, [P.changeVar('x', N(1))], P)], {});
    assert.equal(result.stats.folded, 1, times);
    const chain = defChain(target);
    assert.equal(chain.some(b => b.opcode === 'control_repeat'), false, times);
    assert.equal(chain.some(b => b.fields.VARIABLE?.[0] === 'x' && b.inputs.VALUE?.[1]?.[1] === '6'), false, times);
    assert.equal(chain.filter(b => b.opcode === 'data_setvariableto').length, 1, times);
  }
});

test('fractional positive counts follow the runtime loop boundary', () => {
  for (const [times, expected] of [['2.5', '3'], ['1.4', '1'], ['0.5', '1']]) {
    const { target } = make(P => [P.setVar('x', N(0)), repeat(times, [P.changeVar('x', N(1))], P)]);
    const chain = defChain(target);
    const sets = chain.filter(b => b.opcode === 'data_setvariableto' && b.fields.VARIABLE?.[0] === 'x');
    assert.equal(sets.at(-1).inputs.VALUE[1][1], expected, times);
  }
});

test('constant repeat-until folds and initially true repeat-until writes nothing', () => {
  const f1 = make(P => {
    const cond = P.expr('operator_gt', { OPERAND1: P.variableExpr('x'), OPERAND2: N(2) });
    return [P.setVar('x', N(0)), P.stmt('control_repeat_until', { CONDITION: cond, SUBSTACK: P.chain([P.changeVar('x', N(1))]) })];
  });
  assert.equal(f1.result.stats.folded, 1);
  const sets1 = defChain(f1.target).filter(b => b.fields.VARIABLE?.[0] === 'x');
  assert.equal(sets1.at(-1).inputs.VALUE[1][1], '3');

  const f2 = make(P => {
    const cond = P.expr('operator_equals', { OPERAND1: N(1), OPERAND2: N(1) });
    return [P.setVar('x', N(5)), P.stmt('control_repeat_until', { CONDITION: cond, SUBSTACK: P.chain([P.changeVar('x', N(1))]) })];
  });
  assert.equal(f2.result.stats.folded, 1);
  assert.equal(defChain(f2.target).filter(b => b.opcode === 'data_setvariableto').length, 1);
});

test('loops with random input are not folded', () => {
  const { target, result } = make(P => {
    const rnd = P.expr('operator_random', { FROM: N(1), TO: N(2) });
    return [P.setVar('x', N(0)), repeat(2, [P.setVar('x', rnd)], P)];
  });
  assert.equal(result.stats.folded, 0);
  assert.equal(result.stats.skipped, 1);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat'), true);
});

test('non-warp procedures are never rewritten', () => {
  const { target, result } = make(P => [P.setVar('x', N(0)), repeat(2, [P.changeVar('x', N(1))], P)], { warp: false });
  assert.equal(result.stats.folded, 0);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat'), true);
});

test('cloud variable writes make a loop ineligible', () => {
  const { target, result } = make(P => [P.setVar('x', N(0)), repeat(2, [P.changeVar('x', N(1))], P)], { cloudX: true });
  assert.equal(result.stats.folded, 0);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat'), true);
});

test('string, boolean, NaN and -0 final values keep representable types', () => {
  const { target, result } = make(P => {
    const join = P.expr('operator_join', { STRING1: S('a'), STRING2: S('1') });
    const yes = P.expr('operator_lt', { OPERAND1: N(1), OPERAND2: N(2) });
    const z1 = P.expr('operator_multiply', { NUM1: N(0), NUM2: N(-1) });
    const z2 = P.expr('operator_divide', { NUM1: N(0), NUM2: N(0) });
    return [repeat(1, [
      P.setVar('s', join), P.setVar('b', yes), P.setVar('negz', z1), P.setVar('nan', z2),
    ], P)];
  });
  assert.equal(result.stats.folded, 1);
  const chain = defChain(target);
  const byName = Object.fromEntries(chain.filter(b => b.opcode === 'data_setvariableto').map(b => [b.fields.VARIABLE[0], b]));
  const inputBlock = b => target.blocks[b.inputs.VALUE[1]];
  assert.equal(inputBlock(byName.s).opcode, 'operator_join');
  assert.equal(inputBlock(byName.b).opcode, 'operator_equals');
  assert.equal(inputBlock(byName.negz).opcode, 'operator_multiply');
  assert.equal(inputBlock(byName.nan).opcode, 'operator_divide');
});

test('a skipped outer loop does not leak first-iteration values into its body', () => {
  const noReset = make(P => {
    const cond = P.expr('operator_gt', { OPERAND1: P.variableExpr('n'), OPERAND2: N(4) });
    const inner = repeat(2, [P.changeVar('x', N(1))], P);
    const outer = P.stmt('control_repeat_until', { CONDITION: cond, SUBSTACK: P.chain([inner, P.changeVar('n', N(1))]) });
    return [P.setVar('x', N(0)), outer];
  });
  assert.equal(noReset.result.stats.folded, 0);
  const outerBlock = Object.values(noReset.target.blocks).find(b => b.opcode === 'control_repeat_until');
  const bodyHead = outerBlock.inputs.SUBSTACK[1];
  assert.equal(noReset.target.blocks[bodyHead].opcode, 'control_if_else');
  assert.equal(noReset.result.stats.closedForms, 1);

  const reset = make(P => {
    const cond = P.expr('operator_gt', { OPERAND1: P.variableExpr('n'), OPERAND2: N(4) });
    const inner = repeat(2, [P.changeVar('x', N(1))], P);
    const outer = P.stmt('control_repeat_until', { CONDITION: cond, SUBSTACK: P.chain([P.setVar('x', N(0)), inner, P.changeVar('n', N(1))]) });
    return [outer];
  });
  assert.equal(reset.result.stats.folded, 1);
  const resetOuter = Object.values(reset.target.blocks).find(b => b.opcode === 'control_repeat_until');
  const resetBody = resetOuter.inputs.SUBSTACK[1];
  const ids = [];
  for (let id = resetBody; id; id = reset.target.blocks[id]?.next) ids.push(reset.target.blocks[id].opcode);
  assert.equal(ids.includes('control_repeat'), false);
});

test('false is false in any ASCII letter case', () => {
  const { target, result } = make(P => {
    const cond = P.expr('operator_not', { OPERAND: [2, P.expr('operator_not', { OPERAND: S('FaLsE') })] });
    return [P.setVar('x', N(0)), repeat(1, [P.stmt('control_if', { CONDITION: cond, SUBSTACK: P.chain([P.changeVar('x', N(1))]) })], P)];
  });
  assert.equal(result.stats.folded, 1);
  assert.equal(defChain(target).filter(b => b.opcode === 'data_setvariableto').length, 1);
});

test('letter indexes fold only when both compiler index paths agree', () => {
  const fractional = make(P => {
    const letter = P.expr('operator_letter_of', { LETTER: N(1.5), STRING: S('abc') });
    return [repeat(1, [P.setVar('s', letter)], P)];
  });
  assert.equal(fractional.result.stats.folded, 0);

  const integral = make(P => {
    const letter = P.expr('operator_letter_of', { LETTER: N(2), STRING: S('abc') });
    return [repeat(1, [P.setVar('s', letter)], P)];
  });
  assert.equal(integral.result.stats.folded, 1);
});

test('small exponent notation is the compiler numeric constant it represents', () => {
  const { target, result } = make(P => [repeat(1, [P.setVar('s', S('1e-7'))], P)]);
  assert.equal(result.stats.folded, 1);
  const set = defChain(target).find(b => b.fields.VARIABLE?.[0] === 's');
  assert.deepEqual(set.inputs.VALUE, [1, [4, '1e-7']]);
});

test('modulo keeps TurboWarp rounding instead of reconstructing a more exact remainder', () => {
  const { target, result } = make(P => {
    const mod = P.expr('operator_mod', { NUM1: N(1), NUM2: N(3e-7) });
    return [repeat(1, [P.setVar('m', mod)], P)];
  });
  assert.equal(result.stats.folded, 1);
  const set = defChain(target).find(b => b.fields.VARIABLE?.[0] === 'm');
  assert.deepEqual(set.inputs.VALUE, [1, [4, '1.0000000004525188e-7']]);
});

test('opposite-sign modulo stays at runtime because its rounding is implementation-dependent', () => {
  const { target, result } = make(P => {
    const mod = P.expr('operator_mod', { NUM1: N(-1), NUM2: N(3e-7) });
    return [repeat(1, [P.setVar('m', mod)], P)];
  });
  assert.equal(result.stats.folded, 0);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat'), true);
});

test('NaN values are preserved by assignment but cast to zero as numeric inputs', () => {
  const { target, result } = make(P => {
    const nan = P.expr('operator_divide', { NUM1: N(0), NUM2: N(0) });
    return [P.setVar('x', N(0)), repeat(1, [
      P.setVar('nan', nan), P.changeVar('x', P.variableExpr('nan')),
    ], P)];
  });
  assert.equal(result.stats.folded, 1);
  const byName = Object.fromEntries(defChain(target).filter(b => b.opcode === 'data_setvariableto').map(b => [b.fields.VARIABLE[0], b]));
  assert.deepEqual(byName.x.inputs.VALUE, [1, [4, '0']]);
  assert.equal(target.blocks[byName.nan.inputs.VALUE[1]].opcode, 'operator_divide');
});

test('exponentially growing strings exhaust the compile-time work budget', () => {
  const { target, result } = make(P => {
    const join = P.expr('operator_join', { STRING1: P.variableExpr('x'), STRING2: P.variableExpr('x') });
    return [P.setVar('x', S('a')), repeat(30, [P.setVar('x', join)], P)];
  });
  assert.equal(result.stats.folded, 0);
  assert.equal(result.stats.skipped, 1);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat'), true);
});

test('a runtime-count linear increment becomes a guarded closed form', () => {
  const { target, result } = make(P => {
    const count = P.variableExpr('n');
    return [P.stmt('control_repeat', { TIMES: count, SUBSTACK: P.chain([P.changeVar('x', N(3))]) })];
  });
  assert.equal(result.stats.folded, 0);
  assert.equal(result.stats.closedForms, 1);
  const chain = defChain(target);
  assert.equal(chain.length, 1);
  assert.equal(chain[0].opcode, 'control_if_else');
  const yes = chain[0].inputs.SUBSTACK[1];
  const no = chain[0].inputs.SUBSTACK2[1];
  assert.equal(target.blocks[yes].opcode, 'data_setvariableto');
  assert.equal(target.blocks[no].opcode, 'control_repeat');
  assert.equal(target.blocks[chain[0].inputs.CONDITION[1]].opcode, 'operator_and');
});

test('closed forms keep impure or recurrence-dependent loops unchanged', () => {
  const randomDelta = make(P => {
    const rnd = P.expr('operator_random', { FROM: N(1), TO: N(2) });
    return [P.stmt('control_repeat', { TIMES: P.variableExpr('n'), SUBSTACK: P.chain([P.changeVar('x', rnd)]) })];
  });
  assert.equal(randomDelta.result.stats.closedForms, 0);

  const dependent = make(P => {
    const xplus = P.expr('operator_add', { NUM1: P.variableExpr('x'), NUM2: N(1) });
    return [P.stmt('control_repeat', { TIMES: P.variableExpr('n'), SUBSTACK: P.chain([P.changeVar('x', xplus)]) })];
  });
  assert.equal(dependent.result.stats.closedForms, 0);
});

test('set-to-x-plus and set-to-x-minus recurrences are recognized', () => {
  for (const op of ['operator_add', 'operator_subtract']) {
    const { result } = make(P => {
      const rhs = P.expr(op, { NUM1: P.variableExpr('x'), NUM2: P.variableExpr('step') });
      return [P.stmt('control_repeat', { TIMES: P.variableExpr('n'), SUBSTACK: P.chain([P.setVar('x', rhs)]) })];
    });
    assert.equal(result.closedForms ?? result.stats.closedForms, 1, op);
  }
});


test('repeat-until is not mistaken for a counting closed form', () => {
  const { target, result } = make(P => {
    const cond = P.expr('operator_gt', { OPERAND1: P.variableExpr('x'), OPERAND2: N(10) });
    return [P.stmt('control_repeat_until', { CONDITION: cond, SUBSTACK: P.chain([P.changeVar('x', P.variableExpr('step'))]) })];
  });
  assert.equal(result.stats.closedForms, 0);
  assert.equal(defChain(target).some(b => b.opcode === 'control_repeat_until'), true);
  assert.equal(defChain(target).some(b => b.opcode === 'control_if_else'), false);
});

test('closed forms alone mark serialized compiler input as changed', () => {
  const { project, result } = make(P => [
    P.stmt('control_repeat', { TIMES: P.variableExpr('n'), SUBSTACK: P.chain([P.changeVar('x', P.variableExpr('step'))]) }),
  ]);
  assert.equal(result.stats.closedForms, 1);
  const bytes = new TextEncoder().encode(JSON.stringify(project));
  const serialized = foldProjectBytes(bytes);
  assert.equal(serialized.changed, true);
  assert.notDeepEqual(Array.from(serialized.bytes), Array.from(bytes));
  const roundTrip = JSON.parse(new TextDecoder().decode(serialized.bytes));
  const target = roundTrip.targets[1];
  const def = Object.values(target.blocks).find(b => b.opcode === 'procedures_definition');
  assert.equal(target.blocks[def.next].opcode, 'control_if_else');
});
