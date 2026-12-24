// Compile-time evaluation of provably constant warp-mode loops.
// The input project is rewritten before it reaches the Blood compiler. No code is
// copied from xyo; this implements the same high-level idea against Scratch block JSON.
//
// The evaluator deliberately uses JavaScript's Number/String/Math operations so
// that arithmetic, rounding and casts agree bit-for-bit with the browser host
// functions used by the compiled runtime.

const FAIL = Symbol('fold-fail');
const MAX_ITERATIONS = 100000;
const MAX_WORK = 500000;
const MAX_DEPTH = 100;

const fail = () => { throw FAIL; };
const isFail = e => e === FAIL;

export const foldStats = () => ({ candidates: 0, folded: 0, closedForms: 0, iterations: 0, assignments: 0, skipped: 0 });

function fieldValue(field) {
  return Array.isArray(field) ? field[0] : field?.value ?? field?.name ?? '';
}
function fieldId(field) {
  return Array.isArray(field) ? field[1] : field?.id ?? null;
}
function mutationFlag(value) {
  return value === true || value === 'true';
}
function blockInput(block, name) {
  return block?.inputs?.[name];
}
function inputBlockId(input) {
  return Array.isArray(input) && typeof input[1] === 'string' ? input[1] : null;
}
function setInputBlock(input, id) {
  if (!Array.isArray(input)) return;
  input[1] = id;
}
function isCloudVariable(entry) {
  return Array.isArray(entry) && entry.length > 2 && !!entry[2];
}
function scalarEntries(target) {
  return Object.entries(target?.variables || {});
}
function findStage(project, target) {
  return target?.isStage ? target : (project?.targets || []).find(t => t && t.isStage) || target;
}
const variableResolutionCache = new WeakMap();
function resolveVariable(project, target, field) {
  const name = String(fieldValue(field));
  const wantedId = fieldId(field);
  let byTarget = variableResolutionCache.get(target);
  if (!byTarget) {
    byTarget = new Map();
    variableResolutionCache.set(target, byTarget);
  }
  const cacheKey = `${name}\u0000${wantedId}`;
  if (byTarget.has(cacheKey)) return byTarget.get(cacheKey);
  const stage = findStage(project, target);
  const hit = (scope, id, entry) => ({ scope, id, name: String(entry?.[0] ?? name), entry, key: `${scope === stage ? 's' : 't'}:${id}` });
  const byIdIn = scope => {
    if (!scope || !wantedId) return null;
    for (const [id, entry] of scalarEntries(scope)) if (id === wantedId) return hit(scope, id, entry);
    return null;
  };
  const byNameIn = scope => {
    if (!scope) return null;
    for (const [id, entry] of scalarEntries(scope)) if (String(entry?.[0]) === name) return hit(scope, id, entry);
    return null;
  };
  const local = target === stage ? null : byIdIn(target);
  const resolved = local || byIdIn(stage) || (target === stage ? null : byNameIn(target)) || byNameIn(stage) ||
    { scope: target, id: wantedId || `name:${name}`, name, entry: null, key: `${target === stage ? 's' : 't'}:${wantedId || 'name:' + name}`, missing: true };
  byTarget.set(cacheKey, resolved);
  return resolved;
}

function cloneEnv(env) {
  return new Map(env);
}
function replaceEnv(dst, src) {
  dst.clear();
  for (const [k, v] of src) dst.set(k, v);
}
function clearEnv(env) {
  env.clear();
}
// scratch-vm's Cast.toNumber, reduced to JavaScript coercions. Number() is the
// coercion used by the runtime host as well, including hexadecimal strings and
// leading/trailing white space.
function toNumber(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? 0 : value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isNaN(n) ? 0 : n;
  }
  return 0;
}
function asciiFalse(value) {
  return value.length === 5 &&
    (value.charCodeAt(0) === 70 || value.charCodeAt(0) === 102) &&
    (value.charCodeAt(1) === 65 || value.charCodeAt(1) === 97) &&
    (value.charCodeAt(2) === 76 || value.charCodeAt(2) === 108) &&
    (value.charCodeAt(3) === 83 || value.charCodeAt(3) === 115) &&
    (value.charCodeAt(4) === 69 || value.charCodeAt(4) === 101);
}
function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value !== '' && value !== '0' && !asciiFalse(value);
  return !!value;
}
function toStringValue(value) {
  return String(value);
}
function isNotActuallyZero(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) return false;
    if (code === 9) return false;
  }
  return true;
}
function hasNonAscii(value) {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) >= 128) return true;
  return false;
}
function lowerUnit(c) {
  if (c >= 65 && c <= 90) return c + 32;
  if (c < 128 || c === 0x130 || (c >= 0xd800 && c <= 0xdfff)) return c;
  const lowered = String.fromCharCode(c).toLowerCase();
  return lowered.length === 1 ? lowered.charCodeAt(0) : c;
}
function lowerCompareText(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = lowerUnit(a.charCodeAt(i));
    const cb = lowerUnit(b.charCodeAt(i));
    if (ca < cb) return -1;
    if (ca > cb) return 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}
function containsFolded(ctx, haystack, needle) {
  if (hasNonAscii(haystack) || hasNonAscii(needle)) fail();
  bump(ctx, haystack.length + needle.length);
  const n = needle.length;
  if (!n) return true;
  for (let at = 0; at + n <= haystack.length; at++) {
    let same = true;
    for (let i = 0; i < n; i++) {
      if (lowerUnit(haystack.charCodeAt(at + i)) !== lowerUnit(needle.charCodeAt(i))) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}
function compare(ctx, v1, v2) {
  let n1 = Number(v1);
  let n2 = Number(v2);
  if (n1 === 0 && isNotActuallyZero(v1)) n1 = NaN;
  else if (n2 === 0 && isNotActuallyZero(v2)) n2 = NaN;
  if (Number.isNaN(n1) || Number.isNaN(n2)) {
    const a = String(v1), b = String(v2);
    if (hasNonAscii(a) || hasNonAscii(b)) fail();
    bump(ctx, a.length + b.length);
    return lowerCompareText(a, b);
  }
  if (n1 === Infinity && n2 === Infinity) return 0;
  if (n1 === -Infinity && n2 === -Infinity) return 0;
  return n1 - n2;
}
function scratchRound(x) {
  if (Number.isNaN(x) || x === Infinity || x === -Infinity || x === 0) return x;
  const w = Math.floor(x);
  const f = x - w;
  const r = f >= 0.5 ? w + 1 : w;
  if (r === 0 && x < 0) return -0;
  return r;
}
function scratchMod(n, modulus) {
  // TurboWarp's mod block: JavaScript's exact truncated remainder, then one
  // addition when floored division needs the opposite sign. The final addition
  // is intentionally not replaced by a more accurate reconstruction: its rounding
  // is part of the observable result.
  const result = n % modulus;
  return result / modulus < 0 ? result + modulus : result;
}
function mathop(op, n) {
  switch (String(op).toLowerCase()) {
    case 'abs': return Math.abs(n);
    case 'floor': return Math.floor(n);
    case 'ceiling': return Math.ceil(n);
    case 'sqrt': return Math.sqrt(n);
    case 'sin': return scratchRound(Math.sin(n * Math.PI / 180) * 1e10) / 1e10;
    case 'cos': return scratchRound(Math.cos(n * Math.PI / 180) * 1e10) / 1e10;
    case 'tan': {
      const angle = n % 360;
      if (angle === -270 || angle === 90) return Infinity;
      if (angle === -90 || angle === 270) return -Infinity;
      return scratchRound(Math.tan(Math.PI * angle / 180) * 1e10) / 1e10;
    }
    case 'asin': return Math.asin(n) * 180 / Math.PI;
    case 'acos': return Math.acos(n) * 180 / Math.PI;
    case 'atan': return Math.atan(n) * 180 / Math.PI;
    case 'ln': return Math.log(n);
    case 'log': return Math.log(n) / 2.302585092994046;
    case 'e ^': return Math.exp(n);
    case '10 ^': return Math.pow(10, n);
    default: fail();
  }
}

function costumeAndSoundNames(project) {
  const names = new Set();
  for (const target of project?.targets || []) {
    for (const item of [...(target?.costumes || []), ...(target?.sounds || [])]) names.add(String(item?.name ?? ''));
  }
  return names;
}

function canonicalCompilerNumber(constant, num) {
  if (num.toString() !== constant) return false;
  if (!Number.isFinite(num)) return true;
  if (/[eE]/.test(constant)) return !constant.includes('E') && Math.abs(num) < 0.000001;
  return Math.abs(num) < 9007199254740992;
}
function constantValue(raw, preserveStrings, names) {
  if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
  const constant = String(raw);
  const num = Number(constant);
  const preserve = preserveStrings && names.has(constant);
  if (!Number.isNaN(num) && (constant.trim() !== '' || constant.includes('\t'))) {
    if (!preserve && canonicalCompilerNumber(constant, num)) return num;
    return constant;
  }
  return constant;
}
function literalInputValue(lit, preserveStrings, names) {
  if (!Array.isArray(lit)) return lit;
  const kind = lit[0], value = lit[1];
  if (kind === 9) {
    if (typeof value === 'string' && value.startsWith('#')) return value;
    const n = Number(value);
    return Number.isNaN(n) ? 0 : n;
  }
  if (kind === 11) return String(value);
  return constantValue(value, preserveStrings, names);
}

function bump(ctx, amount = 1) {
  ctx.work += amount;
  ctx.budget.used += amount;
  if (ctx.work > MAX_WORK || ctx.budget.used > ctx.maxTotalWork) fail();
}
function evalInput(ctx, input, preserveStrings = false) {
  bump(ctx);
  if (!Array.isArray(input)) return 0;
  const direct = input[1];
  if (typeof direct === 'string') {
    if (!ctx.target.blocks?.[direct]) return 0;
    return evalBlock(ctx, direct);
  }
  if (Array.isArray(direct)) {
    if (direct[0] === 12) {
      const ref = resolveVariable(ctx.project, ctx.target, [direct[1], direct[2] ?? null]);
      if (!ctx.env.has(ref.key)) fail();
      return ctx.env.get(ref.key);
    }
    if (direct[0] === 13) fail();
    return literalInputValue(direct, preserveStrings, ctx.names);
  }
  if (typeof direct === 'number' || typeof direct === 'boolean') return direct;
  const shadow = input[2];
  if (Array.isArray(shadow)) return literalInputValue(shadow, preserveStrings, ctx.names);
  return 0;
}

function evalBlock(ctx, id) {
  const block = ctx.target.blocks?.[id];
  if (!block) fail();
  bump(ctx);
  const input = name => evalInput(ctx, blockInput(block, name));
  const field = name => fieldValue(block.fields?.[name]);
  switch (block.opcode) {
    case 'operator_add': return toNumber(input('NUM1')) + toNumber(input('NUM2'));
    case 'operator_subtract': return toNumber(input('NUM1')) - toNumber(input('NUM2'));
    case 'operator_multiply': return toNumber(input('NUM1')) * toNumber(input('NUM2'));
    case 'operator_divide': return toNumber(input('NUM1')) / toNumber(input('NUM2'));
    case 'operator_mod': return scratchMod(toNumber(input('NUM1')), toNumber(input('NUM2')));
    case 'operator_random': fail();
    case 'operator_round': {
      const n = toNumber(input('NUM'));
      return scratchRound(n);
    }
    case 'operator_mathop': return mathop(field('OPERATOR'), toNumber(input('NUM')));
    case 'operator_lt': return compare(ctx, input('OPERAND1'), input('OPERAND2')) < 0;
    case 'operator_gt': return compare(ctx, input('OPERAND1'), input('OPERAND2')) > 0;
    case 'operator_equals': return compare(ctx, input('OPERAND1'), input('OPERAND2')) === 0;
    case 'operator_and': return toBoolean(input('OPERAND1')) && toBoolean(input('OPERAND2'));
    case 'operator_or': return toBoolean(input('OPERAND1')) || toBoolean(input('OPERAND2'));
    case 'operator_not': return !toBoolean(input('OPERAND'));
    case 'operator_join': {
      const a = toStringValue(input('STRING1')), b = toStringValue(input('STRING2'));
      bump(ctx, a.length + b.length);
      return a + b;
    }
    case 'operator_letter_of': {
      const str = toStringValue(input('STRING'));
      const letter = toNumber(input('LETTER'));
      // Unless the compiler can prove an integer index, TurboWarp casts it with
      // int32 truncation. Small exact integers are the same on both paths; for
      // fractional, huge, infinite and NaN indexes stay conservative.
      if (!Number.isFinite(letter) || !Number.isInteger(letter) || Math.abs(letter) >= 2147483648) fail();
      const index = letter - 1;
      if (index < 0 || index >= str.length) return '';
      return str.charAt(index);
    }
    case 'operator_length': return toStringValue(input('STRING')).length;
    case 'operator_contains': return containsFolded(ctx, toStringValue(input('STRING1')), toStringValue(input('STRING2')));
    case 'data_variable': {
      const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
      if (!ctx.env.has(ref.key)) fail();
      return ctx.env.get(ref.key);
    }
    default: fail();
  }
}

function writeVariable(ctx, block, value) {
  const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
  if (isCloudVariable(ref.entry)) fail();
  if (ref.missing) fail();
  ctx.env.set(ref.key, value);
  if (!ctx.writes.has(ref.key)) ctx.writeOrder.push(ref);
  ctx.writes.set(ref.key, ref);
}

function execBlock(ctx, id, depth) {
  const block = ctx.target.blocks?.[id];
  if (!block) fail();
  bump(ctx);
  const input = name => evalInput(ctx, blockInput(block, name));
  const sub = name => inputBlockId(blockInput(block, name));
  switch (block.opcode) {
    case 'data_setvariableto': {
      const value = evalInput(ctx, blockInput(block, 'VALUE'), true);
      writeVariable(ctx, block, value);
      return;
    }
    case 'data_changevariableby': {
      const delta = evalInput(ctx, blockInput(block, 'VALUE'));
      const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
      if (isCloudVariable(ref.entry) || ref.missing || !ctx.env.has(ref.key)) fail();
      writeVariable(ctx, block, toNumber(ctx.env.get(ref.key)) + toNumber(delta));
      return;
    }
    case 'control_if': {
      if (toBoolean(evalInput(ctx, blockInput(block, 'CONDITION')))) execStack(ctx, sub('SUBSTACK'), depth);
      return;
    }
    case 'control_if_else': {
      const yes = toBoolean(evalInput(ctx, blockInput(block, 'CONDITION')));
      execStack(ctx, sub(yes ? 'SUBSTACK' : 'SUBSTACK2'), depth);
      return;
    }
    case 'control_repeat': {
      let count = evalInput(ctx, blockInput(block, 'TIMES'));
      count = toNumber(count);
      const body = sub('SUBSTACK');
      for (let i = count; i >= 0.5; i--) {
        bumpIteration(ctx);
        execStack(ctx, body, depth + 1);
      }
      return;
    }
    case 'control_repeat_until': {
      const cond = blockInput(block, 'CONDITION');
      const body = sub('SUBSTACK');
      for (;;) {
        bumpIteration(ctx);
        if (toBoolean(evalInput(ctx, cond))) break;
        execStack(ctx, body, depth + 1);
      }
      return;
    }
    case 'control_while': fail();
    case 'control_forever': fail();
    case 'control_for_each': fail();
    case 'control_wait': case 'control_wait_until': case 'control_stop': case 'control_create_clone_of': case 'control_delete_this_clone': case 'control_start_as_clone': fail();
    default: fail();
  }
}
function bumpIteration(ctx) {
  ctx.iterations++;
  if (ctx.iterations > MAX_ITERATIONS) fail();
  bump(ctx);
}
function execStack(ctx, head, depth) {
  if (!head) return;
  if (depth > MAX_DEPTH) fail();
  const blocks = ctx.target.blocks || {};
  let id = head;
  const seen = new Set();
  while (id) {
    if (seen.has(id)) fail();
    seen.add(id);
    const block = blocks[id];
    if (!block) fail();
    execBlock(ctx, id, depth);
    id = block.next;
  }
}

function tryFoldLoop(ctx, block, env) {
  const local = cloneEnv(env);
  const run = {
    project: ctx.project,
    target: ctx.target,
    names: ctx.names,
    env: local,
    writes: new Map(),
    writeOrder: [],
    work: 0,
    iterations: 0,
    budget: ctx.budget,
    maxTotalWork: ctx.maxTotalWork,
  };
  execBlock(run, ctx.loopId, 0);
  return { env: local, writes: run.writes, writeOrder: run.writeOrder, iterations: run.iterations, work: run.work };
}


// Runtime-checked closed forms. Unlike the constant evaluator above, this pass
// does not need to know the initial value or trip count when the project is
// compiled. It recognizes the linear recurrence
//   repeat n: x += d
// where n and d are loop-invariant pure expressions. The generated guard is
// deliberately much narrower than the mathematical limit: n and d must be
// exact integers no larger than 2^26 and x an exact integer no larger than
// 2^52. The product is then an exact binary64 integer no larger than 2^52,
// and the endpoint addition is exact because its magnitude is at most 2^53.
// Since the recurrence is monotone, every intermediate value is between the
// two endpoints and is therefore also an exact binary64 integer. Anything
// outside that box runs the original loop unchanged.
const CLOSED_COUNT_LIMIT = 67108864; // 2^26
const CLOSED_STATE_LIMIT = 4503599627370496; // 2^52

function deepCopyJSON(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}
function cloneBlockTree(ctx, id, parent, seen = new Set()) {
  const source = ctx.target.blocks?.[id];
  if (!source || seen.has(id)) return null;
  seen.add(id);
  const copyId = uniqueId(ctx.target, ctx.state, 'c');
  const copy = {
    opcode: source.opcode, next: null, parent,
    inputs: {}, fields: deepCopyJSON(source.fields || {}),
    shadow: !!source.shadow, topLevel: false,
  };
  if (source.mutation) copy.mutation = deepCopyJSON(source.mutation);
  ctx.target.blocks[copyId] = copy;
  for (const [name, input] of Object.entries(source.inputs || {})) copy.inputs[name] = cloneInputTree(ctx, input, copyId, seen);
  return copyId;
}
function cloneInputTree(ctx, input, parent, seen = new Set()) {
  if (!Array.isArray(input)) return deepCopyJSON(input);
  const copy = deepCopyJSON(input);
  if (typeof copy?.[1] === 'string' && ctx.target.blocks?.[copy[1]]) {
    copy[1] = cloneBlockTree(ctx, copy[1], parent, seen);
  }
  return copy;
}
function cloneExpressionInput(ctx, input) {
  return cloneInputTree(ctx, input, null, new Set());
}
function reporterRef(input) {
  return Array.isArray(input) && typeof input[1] === 'string' ? input[1] : null;
}
function booleanInput(input) {
  const id = reporterRef(input);
  return id ? [2, id] : input;
}
function makeExpression(ctx, opcode, inputs = {}, fields = {}) {
  const id = makeBlock(ctx, opcode, inputs, fields, null);
  return [3, id, [10, '']];
}
function makeVariableExpression(ctx, ref) {
  return makeExpression(ctx, 'data_variable', {}, { VARIABLE: [ref.name, ref.id] });
}
function makeNumberExpression(ctx, value) {
  return [1, [4, String(value)]];
}
function makeRound(ctx, input) {
  return makeExpression(ctx, 'operator_round', { NUM: input });
}
function makeAbs(ctx, input) {
  return makeExpression(ctx, 'operator_mathop', { NUM: input }, { OPERATOR: ['abs', null] });
}
function makeCompare(ctx, opcode, left, right) {
  return makeExpression(ctx, opcode, { OPERAND1: left, OPERAND2: right });
}
function makeNot(ctx, input) {
  return makeExpression(ctx, 'operator_not', { OPERAND: booleanInput(input) });
}
function makeAnd(ctx, left, right) {
  return makeExpression(ctx, 'operator_and', { OPERAND1: booleanInput(left), OPERAND2: booleanInput(right) });
}
function makeAtLeast(ctx, input, minimum) {
  return makeNot(ctx, makeCompare(ctx, 'operator_lt', input, makeNumberExpression(ctx, minimum)));
}
function makeAtMost(ctx, input, maximum) {
  return makeNot(ctx, makeCompare(ctx, 'operator_lt', makeNumberExpression(ctx, maximum), input));
}
function makeExactIntegerCheck(ctx, cloneInput) {
  return makeCompare(ctx, 'operator_equals', makeRound(ctx, cloneInput()), cloneInput());
}
function combineGuards(ctx, parts) {
  let combined = parts[0];
  for (const part of parts.slice(1)) combined = makeAnd(ctx, combined, part);
  return combined;
}

function resolveInputVariable(ctx, input) {
  if (!Array.isArray(input)) return null;
  const direct = input[1];
  if (Array.isArray(direct) && direct[0] === 12) return resolveVariable(ctx.project, ctx.target, [direct[1], direct[2] ?? null]);
  if (typeof direct !== 'string') return null;
  const block = ctx.target.blocks?.[direct];
  if (block?.opcode !== 'data_variable') return null;
  return resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
}

const CLOSED_PURE_OPS = new Set([
  'operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide', 'operator_mod',
  'operator_round', 'operator_mathop', 'operator_lt', 'operator_gt', 'operator_equals',
  'operator_and', 'operator_or', 'operator_not', 'operator_join', 'operator_letter_of',
  'operator_length', 'operator_contains',
]);
function pureRuntimeInput(ctx, input, blockedKey, seen = new Set()) {
  if (!Array.isArray(input)) return true;
  const direct = input[1];
  if (Array.isArray(direct)) {
    if (direct[0] === 13) return false;
    if (direct[0] === 12) {
      const ref = resolveVariable(ctx.project, ctx.target, [direct[1], direct[2] ?? null]);
      return !ref.missing && !isCloudVariable(ref.entry) && ref.key !== blockedKey;
    }
    return true;
  }
  if (typeof direct !== 'string') return true;
  const block = ctx.target.blocks?.[direct];
  if (!block) return true; // A missing reporter compiles as constant zero.
  if (seen.has(direct)) return false;
  seen.add(direct);
  if (block.opcode === 'data_variable') {
    const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
    return !ref.missing && !isCloudVariable(ref.entry) && ref.key !== blockedKey;
  }
  if (block.opcode === 'argument_reporter_string_number' || block.opcode === 'argument_reporter_boolean') return true;
  if (!CLOSED_PURE_OPS.has(block.opcode)) return false;
  for (const child of Object.values(block.inputs || {})) if (!pureRuntimeInput(ctx, child, blockedKey, seen)) return false;
  return true;
}

function inputIsVariable(ctx, input, key) {
  const ref = resolveInputVariable(ctx, input);
  return !!ref && !ref.missing && ref.key === key;
}
function incrementPattern(ctx, loop) {
  const bodyId = inputBlockId(blockInput(loop, 'SUBSTACK'));
  const body = bodyId && ctx.target.blocks?.[bodyId];
  if (!body || body.next) return null;
  if (body.opcode !== 'data_changevariableby' && body.opcode !== 'data_setvariableto') return null;
  const ref = resolveVariable(ctx.project, ctx.target, body.fields?.VARIABLE);
  if (ref.missing || isCloudVariable(ref.entry)) return null;
  const valueInput = blockInput(body, 'VALUE');
  let deltaInput = valueInput;
  let subtract = false;
  if (body.opcode === 'data_setvariableto') {
    if (!Array.isArray(valueInput) || typeof valueInput[1] !== 'string') return null;
    const expression = ctx.target.blocks?.[valueInput[1]];
    if (!expression || (expression.opcode !== 'operator_add' && expression.opcode !== 'operator_subtract')) return null;
    const left = blockInput(expression, 'NUM1');
    const right = blockInput(expression, 'NUM2');
    const leftIsX = inputIsVariable(ctx, left, ref.key);
    const rightIsX = inputIsVariable(ctx, right, ref.key);
    if (expression.opcode === 'operator_add') {
      if (leftIsX === rightIsX) return null;
      deltaInput = rightIsX ? left : right;
    } else {
      if (!leftIsX || rightIsX) return null;
      deltaInput = right;
      subtract = true;
    }
  }
  const timesInput = blockInput(loop, 'TIMES');
  if (!pureRuntimeInput(ctx, timesInput, null) || !pureRuntimeInput(ctx, deltaInput, ref.key)) return null;
  return { ref, timesInput, deltaInput, subtract };
}

function tryClosedFormRewrite(ctx, loop, loopId) {
  const pattern = incrementPattern(ctx, loop);
  if (!pattern) return null;
  const count = () => cloneExpressionInput(ctx, pattern.timesInput);
  const delta = () => cloneExpressionInput(ctx, pattern.deltaInput);
  const state = () => makeVariableExpression(ctx, pattern.ref);

  const guard = combineGuards(ctx, [
    makeExactIntegerCheck(ctx, count),
    makeExactIntegerCheck(ctx, delta),
    makeExactIntegerCheck(ctx, state),
    makeAtLeast(ctx, count(), 1),
    makeAtMost(ctx, makeAbs(ctx, count()), CLOSED_COUNT_LIMIT),
    makeAtMost(ctx, makeAbs(ctx, delta()), CLOSED_COUNT_LIMIT),
    makeAtMost(ctx, makeAbs(ctx, state()), CLOSED_STATE_LIMIT),
  ]);

  const product = makeExpression(ctx, 'operator_multiply', { NUM1: count(), NUM2: delta() });
  const finalValue = makeExpression(ctx, pattern.subtract ? 'operator_subtract' : 'operator_add', { NUM1: state(), NUM2: product });
  const setId = makeBlock(ctx, 'data_setvariableto', { VALUE: finalValue }, { VARIABLE: [pattern.ref.name, pattern.ref.id] }, null);
  const ifId = makeBlock(ctx, 'control_if_else', {
    CONDITION: booleanInput(guard),
    SUBSTACK: [2, setId],
    SUBSTACK2: [2, loopId],
  }, {}, null);
  ctx.target.blocks[setId].parent = ifId;
  ctx.target.blocks[loopId].parent = ifId;
  return ifId;
}

function uniqueId(target, state, prefix) {
  let id;
  do id = `fwf${prefix}${state.nextId++}`;
  while (target.blocks?.[id]);
  return id;
}
function makeBlock(ctx, opcode, inputs = {}, fields = {}, parent = null) {
  const id = uniqueId(ctx.target, ctx.state, 'b');
  ctx.target.blocks[id] = { opcode, next: null, parent, inputs, fields, shadow: false, topLevel: false };
  return id;
}
function numberInput(v) {
  return [1, [4, String(v)]];
}
function reporterInput(ctx, value, parent) {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && !Object.is(value, -0) && canonicalCompilerNumber(String(value), value)) return numberInput(value);
    if (Number.isNaN(value)) {
      const id = makeBlock(ctx, 'operator_divide', {
        NUM1: [1, [4, '0']],
        NUM2: [1, [4, '0']],
      }, {}, parent);
      return [3, id, [10, '']];
    }
    const id = makeBlock(ctx, 'operator_multiply', {
      NUM1: [1, [10, '1']],
      NUM2: [1, [10, String(value)]],
    }, {}, parent);
    return [3, id, [10, '']];
  }
  if (typeof value === 'boolean') {
    const id = makeBlock(ctx, 'operator_equals', {
      OPERAND1: [1, [4, value ? '1' : '0']],
      OPERAND2: [1, [4, '1']],
    }, {}, parent);
    return [2, id];
  }
  // A join with the empty string keeps a string typed as a string even when its
  // text is the canonical spelling of a number.
  const id = makeBlock(ctx, 'operator_join', {
    STRING1: [1, [10, String(value)]],
    STRING2: [1, [10, '']],
  }, {}, parent);
  return [3, id, [10, '']];
}
function materializeWrites(ctx, result) {
  if (!result.writeOrder.length) return null;
  const ids = [];
  for (const ref of result.writeOrder) {
    const value = result.env.get(ref.key);
    const id = uniqueId(ctx.target, ctx.state, 's');
    ctx.target.blocks[id] = {
      opcode: 'data_setvariableto', next: null, parent: null,
      inputs: {}, fields: { VARIABLE: [ref.name, ref.id] }, shadow: false, topLevel: false,
    };
    ctx.target.blocks[id].inputs.VALUE = reporterInput(ctx, value, id);
    ids.push(id);
  }
  for (let i = 0; i < ids.length - 1; i++) {
    ctx.target.blocks[ids[i]].next = ids[i + 1];
    ctx.target.blocks[ids[i + 1]].parent = ids[i];
  }
  ctx.stats.assignments += ids.length;
  return ids[0];
}

function initialVariableEnv(project, target) {
  const env = new Map();
  const stage = findStage(project, target);
  for (const scope of target === stage ? [stage] : [target, stage]) {
    for (const [id, entry] of scalarEntries(scope)) {
      if (!Array.isArray(entry) || isCloudVariable(entry)) continue;
      env.set(`${scope === stage ? 's' : 't'}:${id}`, entry[1]);
    }
  }
  return env;
}

function warpDefinitions(target) {
  const out = [];
  const seen = new Set();
  for (const [id, block] of Object.entries(target?.blocks || {})) {
    if (block?.opcode !== 'procedures_definition') continue;
    const protoId = inputBlockId(blockInput(block, 'custom_block'));
    const proto = target.blocks?.[protoId];
    if (!proto || proto.opcode !== 'procedures_prototype') continue;
    const code = proto.mutation?.proccode;
    if (!code || seen.has(code)) continue;
    seen.add(code);
    if (mutationFlag(proto.mutation?.warp)) out.push(id);
  }
  return out;
}

// Commands in this set cannot write a scalar variable. They may have visible
// side effects, but inside a warp call those side effects do not invalidate the
// scalar values already proven on this linear path. Procedure calls, clones,
// broadcasts, waits and unknown/extension commands remain conservative.
function keepsScalarKnowledge(opcode) {
  if (opcode === 'motion_glidesecstoxy' || opcode === 'motion_glideto' ||
    opcode === 'looks_sayforsecs' || opcode === 'looks_thinkforsecs' ||
    opcode === 'sound_playuntildone' || opcode === 'sensing_askandwait') return false;
  return opcode.startsWith('motion_') || opcode.startsWith('looks_') || opcode.startsWith('sound_') || opcode.startsWith('sensing_') || opcode.startsWith('pen_') ||
    opcode === 'data_addtolist' || opcode === 'data_deleteoflist' || opcode === 'data_deletealloflist' ||
    opcode === 'data_insertatlist' || opcode === 'data_replaceitemoflist' ||
    opcode === 'data_showvariable' || opcode === 'data_hidevariable' ||
    opcode === 'data_showlist' || opcode === 'data_hidelist';
}
function invalidateAfterStatement(block, env) {
  if (!block) return clearEnv(env);
  if (keepsScalarKnowledge(block.opcode)) return;
  clearEnv(env);
}

function processLoopBranches(ctx, block) {
  for (const name of ['SUBSTACK', 'SUBSTACK2']) {
    const inp = blockInput(block, name);
    const head = inputBlockId(inp);
    if (!head || !ctx.target.blocks?.[head]) continue;
    // A skipped loop body can run many times. Knowledge from before the first
    // iteration is not valid at the start of later iterations, so scan it with
    // no inherited scalar state; assignments inside the body still propagate.
    const processed = processStack(ctx, head, new Map());
    setInputBlock(inp, processed);
  }
}

function processBranches(ctx, block, env) {
  for (const name of ['SUBSTACK', 'SUBSTACK2']) {
    const inp = blockInput(block, name);
    const head = inputBlockId(inp);
    if (!head || !ctx.target.blocks?.[head]) continue;
    const child = cloneEnv(env);
    const processed = processStack(ctx, head, child);
    setInputBlock(inp, processed);
  }
}

function processStack(ctx, head, env) {
  const blocks = ctx.target.blocks || {};
  let newHead = null;
  let previous = null;
  const append = id => {
    if (!id) return;
    if (!newHead) newHead = id;
    if (previous) blocks[previous].next = id;
    let tail = id;
    const seen = new Set();
    while (blocks[tail]?.next && !seen.has(tail) && blocks[tail].next !== ctx.currentLoopId) {
      seen.add(tail);
      tail = blocks[tail].next;
      if (seen.size > 100000) break;
    }
    // For rewritten segments the tail already has next=null. For original blocks
    // detach the tail from the old remainder before appending the next new item.
    previous = tail;
  };
  for (let id = head; id;) {
    const block = blocks[id];
    if (!block) break;
    const next = block.next;
    let replacement = id;
    block.next = null;
    if (block.opcode === 'control_repeat' || block.opcode === 'control_repeat_until') {
      ctx.stats.candidates++;
      ctx.currentLoopId = id;
      ctx.loopId = id;
      let folded = null;
      try {
        folded = tryFoldLoop(ctx, block, env);
      } catch (e) {
        if (!isFail(e)) throw e;
      }
      ctx.currentLoopId = null;
      if (folded) {
        replacement = materializeWrites(ctx, folded);
        replaceEnv(env, folded.env);
        ctx.stats.folded++;
        ctx.stats.iterations += folded.iterations;
      } else {
        const closedForm = block.opcode === 'control_repeat' ? tryClosedFormRewrite(ctx, block, id) : null;
        if (closedForm) {
          replacement = closedForm;
          ctx.stats.closedForms++;
        } else {
          ctx.stats.skipped++;
          processLoopBranches(ctx, block);
        }
        clearEnv(env);
      }
    } else if (block.opcode === 'control_if' || block.opcode === 'control_if_else') {
      processBranches(ctx, block, env);
      // Branch knowledge is not merged yet; nested constant loops have already
      // been rewritten with a copy of the incoming state.
      clearEnv(env);
    } else if (block.opcode === 'data_setvariableto') {
      try {
        const value = evalInput({ ...ctx, env, work: 0, iterations: 0 }, blockInput(block, 'VALUE'), true);
        const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
        if (!ref.missing && !isCloudVariable(ref.entry)) env.set(ref.key, value);
        else clearEnv(env);
      } catch (_) {
        clearEnv(env);
      }
    } else if (block.opcode === 'data_changevariableby') {
      try {
        const ref = resolveVariable(ctx.project, ctx.target, block.fields?.VARIABLE);
        if (ref.missing || isCloudVariable(ref.entry) || !env.has(ref.key)) fail();
        const delta = evalInput({ ...ctx, env, work: 0, iterations: 0 }, blockInput(block, 'VALUE'));
        env.set(ref.key, toNumber(env.get(ref.key)) + toNumber(delta));
      } catch (_) {
        clearEnv(env);
      }
    } else if (block.opcode === 'control_forever' || block.opcode === 'control_while' || block.opcode === 'control_for_each') {
      processLoopBranches(ctx, block);
      clearEnv(env);
    } else {
      invalidateAfterStatement(block, env);
    }
    if (replacement) {
      append(replacement);
    }
    id = next;
  }
  if (previous) blocks[previous].next = null;
  return newHead;
}

function processWarpDefinition(ctx, defId) {
  const def = ctx.target.blocks?.[defId];
  const first = def?.next;
  if (!first) return;
  // Variables can be changed before the warp procedure is called. Treat initial
  // project values as unknown rather than compile-time state.
  const env = new Map();
  def.next = processStack(ctx, first, env);
  const firstAfter = def.next;
  if (firstAfter) ctx.target.blocks[firstAfter].parent = defId;
}

export function foldProjectData(project, options = {}) {
  const stats = foldStats();
  if (!project || !Array.isArray(project.targets)) return { project, changed: false, stats };
  const names = costumeAndSoundNames(project);
  const state = { nextId: 0 };
  const budget = { used: 0 };
  const maxTotalWork = options.maxTotalWork ?? 2000000;
  for (const target of project.targets) {
    if (!target || !target.blocks) continue;
    for (const defId of warpDefinitions(target)) {
      processWarpDefinition({ project, target, names, stats, state, budget, maxTotalWork }, defId);
    }
  }
  return { project, changed: stats.folded > 0 || stats.closedForms > 0, stats };
}


// Byte-level JSON scanner used to avoid constructing every large initial list when
// only the much smaller block graph needs to be inspected. JSON's structural
// characters are ASCII and never occur inside UTF-8 continuation bytes, so the raw
// input can be scanned without decoding the whole project first.
const jsonUtf8 = new TextDecoder();
function decodeBytes(bytes, start, end) {
  return jsonUtf8.decode(bytes.subarray(start, end));
}
function skipSpaceBytes(bytes, i) {
  while (i < bytes.length && bytes[i] <= 32) i++;
  return i;
}
function skipStringBytes(bytes, i) {
  if (bytes[i] !== 34) throw new Error('expected JSON string');
  i++;
  while (i < bytes.length) {
    const code = bytes[i];
    if (code === 34) return i + 1;
    if (code === 92) i += 2;
    else i++;
  }
  throw new Error('unterminated JSON string');
}
function skipCompositeBytes(bytes, i) {
  let depth = 0;
  while (i < bytes.length) {
    const code = bytes[i];
    if (code === 34) {
      i = skipStringBytes(bytes, i);
      continue;
    }
    if (code === 123 || code === 91) depth++;
    else if (code === 125 || code === 93) {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) throw new Error('unbalanced JSON value');
    }
    i++;
  }
  throw new Error('unterminated JSON value');
}
function skipValueBytes(bytes, i) {
  i = skipSpaceBytes(bytes, i);
  const first = bytes[i];
  if (first === 34) return skipStringBytes(bytes, i);
  if (first === 123 || first === 91) return skipCompositeBytes(bytes, i);
  const start = i;
  while (i < bytes.length) {
    const code = bytes[i];
    if (code <= 32 || code === 44 || code === 93 || code === 125) break;
    i++;
  }
  if (i === start) throw new Error('expected JSON value');
  return i;
}
function objectFieldsBytes(bytes, start) {
  const fields = new Map();
  let i = skipSpaceBytes(bytes, start);
  if (bytes[i] !== 123) throw new Error('expected JSON object');
  i++;
  for (;;) {
    i = skipSpaceBytes(bytes, i);
    if (bytes[i] === 125) return [fields, i + 1];
    const keyEnd = skipStringBytes(bytes, i);
    const key = JSON.parse(decodeBytes(bytes, i, keyEnd));
    i = skipSpaceBytes(bytes, keyEnd);
    if (bytes[i] !== 58) throw new Error('expected object colon');
    const valueStart = skipSpaceBytes(bytes, i + 1);
    const valueEnd = skipValueBytes(bytes, valueStart);
    fields.set(key, [valueStart, valueEnd]);
    i = skipSpaceBytes(bytes, valueEnd);
    if (bytes[i] === 44) {
      i++;
      continue;
    }
    if (bytes[i] === 125) return [fields, i + 1];
    throw new Error('expected object separator');
  }
}
function findObjectFieldBytes(bytes, start, wanted) {
  let i = skipSpaceBytes(bytes, start);
  if (bytes[i] !== 123) throw new Error('expected JSON object');
  i++;
  for (;;) {
    i = skipSpaceBytes(bytes, i);
    if (bytes[i] === 125) return null;
    const keyEnd = skipStringBytes(bytes, i);
    const key = JSON.parse(decodeBytes(bytes, i, keyEnd));
    i = skipSpaceBytes(bytes, keyEnd);
    if (bytes[i] !== 58) throw new Error('expected object colon');
    const valueStart = skipSpaceBytes(bytes, i + 1);
    if (key === wanted) return [valueStart, valueStart];
    i = skipSpaceBytes(bytes, skipValueBytes(bytes, valueStart));
    if (bytes[i] === 44) {
      i++;
      continue;
    }
    if (bytes[i] === 125) return null;
    throw new Error('expected object separator');
  }
}
function targetObjectsBytes(bytes, start) {
  const values = [];
  let i = skipSpaceBytes(bytes, start);
  if (bytes[i] !== 91) throw new Error('expected JSON array');
  i++;
  for (;;) {
    i = skipSpaceBytes(bytes, i);
    if (bytes[i] === 93) return values;
    const [fields, end] = objectFieldsBytes(bytes, i);
    values.push({ start: i, end, fields });
    i = skipSpaceBytes(bytes, end);
    if (bytes[i] === 44) {
      i++;
      continue;
    }
    if (bytes[i] === 93) return values;
    throw new Error('expected array separator');
  }
}
function parseByteSlice(bytes, range, fallback) {
  if (!range) return fallback;
  return JSON.parse(decodeBytes(bytes, range[0], range[1]));
}

// Fast path for large projects: scan the target shells, parse only variables,
// assets metadata and block graphs, and splice rewritten block objects back into
// the original bytes. Large initial list values are scanned but never materialized.
function foldProjectBytesScanned(input, options) {
  const rootStart = skipSpaceBytes(input, 0);
  const targetsRange = findObjectFieldBytes(input, rootStart, 'targets');
  if (!targetsRange) throw new Error('project has no targets');
  const targetObjects = targetObjectsBytes(input, targetsRange[0]);
  const targets = [];
  const blocksRanges = [];
  for (const { fields } of targetObjects) {
    const blocksRange = fields.get('blocks');
    const target = {
      isStage: parseByteSlice(input, fields.get('isStage'), false),
      name: parseByteSlice(input, fields.get('name'), ''),
      variables: parseByteSlice(input, fields.get('variables'), {}),
      lists: {},
      broadcasts: {},
      blocks: blocksRange ? JSON.parse(decodeBytes(input, blocksRange[0], blocksRange[1])) : {},
      costumes: parseByteSlice(input, fields.get('costumes'), []),
      sounds: parseByteSlice(input, fields.get('sounds'), []),
    };
    blocksRanges[targets.length] = blocksRange;
    targets.push(target);
  }
  const project = { targets, monitors: [], extensions: [] };
  const result = foldProjectData(project, options);
  if (!result.changed) return { bytes: input, project, changed: false, stats: result.stats };
  const replacements = [];
  for (let i = 0; i < targets.length; i++) {
    const range = blocksRanges[i];
    if (!range) continue;
    replacements.push([range[0], range[1], new TextEncoder().encode(JSON.stringify(targets[i].blocks))]);
  }
  replacements.sort((a, b) => a[0] - b[0]);
  let length = input.length;
  for (const [start, end, replacement] of replacements) length += replacement.length - (end - start);
  const output = new Uint8Array(length);
  let sourceAt = 0, outputAt = 0;
  for (const [start, end, replacement] of replacements) {
    output.set(input.subarray(sourceAt, start), outputAt);
    outputAt += start - sourceAt;
    output.set(replacement, outputAt);
    outputAt += replacement.length;
    sourceAt = end;
  }
  output.set(input.subarray(sourceAt), outputAt);
  return { bytes: output, project, changed: true, stats: result.stats };
}

export function foldProjectBytes(bytes, options = {}) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    try {
      return foldProjectBytesScanned(input, options);
    } catch (scanError) {
      // Hand-written or damaged JSON can differ from the shape the scanner expects.
      // The ordinary parser path is both a correctness fallback and the strict error path.
      const text = new TextDecoder().decode(input);
      const project = JSON.parse(text);
      const result = foldProjectData(project, options);
      if (!result.changed) return { bytes: input, project, changed: false, stats: result.stats };
      return { bytes: new TextEncoder().encode(JSON.stringify(result.project)), project: result.project, changed: true, stats: result.stats };
    }
  } catch (e) {
    if (options.strict) throw e;
    return { bytes: input, project: null, changed: false, stats: foldStats(), error: e };
  }
}
