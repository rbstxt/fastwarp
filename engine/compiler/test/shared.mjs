// 続く文が「item i of L」をくり返す作品を乱数で作り、本家のインタープリターと比べる。読んだ値の使い回し(share.blood)用。
// 間に、同じリストへの書き込み・番号の変数の変更・ifや繰り返し・別の手続きの呼び出しを挟む。
export function genShared(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'r' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), X = (o, i, g) => [3, B(o, i, g), [10, '']], num = x => [1, [4, String(x)]], v = n => [3, [12, n, n], [10, '']];
  const Ls = ['L', 'M'], V = ['a', 'b'], at = ['i', 'j'];
  // 番号の書き方は少なくして、同じ場所が何度も出るようにする
  const places = [() => v('i'), () => v('i'), () => v('j'), () => X('operator_add', { NUM1: v('i'), NUM2: num(1) }), () => num(2), () => X('argument_reporter_string_number', {}, { VALUE: ['p', null] }),
    () => X('data_itemoflist', { INDEX: v('i') }, f('LIST', 'M')), () => X('data_lengthoflist', {}, f('LIST', 'L')), () => X('operator_add', { NUM1: X('data_itemoflist', { INDEX: v('j') }, f('LIST', 'M')), NUM2: num(0) })];
  const mine = Array.from({ length: 3 }, () => pick(places)), place = () => pick(mine)();
  const item = () => X('data_itemoflist', { INDEX: place() }, f('LIST', rnd() < .75 ? 'L' : 'M'));
  const E = d => { const k = ri(d > 0 ? 9 : 5);
    if (k < 4) return item(); if (k === 4) return rnd() < .5 ? v(pick(V)) : num(ri(4));
    if (k < 8) return X(pick(['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide', 'operator_mod']), { NUM1: E(d - 1), NUM2: E(d - 1) });
    return pick([() => X('operator_mathop', { NUM: E(d - 1) }, { OPERATOR: [pick(['abs', 'floor', 'sqrt']), null] }), () => X('operator_join', { STRING1: E(d - 1), STRING2: E(d - 1) }), () => X('operator_round', { NUM: E(d - 1) })])(); };
  const C = d => { const k = ri(d > 0 ? 6 : 3); const two = () => ({ OPERAND1: E(1), OPERAND2: rnd() < .5 ? E(1) : [1, [10, pick(['', '0', '1', 'x', 'true'])]] });
    if (k < 3) return [2, B(['operator_lt', 'operator_gt', 'operator_equals'][k], two())];
    if (k === 3) return [2, B('operator_not', { OPERAND: C(d - 1) })];
    return [2, B(k === 4 ? 'operator_and' : 'operator_or', { OPERAND1: C(d - 1), OPERAND2: C(d - 1) })]; };
  const call = () => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'touch', argumentids: '[]', warp: 'true' } });
  const S = d => { const k = ri(d > 0 ? 15 : 11), body = () => [2, chain(Array.from({ length: 1 + ri(4) }, () => S(d - 1)))];
    if (k < 3) return B('data_setvariableto', { VALUE: E(2) }, f('VARIABLE', pick(V)));
    if (k < 6) return B('data_addtolist', { ITEM: rnd() < .8 ? E(2) : C(1) }, f('LIST', 'out'));
    if (k < 8) return B('data_replaceitemoflist', { INDEX: place(), ITEM: E(1) }, f('LIST', pick(Ls)));
    if (k === 8) return B('data_changevariableby', { VALUE: rnd() < .7 ? num(pick([1, -1])) : E(0) }, f('VARIABLE', pick([...at, ...V])));
    if (k === 9) return B('data_setvariableto', { VALUE: rnd() < .8 ? num(1 + ri(5)) : [1, [10, pick(['last', 'random', 'any', '', '1.5', 'x'])]] }, f('VARIABLE', pick(at)));
    if (k === 10) return pick([call, () => B('data_insertatlist', { INDEX: place(), ITEM: E(0) }, f('LIST', pick(Ls))), () => B('data_deleteoflist', { INDEX: place() }, f('LIST', pick(Ls))), () => B('data_addtolist', { ITEM: E(0) }, f('LIST', pick(Ls)))])();
    if (k < 13) return rnd() < .5 ? B('control_if', { CONDITION: C(1), SUBSTACK: body() }) : B('control_if_else', { CONDITION: C(1), SUBSTACK: body(), SUBSTACK2: body() });
    if (k === 13) return B('control_repeat', { TIMES: rnd() < .8 ? num(ri(4)) : X('operator_mod', { NUM1: E(0), NUM2: num(3) }), SUBSTACK: body() });
    return B('control_for_each', { VALUE: num(ri(4)), SUBSTACK: body() }, f('VARIABLE', pick(at))); };
  const define = (code, body, args) => { const p = args.map(() => B('argument_reporter_string_number', {}, { VALUE: ['p', null] }, { shadow: true }));
    const proto = B('procedures_prototype', Object.fromEntries(args.map((a, k) => [a, [1, p[k]]])), {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: code, argumentids: JSON.stringify(args), argumentnames: JSON.stringify(args.map(() => 'p')), argumentdefaults: JSON.stringify(args.map(() => '')), warp: 'true' } });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def; chain([def, ...body]); };
  define('touch', [pick([() => B('data_replaceitemoflist', { INDEX: v('i'), ITEM: num(7) }, f('LIST', 'L')), () => B('data_changevariableby', { VALUE: num(1) }, f('VARIABLE', 'j')), () => B('data_changevariableby', { VALUE: num(1) }, f('VARIABLE', 'a'))])()], []);
  define('work %s', Array.from({ length: 8 }, () => S(2)), ['A']);
  const work = () => B('procedures_call', { A: num(1 + ri(4)) }, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'work %s', argumentids: '["A"]', warp: 'true' } });
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), work(), work()]);
  const plain = rnd() < .5, start = () => plain || rnd() < .5 ? ri(40) / 4 : pick(['', 'x', '3', '007', 'true', ' 2 ', '-0', 'NaN', 'Infinity', true, false]), assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries([...V, ...at].map(n => [n, [n, 1 + ri(4)]])),
    lists: { out: ['out', []], L: ['L', Array.from({ length: 3 + ri(4) }, start)], M: ['M', Array.from({ length: 4 }, () => rnd() < .8 ? 1 + ri(5) : start())] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkShared(bw, tw, rnd, n) {
  // 「random」「any」の番号は、小さい乱数だけにしてどちらも先頭を選ばせる。0に固定するとVMが作るブロックのidまで重なる
  let bad = 0, values = 0;
  const random = Math.random; Math.random = () => random() * 0.05;
  try {
    for (let k = 0; k < n; k++) {
      const p = genShared(rnd), a = await tw(p, 10);
      let b; try { b = bw(p); } catch (x) { b = { out: [String(x)] }; }
      values += a.out.length;
      for (const name of ['out', 'L', 'M', 'a', 'b', 'i', 'j']) {
        const x = JSON.stringify([a[name]].flat().map(String)), y = JSON.stringify([b[name] ?? ''].flat().map(String));
        if (x === y) continue;
        if (++bad < 4) console.log(`SHARED DIFF project ${k} ${name}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`);
        break;
      }
    }
  } finally { Math.random = random; }
  console.log(`repeated reads fuzz: ${n} projects, ${values} values, ${bad} bad`);
  return bad || !values;
}
