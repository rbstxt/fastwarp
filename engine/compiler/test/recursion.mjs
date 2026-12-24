// 自分だけを呼ぶ、計算だけのカスタムブロックを乱数で作り、本家のインタープリターと比べる。
// コンパイラは変える変数を引数と戻り値に載せ(procedure_shapes)、呼び出しを何重かその場に書く(inline_self)。
export function genRecursion(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'r' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0] ?? null; };
  const f = (k, n) => ({ [k]: [n, n] }), X = (o, i, g) => [3, B(o, i, g), [10, '']], num = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']], arg = n => X('argument_reporter_string_number', {}, { VALUE: [n, null] });
  const two = (o, a, b) => X('operator_' + o, { NUM1: a, NUM2: b });
  const names = ['d', 'p', 'q'].slice(0, 1 + ri(3)), vars = ['a', 'b'].slice(0, 1 + ri(2));
  const E = d => pick([() => arg(pick(names)), () => arg(pick(names)), () => v(pick(vars)), () => v('fixed'), () => num(pick([0, 1, 2, -1, 0.5, 3])), ...(d > 0 ? [() => two(pick(['add', 'subtract', 'multiply']), E(d - 1), E(d - 1)), () => two(pick(['add', 'subtract', 'multiply']), E(d - 1), E(d - 1)), () => X('operator_round', { NUM: E(d - 1) }), () => X('operator_mathop', { NUM: E(d - 1) }, { OPERATOR: [pick(['abs', 'floor', 'ceiling']), null] })] : [])])();
  const cond = d => [2, pick([...(d > 0 ? [() => B('operator_not', { OPERAND: cond(d - 1) }), () => B('operator_' + pick(['and', 'or']), { OPERAND1: cond(d - 1), OPERAND2: cond(d - 1) })] : []), () => B('operator_' + pick(['lt', 'gt', 'equals']), { OPERAND1: E(1), OPERAND2: E(0) })])()];
  const mutation = { tagName: 'mutation', children: [], proccode: 'go' + ' %s'.repeat(names.length), argumentids: JSON.stringify(names), warp: 'true' };
  let calls = 0;
  const call = () => { calls++; return B('procedures_call', Object.fromEntries(names.map(n => [n, n === 'd' ? two('subtract', arg('d'), num(pick([1, 1, 2]))) : E(1)])), {}, { mutation }); };
  const set = () => pick([() => B('data_setvariableto', { VALUE: E(1) }, f('VARIABLE', pick(vars))), () => B('data_changevariableby', { VALUE: E(1) }, f('VARIABLE', pick(vars)))])();
  const S = d => (calls < 4 && rnd() < 0.45 ? call() : d > 0 && rnd() < 0.4 ? B(...(rnd() < 0.5 ? ['control_if', { CONDITION: cond(1), SUBSTACK: [2, body(d - 1)] }] : ['control_if_else', { CONDITION: cond(1), SUBSTACK: [2, body(d - 1)], SUBSTACK2: [2, body(d - 1)] }])) : set());
  const body = d => chain(Array.from({ length: 1 + ri(3) }, () => S(d)));
  const shown = names.map(a => B('argument_reporter_string_number', {}, { VALUE: [a, null] }, { shadow: true }));
  const proto = B('procedures_prototype', Object.fromEntries(names.map((a, k) => [a, [1, shown[k]]])), {}, { shadow: true, mutation: { ...mutation, argumentnames: mutation.argumentids, argumentdefaults: JSON.stringify(names.map(() => '')) } });
  const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def;
  // その深さまでしか呼ばない
  const inner = body(2), deep = () => [2, B('operator_gt', { OPERAND1: arg('d'), OPERAND2: num(0) })];
  chain([def, ...(rnd() < 0.5 ? [set()] : []), rnd() < 0.7 ? B('control_if', { CONDITION: deep(), SUBSTACK: [2, inner] }) : B('control_if_else', { CONDITION: deep(), SUBSTACK: [2, inner], SUBSTACK2: [2, chain([set()])] })]);
  const outer = Object.fromEntries(names.map(n => [n, n === 'd' ? num(ri(7)) : num(pick([0, 1, 2, 5, -3, 0.25, '', 'x', '7', 'Infinity', '-0']))]));
  const log = () => vars.concat('fixed').map(n => B('data_addtolist', { ITEM: v(n) }, f('LIST', 'out')));
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), ...[0, 1, 2].flatMap(() => [B('procedures_call', { ...outer, d: num(ri(7)) }, {}, { mutation }), ...log()])]);
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries([['a', pick([0, 1, '5', 'x', ''])], ['b', 1], ['fixed', pick([2, 0.5, '3', 'x'])]].map(([n, x]) => [n, [n, x]])), lists: { out: ['out', []] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkRecursion(bw, tw, rnd, n) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const p = genRecursion(rnd), a = await tw(p, 5);
    let b; try { b = bw(p); } catch (x) { b = { out: [String(x)] }; }
    values += a.out.length;
    const x = JSON.stringify(a.out.map(String)), y = JSON.stringify((b.out ?? []).map(String));
    if (x !== y && ++bad < 4) console.log(`RECURSION DIFF project ${k}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`);
  }
  console.log(`recursion fuzz: ${n} projects, ${values} values, ${bad} bad`);
  return bad || !values;
}
