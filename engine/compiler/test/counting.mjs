// 始まりの値も回数も分からない数え上げの作品を乱数で作り、本家のインタープリターと比べる。
// 入口で整数だと確かめてi32で数える版(cache.bloodのguess_integers)と、そうでない値のための版の両方を通す。
export function genCounting(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'n' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), X = (o, i, g) => [3, B(o, i, g), [10, '']], num = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']], arg = n => X('argument_reporter_string_number', {}, { VALUE: [n, null] });
  const two = (o, a, b) => X('operator_' + o, { NUM1: a, NUM2: b });
  const index = ['i', 'j'], steps = Object.fromEntries(index.map(n => [n, pick([1, 1, 1, -1, 2, 3, -2, 600, 0.5, 0])]));
  const place = () => pick([() => v('i'), () => v('i'), () => v('j'), () => two('add', v('i'), num(pick([1, 2, -1, 0.5]))), () => two('subtract', v('j'), num(1)), () => two('add', v('i'), v('base')), () => two('subtract', v('i'), v('j'))])();
  const item = () => X('data_itemoflist', { INDEX: place() }, f('LIST', pick(['L', 'L', 'M'])));
  const E = d => pick([item, item, () => v(pick(['i', 'j', 'a', 'base'])), () => num(pick([1, 2, 0.5, '', '3'])), ...(d > 0 ? [() => two(pick(['add', 'subtract', 'multiply', 'divide', 'mod']), E(d - 1), E(d - 1)), () => X('operator_join', { STRING1: E(d - 1), STRING2: E(d - 1) })] : [])])();
  const cond = () => [2, B('operator_' + pick(['lt', 'gt', 'equals']), { OPERAND1: E(1), OPERAND2: E(0) })];
  const step = n => B('data_changevariableby', { VALUE: rnd() < 0.9 ? num(steps[n]) : num(pick([1, 700, 'x', 0.25])) }, f('VARIABLE', n));
  const S = d => pick([() => B('data_setvariableto', { VALUE: E(1) }, f('VARIABLE', 'a')), () => B('data_changevariableby', { VALUE: E(1) }, f('VARIABLE', 'a')), () => B('data_addtolist', { ITEM: E(1) }, f('LIST', 'out')),
    () => B('data_replaceitemoflist', { INDEX: place(), ITEM: E(1) }, f('LIST', pick(['L', 'M']))), () => step(pick(index)),
    ...(d > 0 ? [() => B('control_if', { CONDITION: cond(), SUBSTACK: [2, body(d - 1)] }), () => B('control_if_else', { CONDITION: cond(), SUBSTACK: [2, body(d - 1)], SUBSTACK2: [2, body(d - 1)] }), () => B('control_repeat', { TIMES: pick([() => arg('T'), () => num(ri(6))])(), SUBSTACK: [2, body(d - 1)] })] : []),
    ...(rnd() < 0.05 ? [() => B('control_stop', {}, { STOP_OPTION: ['this script', null] }, { mutation: { tagName: 'mutation', children: [], hasnext: 'false' } })] : [])])();
  const body = d => chain([...Array.from({ length: 1 + ri(3) }, () => S(d)), ...(rnd() < 0.8 ? [step('i')] : []), ...(rnd() < 0.4 ? [step('j')] : [])]);
  const args = ['A', 'T'], shown = args.map(a => B('argument_reporter_string_number', {}, { VALUE: [a, null] }, { shadow: true }));
  const mutation = { tagName: 'mutation', children: [], proccode: 'count %s %s', argumentids: JSON.stringify(args), warp: 'true' };
  const proto = B('procedures_prototype', Object.fromEntries(args.map((a, k) => [a, [1, shown[k]]])), {}, { shadow: true, mutation: { ...mutation, argumentnames: JSON.stringify(args), argumentdefaults: '["",""]' } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def;
  const from = n => B('data_setvariableto', { VALUE: pick([() => arg('A'), () => arg('A'), () => two('add', arg('A'), num(1)), () => X('data_lengthoflist', {}, f('LIST', 'L')), () => num(1)])() }, f('VARIABLE', n));
  const loop = () => B(rnd() < 0.85 ? 'control_repeat' : 'control_while', {}, {}, {});
  const loops = Array.from({ length: 2 }, () => { const k = loop(); if (blocks[k].opcode === 'control_repeat') blocks[k].inputs = { TIMES: pick([() => arg('T'), () => arg('T'), () => X('data_lengthoflist', {}, f('LIST', 'L')), () => num(3 + ri(8))])(), SUBSTACK: [2, body(2)] };
    else blocks[k].inputs = { CONDITION: [2, B('operator_and', { OPERAND1: [2, B('operator_lt', { OPERAND1: v('n'), OPERAND2: num(9) })], OPERAND2: [2, B('operator_lt', { OPERAND1: v('i'), OPERAND2: num(20) })] })], SUBSTACK: [2, chain([B('data_changevariableby', { VALUE: num(1) }, f('VARIABLE', 'n')), body(1)])] }; return k; });
  chain([def, from('i'), ...(rnd() < 0.6 ? [from('j')] : []), loops[0], ...(rnd() < 0.5 ? [from('i')] : []), loops[1], B('data_addtolist', { ITEM: v('i') }, f('LIST', 'out')), B('data_addtolist', { ITEM: two('divide', num(1), v('j')) }, f('LIST', 'out'))]);
  const start = () => rnd() < 0.7 ? num(1 + ri(6)) : num(pick([0, '-0', -3, 0.5, 2.75, '3', ' 4', 'x', '', 'true', 'Infinity', '-Infinity', 'NaN', 536870911, 536870912, 536870913, -536870912, 2147483647, 4294967297, 9007199254740992, 1e300, '0x3']));
  const call = () => B('procedures_call', { A: start(), T: num(rnd() < 0.8 ? ri(14) : pick([4, 3.5, 3.4, -1, '', 'x', '5'])) }, {}, { mutation });
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), call(), B('data_setvariableto', { VALUE: num(0) }, f('VARIABLE', 'n')), call(), call()]);
  const plain = rnd() < 0.6, value = () => plain || rnd() < 0.7 ? ri(60) / 4 : pick(['', 'x', '3', '007', 'true', '-0', 'NaN', 'Infinity']), assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries([['a', 0], ['i', 1], ['j', pick([1, 2, 0.5, 'x'])], ['n', 0], ['base', pick([0, 1, 2, 2, 1.5, '1', -1])]].map(([n, x]) => [n, [n, x]])),
    lists: { out: ['out', []], L: ['L', Array.from({ length: 4 + ri(9) }, value)], M: ['M', Array.from({ length: 6 }, value)] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
// A variable joined to itself inside a repeat doubles at every turn. A few calls in a row can ask
// JavaScript for more memory than the machine has before String length itself reaches its limit.
function selfGrowingText(p) {
  const blocks = p.targets.at(-1).blocks;
  const expr = (x, v, joined, seen) => {
    const node = x?.[1];
    if (Array.isArray(node)) return joined && node[0] === 12 && node[1] === v;
    if (typeof node !== 'string' || seen.has(node)) return false;
    seen.add(node);
    const b = blocks[node];
    if (!b) return false;
    const here = joined || b.opcode === 'operator_join';
    return Object.values(b.inputs).some(input => expr(input, v, here, seen));
  };
  const stack = (id, seen = new Set()) => {
    while (id && !seen.has(id)) {
      seen.add(id);
      const b = blocks[id];
      if (!b) return false;
      const variable = b.fields.VARIABLE?.[0];
      if (b.opcode === 'data_setvariableto' && expr(b.inputs.VALUE, variable, false, new Set())) return true;
      for (const [name, input] of Object.entries(b.inputs)) if (/SUBSTACK/.test(name) && stack(input[1], seen)) return true;
      id = b.next;
    }
    return false;
  };
  return Object.values(blocks).some(b => /^control_(repeat|while|repeat_until|forever)$/.test(b.opcode) &&
    Object.entries(b.inputs).some(([name, input]) => /SUBSTACK/.test(name) && stack(input[1])));
}

export async function checkCounting(bw, tw, rnd, n) {
  let bad = 0, values = 0, growing = 0;
  for (let k = 0; k < n; k++) {
    const p = genCounting(rnd);
    if (selfGrowingText(p)) { growing++; continue; }
    // A text that is joined to itself in every round gets too long for JavaScript.
    let a; try { a = await tw(p, 10); } catch (x) { if (x instanceof RangeError) continue; throw x; }
    let b; try { b = bw(p); } catch (x) { b = { out: [String(x)] }; }
    values += a.out.length;
    for (const name of ['out', 'L', 'M', 'a', 'i', 'j', 'n']) {
      const x = JSON.stringify([a[name]].flat().map(String)), y = JSON.stringify([b[name] ?? ''].flat().map(String));
      if (x === y) continue;
      if (++bad < 4) console.log(`COUNTING DIFF project ${k} ${name}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`);
      break;
    }
  }
  console.log(`counting loops fuzz: ${n} projects, ${values} values, ${growing} self-growing, ${bad} bad`);
  return bad || !values;
}
