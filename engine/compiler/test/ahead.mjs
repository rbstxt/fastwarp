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
  const lists = ['L', 'M'], size = rnd() < .6 ? 6 + ri(7) : 16 + ri(8), odd = ['', 'a', 'NaN', '-0', 'Infinity', ' 3 ', '0x10', true, '1e3'];
  const bin = (op, a, b) => R('operator_' + op, { NUM1: a, NUM2: b });
  // 半分は、回数や範囲が動かしてみないと決まらない形にする
  // 長さや行き先が途中で変わる作品は終わらないことがあるので、全部の周を数えて途中で止める
  const wide = rnd() < .5, grows = wide && rnd() < .5, args = ['n', 'k'], arg = n => R('argument_reporter_string_number', {}, { VALUE: [n, null] });
  const length = () => R('data_lengthoflist', {}, f('LIST', pick(lists)));
  const down = (a, b) => R('operator_mathop', { NUM: bin('divide', a, num(b)) }, { OPERATOR: [pick(['floor', 'floor', 'ceiling']), null] });
  // 番号の行き先になる数。変数・引数・リストの長さと、それらの計算
  const reach = n => { const k = rnd(), one = () => pick([length, length, () => v('m'), () => v('m'), () => arg(pick(args)), () => num(n)])();
    if (!wide || k < .15) return num(n);
    if (k < .7) return one();
    if (k < .8) return bin('subtract', one(), num(ri(3)));
    if (k < .88) return bin('add', one(), num(ri(2)));
    if (k < .94) return bin(pick(['divide', 'multiply']), one(), num(1 + ri(2)));
    return down(one(), 1 + ri(3)); };
  const call = (name, ...values) => B('procedures_call', Object.fromEntries(values.map((x, i) => ['p' + i, x])), {}, { mutation: { tagName: 'mutation', children: [], proccode: name + ' %s'.repeat(values.length), argumentids: JSON.stringify(values.map((_, i) => 'p' + i)), warp: 'true' } });
  // 3割は、番号から計算した小数の変数 h も番号に使う。h は負の小数になることがあり、足すと範囲に入る
  const part = rnd() < .3;
  const half = is => set('h', bin('subtract', rnd() < .5 ? v(pick(is)) : bin(pick(['multiply', 'multiply', 'divide']), v(pick(is)), num(pick([.5, .25, .3, 1, 2]))), num(ri(10) / 4)));
  const index = is => { const i = v(pick(is)), k = rnd();
    if (part && is.length && rnd() < .5) return rnd() < .2 ? v('h') : bin('add', v('h'), num(1 + ri(3)));
    if (wide && rnd() < .25) return pick([() => down(i, 1 + ri(3)), () => bin('add', down(i, 2), num(1)), () => bin('add', i, arg('k')), () => bin('subtract', reach(size), i), () => bin('add', bin('mod', i, reach(size)), num(1)), () => arg(pick(args)), () => v('m')])();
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
  // 番号が範囲の中かを、その場で確かめる条件
  const guard = is => { const i = v(pick(is)), hi = () => reach(size), one = () => pick([() => R('operator_lt', { OPERAND1: i, OPERAND2: hi() }), () => R('operator_gt', { OPERAND1: hi(), OPERAND2: i }), () => R('operator_not', { OPERAND: R('operator_gt', { OPERAND1: i, OPERAND2: hi() }) }), () => R('operator_gt', { OPERAND1: i, OPERAND2: num(ri(3)) })])();
    return rnd() < .6 ? one() : R(pick(['operator_and', 'operator_and', 'operator_or']), { OPERAND1: one(), OPERAND2: one() }); };
  // 数にならない行き先とは大小を比べても終わらないので、周を数えない時は長さだけを使う
  const tame = odd.filter(x => x !== 'Infinity' && x !== '1e3');
  const goal = n => !wide ? num(n) : grows ? reach(n) : pick([() => num(n), length, () => bin('subtract', length(), num(ri(3))), () => down(length(), 1 + ri(2))])();
  const fuel = (always = grows) => always ? [add('fuel', num(1)), B('control_if', { CONDITION: R('operator_gt', { OPERAND1: v('fuel'), OPERAND2: num(150) }), SUBSTACK: [2, B('control_stop', {}, { STOP_OPTION: ['this script', null] })] })] : [];
  const some = (is, d) => Array.from({ length: 1 + ri(3) }, () => { const k = rnd();
    if (wide && rnd() < .3) return pick([
      () => call(pick(['tick', 'tick', 'tock'])),
      ...(grows ? [() => B('data_addtolist', { ITEM: value(is, 1) }, f('LIST', pick(lists))), () => set('m', rnd() < .5 ? reach(size) : bin('add', v(pick(is)), num(ri(3))))] : []),
      () => B('control_if', { CONDITION: guard(is), SUBSTACK: [2, chain(some(is, 0))] }),
      () => B('control_if_else', { CONDITION: guard(is), SUBSTACK: [2, chain(some(is, 0))], SUBSTACK2: [2, chain(some(is, 0))] }),
      () => call('tick'),
    ])();
    if (k < .35) return B('data_replaceitemoflist', { INDEX: index(is), ITEM: value(is) }, f('LIST', pick(lists)));
    if (k < .6) return set(pick(['a', 'b']), value(is));
    if (k < .68) return add(pick(['a', 'b']), value(is, 1));
    if (k < .82) return rnd() < .5 ? B('control_if', { CONDITION: test(is), SUBSTACK: [2, chain(some(is, 0))] }) : B('control_if_else', { CONDITION: test(is), SUBSTACK: [2, chain(some(is, 0))], SUBSTACK2: [2, chain(some(is, 0))] });
    if (k < .85) return add(is.at(-1), num(1)); // 周の中で番号が余分に進む
    if (k < .86 && (!wide || grows)) return B('data_addtolist', { ITEM: value(is, 1) }, f('LIST', pick(lists))); // 長さが変わるもの
    return d ? loop(is, d - 1) : set('a', value(is)); }).flat();
  // 番号をひとつ持つループ。前後の「始め」と「進める」も書く
  const loop = (is, d) => { const i = ['i0', 'i1', 'i2', 'i3'].find(x => !is.includes(x)), all = [...is, i], kind = ri(5), from = pick([1, 1, 1, 0, 2]), by = pick([1, 1, 1, 2]), n = pick([size, size, size - 1, 3]);
    if (kind === 0) return [B('control_for_each', { VALUE: reach(n), SUBSTACK: [2, chain([...some(all, d), ...fuel()])] }, f('VARIABLE', i))];
    const before = rnd() < .5, body = part ? [half(all), ...some(all, d)] : some(all, d), inside = [2, chain(before ? [add(i, num(by)), ...body, ...fuel()] : [...fuel(), ...body, add(i, num(by))])];
    const start = wide && rnd() < .15 ? reach(from) : rnd() < .93 ? num(before ? from - by : from) : bin('mod', v('a'), num(4));
    if (wide && kind === 3 && rnd() < .6) return [set(i, start), B('control_repeat_until', { CONDITION: R('operator_or', { OPERAND1: R('operator_equals', rnd() < .5 ? { OPERAND1: v(i), OPERAND2: reach(n) } : { OPERAND1: reach(n), OPERAND2: v(i) }), OPERAND2: R('operator_gt', { OPERAND1: v(i), OPERAND2: num(60) }) }), SUBSTACK: inside })];
    if (wide && kind === 4 && rnd() < .7) {
      // ちょうど同じになるまで。番号を余分に動かしうるものが中にある時だけ、周を数えて止める
      const plain = () => pick([() => B('data_replaceitemoflist', { INDEX: index(all), ITEM: value(all) }, f('LIST', pick(lists))), () => set(pick(['a', 'b']), value(all))])();
      const calm = rnd() < .6, k = rnd(), low = before ? from - 1 : from, end = k < .4 ? num(n + 2) : k < .8 ? bin('add', length(), num(2)) : bin('add', reach(n), num(2));
      const inner = calm ? [plain(), plain()] : some(all, 0), safe = calm && k < .4 && rnd() < .5 ? [] : fuel(true);
      return [set(i, num(low)), B('control_repeat_until', { CONDITION: R('operator_equals', { OPERAND1: v(i), OPERAND2: end }), SUBSTACK: [2, chain(before ? [add(i, num(1)), ...inner, ...safe] : [...inner, ...safe, add(i, num(1))])] })]; }
    if (kind === 1) return [set(i, start), B('control_repeat_until', { CONDITION: R('operator_gt', { OPERAND1: v(i), OPERAND2: goal(n) }), SUBSTACK: inside })];
    if (kind === 2) return [set(i, start), B('control_while', { CONDITION: R('operator_lt', { OPERAND1: v(i), OPERAND2: goal(n) }), SUBSTACK: inside })];
    return [set(i, start), B('control_repeat', { TIMES: reach(n), SUBSTACK: inside })]; };
  const make = (name, names, body) => { const mutation = { tagName: 'mutation', children: [], proccode: name + ' %s'.repeat(names.length), argumentids: JSON.stringify(names.map((_, i) => 'p' + i)), argumentnames: JSON.stringify(names), argumentdefaults: JSON.stringify(names.map(() => '')), warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation }), def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def; chain([def, ...body]); };
  make('work', args, [...loop([], 2), ...(rnd() < .5 ? loop(['i0'], 1) : [])]);
  // ループの中から呼ばれるブロック。番号・行き先・リストを動かすことがある
  const small = () => pick([() => add('a', num(1)), () => add('b', num(1)), () => add(pick(['i0', 'i1', 'i2']), num(1)), ...(grows ? [() => set('m', num(ri(size + 2))), () => B('data_addtolist', { ITEM: num(ri(9)) }, f('LIST', pick(lists))), () => B('data_addtolist', { ITEM: v('a') }, f('LIST', pick(lists)))] : []), () => B('data_deleteoflist', { INDEX: text('last') }, f('LIST', pick(lists))), () => B('data_replaceitemoflist', { INDEX: num(1 + ri(3)), ITEM: pick([num(7), text(pick(odd))]) }, f('LIST', pick(lists)))])();
  make('tick', [], [small()]);
  make('tock', [], rnd() < .5 ? [small(), small()] : [call('tick')]);
  const given = () => rnd() < .85 ? num(1 + ri(size)) : pick([text(pick(grows ? odd : tame)), num(1.5), num(-1), length()]);
  const main = [given(), given()];
  // 2度目の前にリストを変え、入口の答えが変わるようにする
  const between = pick([[], [B('data_replaceitemoflist', { INDEX: num(1 + ri(size)), ITEM: text(pick(odd)) }, f('LIST', pick(lists)))], [B('data_deleteoflist', { INDEX: text('last') }, f('LIST', pick(lists)))], [set('a', text(pick(odd)))]]);
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), call('work', ...main), ...between, call('work', given(), given())]);
  const items = () => { const dirty = rnd() < .3; return Array.from({ length: size + pick([-1, 0, 0, 1, 3, 9]) }, () => dirty && rnd() < .15 ? pick(odd) : rnd() < .2 ? (ri(200) - 50) / 4 : ri(30) - 4); };
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries(['a', 'b', 'm', 'h', 'fuel', 'i0', 'i1', 'i2', 'i3'].map(n => [n, [n, n === 'fuel' ? 0 : n === 'm' && rnd() < .9 ? 1 + ri(size) : n === 'm' ? pick(grows ? odd : tame) : rnd() < .9 ? ri(5) : pick(odd)]])), lists: { L: ['L', items()], M: ['M', items()] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkAhead(bw, tw, rnd, n) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const p = genAhead(rnd); if (process.env.SHOW) { (await import('node:fs')).writeFileSync(process.env.SHOW, JSON.stringify(p)); }
    const a = await tw(p, 10);
    let b; try { b = bw(p); } catch (x) { b = { L: [String(x)] }; }
    for (const name of ['L', 'M', 'a', 'b', 'm', 'i0', 'i1', 'i2', 'i3']) {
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
