// ループの中で何度も聞く「リストに含むか」「文字列の比較」を乱数で作り、本家のインタープリターと比べる。
// ループの間に変わらない条件は答えを覚えておくので(cache.bloodのremember_tests)、変わりうるもの、たまに変わるもの、
// 呼び先や内側のループで変わるものを混ぜ、覚えてよいかの判定を確かめる。
export function genSteady(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 's' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), num = x => [1, [4, String(x)]], text = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']];
  const values = ['1', '2', '3', 'a', 'A', 'b', ''], value = () => (rnd() < .5 ? v(pick(['a', 'b'])) : text(pick(values)));
  // 1つの作品で使う条件は2つまで。同じ条件が、変わる前と後で何度も聞かれるようにする
  const kinds = Array.from({ length: 2 }, () => { const l = pick(['L', 'M']), x = value(), y = value(), k = ri(6);
    return () => [2, k < 4 ? B('data_listcontainsitem', { ITEM: structuredClone(x) }, f('LIST', l)) : B(k === 4 ? 'operator_contains' : 'operator_lt', k === 4 ? { STRING1: structuredClone(x), STRING2: structuredClone(y) } : { OPERAND1: structuredClone(x), OPERAND2: structuredClone(y) })]; });
  const test = () => { const one = pick(kinds), k = rnd(); return k < .7 ? one() : k < .85 ? [2, B('operator_not', { OPERAND: one() })] : [2, B(pick(['operator_and', 'operator_or']), { OPERAND1: one(), OPERAND2: pick(kinds)() })]; };
  const say = () => rnd() < .5 ? B('control_if_else', { CONDITION: test(), SUBSTACK: [2, B('data_addtolist', { ITEM: text('y') }, f('LIST', 'out'))], SUBSTACK2: [2, B('data_addtolist', { ITEM: text('n') }, f('LIST', 'out'))] })
    : B('data_addtolist', { ITEM: test() }, f('LIST', 'out'));
  const call = () => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'touch', argumentids: '[]', warp: 'true' } });
  const l = () => f('LIST', pick(['L', 'M'])), item = () => text(pick(values)), at = () => num(1 + ri(3));
  const change = [() => B('data_addtolist', { ITEM: item() }, l()), () => B('data_replaceitemoflist', { INDEX: at(), ITEM: item() }, l()), () => B('data_insertatlist', { INDEX: at(), ITEM: item() }, l()),
    () => B('data_deleteoflist', { INDEX: rnd() < .5 ? at() : text('last') }, l()), () => B('data_deletealloflist', {}, l()), () => B('data_setvariableto', { VALUE: item() }, f('VARIABLE', pick(['a', 'b'])))];
  const quiet = rnd() < .3; // 何も変えない作品も要る
  const some = d => Array.from({ length: 1 + ri(3) }, () => { const k = rnd();
    if (k < .5) return say(); if (d && k < .75) return loop(d - 1); if (quiet) return say();
    return k < .85 ? pick(change)() : k < .92 ? call() : B('control_if', { CONDITION: [2, B('operator_equals', { OPERAND1: v('n'), OPERAND2: num(ri(4)) })], SUBSTACK: [2, pick(change)()] }); });
  const loop = d => { const inside = [2, chain([B('data_changevariableby', { VALUE: num(1) }, f('VARIABLE', 'n')), ...some(d)])], k = ri(4);
    if (k === 0) return B('control_for_each', { VALUE: num(1 + ri(3)), SUBSTACK: inside }, f('VARIABLE', pick(['i', 'a'])));
    if (k === 1) return B('control_repeat_until', { CONDITION: [2, B('operator_or', { OPERAND1: [2, B('operator_gt', { OPERAND1: v('n'), OPERAND2: num(12) })], OPERAND2: test() })], SUBSTACK: inside });
    return B('control_repeat', { TIMES: num(2 + ri(3)), SUBSTACK: inside }); };
  const define = (code, body) => { const mutation = { tagName: 'mutation', children: [], proccode: code, argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation }), def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def; chain([def, ...body]); };
  // 小さい呼び先はその場に書かれるので、大きいものも作る
  define('touch', Array.from({ length: pick([1, 1, 12]) }, () => pick(change)()));
  define('work', [loop(2), say(), loop(1), say()]);
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), ...[0, 1].map(() => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'work', argumentids: '[]', warp: 'true' } }))]);
  const items = () => Array.from({ length: ri(5) }, () => pick([1, 2, 3, ...values])), assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { a: ['a', pick(values)], b: ['b', pick(values)], i: ['i', 0], n: ['n', 0] }, lists: { out: ['out', []], L: ['L', items()], M: ['M', items()] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkSteady(bw, tw, rnd, n) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const p = genSteady(rnd), a = await tw(p, 10);
    let b; try { b = bw(p); } catch (x) { b = { out: [String(x)] }; }
    values += a.out.length;
    for (const name of ['out', 'L', 'M', 'a', 'b', 'i', 'n']) {
      const x = JSON.stringify([a[name]].flat().map(String)), y = JSON.stringify([b[name] ?? ''].flat().map(String));
      if (x === y) continue;
      if (++bad < 4) console.log(`STEADY DIFF project ${k} ${name}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`);
      break;
    }
  }
  console.log(`steady tests fuzz: ${n} projects, ${values} values, ${bad} bad`);
  return bad || !values;
}
