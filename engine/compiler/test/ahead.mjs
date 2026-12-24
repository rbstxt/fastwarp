// 番号でリストを読み書きするループを乱数で作り、本家のインタープリターと比べる。
// 入口で範囲と数値を1度だけ確かめる版(ahead.blood)が、確かめてよい時だけ走るかを見る。リストは足りたり1つ足りなかったりし、
// 文字列・空・NaN・-0・Infinityが混ざることがあり、番号はループの途中で範囲を少しはみ出すことがある。
export function genAhead(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'h' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), num = x => [1, [4, String(x)]], text = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']], R = (...a) => [2, B(...a)];
  const set = (n, x) => B('data_setvariableto', { VALUE: x }, f('VARIABLE', n)), add = (n, x) => B('data_changevariableby', { VALUE: x }, f('VARIABLE', n));
  const lists = ['L', 'M'], size = 6 + ri(7), odd = ['', 'a', 'NaN', '-0', 'Infinity', ' 3 ', '0x10', true, '1e3'];
  const bin = (op, a, b) => R('operator_' + op, { NUM1: a, NUM2: b });
  const index = is => { const i = v(pick(is)), k = rnd();
    if (k < .5) return i;
    if (k < .7) return bin('add', i, num(ri(3)));
    if (k < .8) return bin('subtract', i, num(ri(2)));
    if (k < .9) return bin('add', bin('mod', i, num(1 + ri(size))), num(ri(3)));
    return is.length > 1 ? bin('add', bin('multiply', bin('subtract', v(is[0]), num(1)), num(1 + ri(3))), v(is[1])) : bin('multiply', i, num(1 + ri(2))); };
  const item = is => R('data_itemoflist', { INDEX: index(is) }, f('LIST', pick(lists)));
  const value = (is, d = 2) => { const k = rnd();
    if (!d || k < .3) return pick([() => item(is), () => v(pick(['a', 'b'])), () => v(pick(is)), () => num(ri(20) - 5)])();
    if (k < .85) return bin(pick(['add', 'add', 'subtract', 'subtract', 'multiply', 'divide', 'mod']), value(is, d - 1), value(is, d - 1));
    if (k < .95) return R('operator_mathop', { NUM: value(is, d - 1) }, { OPERATOR: [pick(['sqrt', 'floor', 'abs', 'ceiling', 'ln']), null] });
    return rnd() < .5 ? text(pick(odd)) : R('operator_round', { NUM: value(is, d - 1) }); };
  const test = is => { const one = () => R(pick(['operator_lt', 'operator_gt', 'operator_equals']), { OPERAND1: value(is, 1), OPERAND2: value(is, 1) });
    return rnd() < .75 ? one() : rnd() < .5 ? R('operator_not', { OPERAND: one() }) : R(pick(['operator_and', 'operator_or']), { OPERAND1: one(), OPERAND2: one() }); };
  const some = (is, d) => Array.from({ length: 1 + ri(3) }, () => { const k = rnd();
    if (k < .35) return B('data_replaceitemoflist', { INDEX: index(is), ITEM: value(is) }, f('LIST', pick(lists)));
    if (k < .6) return set(pick(['a', 'b']), value(is));
    if (k < .68) return add(pick(['a', 'b']), value(is, 1));
    if (k < .82) return rnd() < .5 ? B('control_if', { CONDITION: test(is), SUBSTACK: [2, chain(some(is, 0))] }) : B('control_if_else', { CONDITION: test(is), SUBSTACK: [2, chain(some(is, 0))], SUBSTACK2: [2, chain(some(is, 0))] });
    if (k < .85) return add(is.at(-1), num(1)); // 周の中で番号が余分に進む
    if (k < .86) return B('data_addtolist', { ITEM: value(is, 1) }, f('LIST', pick(lists))); // 長さが変わるもの
    return d ? loop(is, d - 1) : set('a', value(is)); }).flat();
  // 番号をひとつ持つループ。前後の「始め」と「進める」も書く
  const loop = (is, d) => { const i = ['i0', 'i1', 'i2', 'i3'].find(x => !is.includes(x)), all = [...is, i], kind = ri(5), from = pick([1, 1, 1, 0, 2]), by = pick([1, 1, 1, 2]), n = pick([size, size, size - 1, 3]);
    if (kind === 0) return [B('control_for_each', { VALUE: num(n), SUBSTACK: [2, chain(some(all, d))] }, f('VARIABLE', i))];
    const before = rnd() < .5, body = some(all, d), inside = [2, chain(before ? [add(i, num(by)), ...body] : [...body, add(i, num(by))])];
    const start = rnd() < .93 ? num(before ? from - by : from) : bin('mod', v('a'), num(4));
    if (kind === 1) return [set(i, start), B('control_repeat_until', { CONDITION: R('operator_gt', { OPERAND1: v(i), OPERAND2: num(n) }), SUBSTACK: inside })];
    if (kind === 2) return [set(i, start), B('control_while', { CONDITION: R('operator_lt', { OPERAND1: v(i), OPERAND2: num(n) }), SUBSTACK: inside })];
    return [set(i, start), B('control_repeat', { TIMES: num(n), SUBSTACK: inside })]; };
  const mutation = { tagName: 'mutation', children: [], proccode: 'work', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' };
  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation }), def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def;
  chain([def, ...loop([], 2), ...(rnd() < .5 ? loop(['i0'], 1) : [])]);
  const call = () => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'work', argumentids: '[]', warp: 'true' } });
  // 2度目の前にリストを変え、入口の答えが変わるようにする
  const between = pick([[], [B('data_replaceitemoflist', { INDEX: num(1 + ri(size)), ITEM: text(pick(odd)) }, f('LIST', pick(lists)))], [B('data_deleteoflist', { INDEX: text('last') }, f('LIST', pick(lists)))], [set('a', text(pick(odd)))]]);
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), call(), ...between, call()]);
  const items = () => { const dirty = rnd() < .3; return Array.from({ length: size + pick([-1, 0, 0, 1, 3, 9]) }, () => dirty && rnd() < .15 ? pick(odd) : rnd() < .2 ? (ri(200) - 50) / 4 : ri(30) - 4); };
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries(['a', 'b', 'i0', 'i1', 'i2', 'i3'].map(n => [n, [n, rnd() < .9 ? ri(5) : pick(odd)]])), lists: { L: ['L', items()], M: ['M', items()] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkAhead(bw, tw, rnd, n) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const p = genAhead(rnd), a = await tw(p, 10);
    let b; try { b = bw(p); } catch (x) { b = { L: [String(x)] }; }
    for (const name of ['L', 'M', 'a', 'b', 'i0', 'i1', 'i2', 'i3']) {
      const x = JSON.stringify([a[name]].flat().map(String)), y = JSON.stringify([b[name] ?? ''].flat().map(String));
      values += [a[name]].flat().length;
      if (x === y) continue;
      if (++bad < 4) { console.log(`AHEAD DIFF project ${k} ${name}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`); if (process.env.KEEP) (await import('node:fs')).writeFileSync(process.env.KEEP + '/ahead' + k + '.json', JSON.stringify(p)); }
      break;
    }
  }
  console.log(`loops checked ahead fuzz: ${n} projects, ${values} values, ${bad} bad`);
  return bad || !values;
}
