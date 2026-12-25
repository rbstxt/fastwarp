// 番号がリストの端をちょうど越えるか越えないかの小さなループを、たくさん作って本家と比べる。
// 回数・行き先・割る数・足す数は、引数・変数・リストの長さから来て、長さちょうど・1つ違い・半端・0・負・文字列になる。
// 入口の確かめ(ahead.blood)が1つでも足りないと、端の外を読み書きして答えが変わる。
export function genReach(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'r' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), num = x => [1, [4, String(x)]], text = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']], R = (...a) => [2, B(...a)];
  const set = (n, x) => B('data_setvariableto', { VALUE: x }, f('VARIABLE', n)), add = (n, x) => B('data_changevariableby', { VALUE: x }, f('VARIABLE', n));
  const bin = (op, a, b) => R('operator_' + op, { NUM1: a, NUM2: b }), cmp = (op, a, b) => R('operator_' + op, { OPERAND1: a, OPERAND2: b });
  const math = (op, x) => R('operator_mathop', { NUM: x }, { OPERATOR: [op, null] });
  const arg = n => R('argument_reporter_string_number', {}, { VALUE: [n, null] }), len = l => R('data_lengthoflist', {}, f('LIST', l));
  const push = (l, x) => B('data_addtolist', { ITEM: x }, f('LIST', l)), put = (l, i, x) => B('data_replaceitemoflist', { INDEX: i, ITEM: x }, f('LIST', l)), item = (l, i) => R('data_itemoflist', { INDEX: i }, f('LIST', l));
  const drop = l => B('data_deleteoflist', { INDEX: text('last') }, f('LIST', l));
  const call = (name, ...values) => B('procedures_call', Object.fromEntries(values.map((x, i) => ['p' + i, x])), {}, { mutation: { tagName: 'mutation', children: [], proccode: name + ' %s'.repeat(values.length), argumentids: JSON.stringify(values.map((_, i) => 'p' + i)), warp: 'true' } });
  const make = (name, names, body) => { const mutation = { tagName: 'mutation', children: [], proccode: name + ' %s'.repeat(names.length), argumentids: JSON.stringify(names.map((_, i) => 'p' + i)), argumentnames: JSON.stringify(names), argumentdefaults: JSON.stringify(names.map(() => '')), warp: 'true' };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation }), def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def; chain([def, ...body]); };
  const stop = most => [add('fuel', num(1)), B('control_if', { CONDITION: cmp('gt', v('fuel'), num(most)), SUBSTACK: [2, B('control_stop', {}, { STOP_OPTION: ['this script', null] })] })];
  const size = rnd() < .2 ? 4 + ri(4) : 12 + ri(9), odd = ['', 'a', 'NaN', '-0', ' 3 ', '0x4', '2.5'];
  // 長さのまわりの値
  const near = () => { const k = rnd(); return k < .55 ? num(size + ri(3) - 1) : k < .75 ? num(size + pick([-.5, .4, .5, .6, -.4])) : k < .85 ? num(1 + ri(3)) : k < .92 ? num(-ri(3)) : k < .97 ? num(.5 + ri(3)) : text(pick(odd)); };
  const tiny = () => { const k = rnd(); return k < .6 ? num(1 + ri(3)) : k < .75 ? num(0) : k < .85 ? num(-1 - ri(2)) : k < .95 ? num(pick([.5, 1.5, .25, 2.5])) : text(pick(odd)); };
  const head = [B('event_whenflagclicked', {}, {}, { topLevel: true })];
  // 端の外に古い値を残し、外を読んだら答えに出るようにする
  make('fill', [], [B('data_deletealloflist', {}, f('LIST', 'L')), set('j', num(1)), B('control_repeat', { TIMES: num(size + 8), SUBSTACK: [2, chain([push('L', bin('add', bin('mod', bin('multiply', v('j'), num(7 + 2 * ri(9))), num(83)), num(1))), add('j', num(1))])] }), ...Array.from({ length: 8 }, () => drop('L'))]);
  for (let q = 0; q < 5; q++) {
    let risky = false;
    // n: 端のあたりの数、d: 小さな数。どちらも引数か、呼ぶ前に決める変数
    const own = rnd() < .5, n = () => own ? arg('n') : v('n'), d = () => rnd() < .5 ? arg('d') : v('d');
    const end = () => { const k = rnd(); return k < .45 ? n() : k < .65 ? len('L') : k < .75 ? bin('subtract', n(), num(ri(2))) : k < .8 ? bin('add', len('L'), num(ri(2))) : k < .86 ? bin('multiply', d(), num(1 + ri(3))) : k < .92 ? (risky = true, bin('divide', n(), d())) : num(size + ri(2)); };
    const i = v('i'), j = v('j');
    const place = x => pick([() => x, () => x, () => x, () => bin('add', x, num(1)), () => bin('subtract', x, num(1)), () => bin('add', x, d()), () => bin('subtract', end(), x), () => bin('subtract', bin('add', len('L'), num(1)), x), () => math(pick(['floor', 'ceiling']), bin('divide', x, d())), () => math('floor', bin('divide', bin('add', x, num(ri(3))), num(1 + ri(2)))), () => bin('add', bin('mod', x, pick([n, d, () => len('L')])()), num(1)), () => bin('add', bin('mod', x, n()), num(1)), () => R('operator_round', { NUM: x }), () => bin('divide', bin('subtract', x, num(size + 1)), d()), () => bin('multiply', x, pick([() => num(1), d])()), () => R('operator_round', { NUM: bin('divide', x, num(2)) })])();
    const touch = x => pick([() => add('a', item('L', place(x))), () => add('a', item('L', place(x))), () => put('L', place(x), bin('add', v('a'), num(1))), () => put('L', place(x), pick([() => v('a'), () => item('L', place(x)), () => v('b')])()), () => set('b', item('L', place(x)))])();
    const test = x => pick([() => cmp('lt', x, end()), () => cmp('gt', end(), x), () => cmp('gt', x, num(ri(2))), () => cmp('gt', x, d()), () => R('operator_not', { OPERAND: cmp('gt', x, end()) }), () => R('operator_not', { OPERAND: cmp('lt', x, num(1)) })])();
    const guard = x => rnd() < .5 ? test(x) : cmp(pick(['and', 'and', 'or']), test(x), test(x));
    // ループの中で、番号・行き先・リストを動かすもの
    const move = () => pick([
      () => add('i', num(1)), () => add('i', d()), () => { risky = true; return set('n', bin('add', v('n'), num(1))); }, () => { risky = true; return push('L', num(ri(9))); }, () => drop('L'), () => put('L', num(1 + ri(3)), pick([num(5), text(pick(odd))])), () => set('d', num(ri(3))), () => set('j', num(1 + ri(size))), () => set('j', num(size + ri(5))), () => add('j', num(size))])();
    const name = 't' + q; make(name, [], [move()]);
    const body = x => { const out = [];
      for (let k = 1 + ri(2); k--;) out.push(rnd() < .3 ? B(rnd() < .8 ? 'control_if' : 'control_if_else', { CONDITION: guard(x), SUBSTACK: [2, touch(x)], SUBSTACK2: [2, touch(x)] }) : touch(x));
      const k = rnd();
      if (k > .9) out.push(set('j', pick([() => num(1 + ri(3)), () => x])()), call(name), touch(j));
      else if (k > .86) { risky = true; out.unshift(drop('L'), drop('L'), push('L', num(3))); }
      else if (k < .12) out.splice(ri(out.length + 1), 0, call(name)); else if (k < .2) out.splice(ri(out.length + 1), 0, move());
      for (const y of out) if (blocks[y].opcode === 'control_if') delete blocks[y].inputs.SUBSTACK2;
      return out; };
    const step = () => rnd() < .8 ? num(1) : rnd() < .5 ? num(2) : d();
    const loop = inner => { const kind = ri(6), before = rnd() < .4, go = [add('i', step())];
      const inside = before ? [...go, ...inner] : [...inner, ...go], from = set('i', rnd() < .75 ? num(before ? 0 : 1) : pick([d, () => num(ri(3)), () => num(size + ri(4))])());
      if (kind === 0) return [B('control_for_each', { VALUE: end(), SUBSTACK: [2, chain([...inner, ...stop(80)])] }, f('VARIABLE', 'i'))];
      if (kind < 3) return [from, B('control_repeat', { TIMES: end(), SUBSTACK: [2, chain(risky ? [...inside, ...stop(80)] : inside)] })];
      const e = end(), far = kind === 3 ? cmp('gt', i, e) : kind === 4 ? cmp('equals', i, e) : cmp('lt', i, e);
      return [from, B(kind === 5 ? 'control_while' : 'control_repeat_until', { CONDITION: far, SUBSTACK: [2, chain([...stop(60), ...inside])] })]; };
    // 内側のループが番号jを進め、外側が続きから進める形も
    const late = () => { const e = end(), up = pick([() => num(1), () => num(2), d])(); return [set('j', num(ri(2))), B('control_repeat_until', { CONDITION: cmp('gt', j, e), SUBSTACK: [2, chain([...stop(80), add('j', up)])] }), touch(j)]; };
    const inner = rnd() < .1 ? late() : rnd() < .25 ? [...(rnd() < .4 ? [set('j', rnd() < .5 ? num(1) : i)] : []), B('control_repeat', { TIMES: pick([() => num(1 + ri(3)), d, () => i, () => bin('subtract', n(), i)])(), SUBSTACK: [2, chain([touch(j), add('j', rnd() < .7 ? num(1) : d()), ...stop(80)])] })] : body(i);
    make('w' + q, ['n', 'd'], loop(inner));
    for (let k = 0; k < 4; k++) {
      const x = near(), y = tiny();
      const dirty = rnd() < .12;
      head.push(call('fill'));
      if (dirty) for (let z = 1 + ri(3); z--;) head.push(put('L', num(1 + ri(size)), text(pick(odd))));
      head.push(...['a', 'b', 'fuel'].map(z => set(z, num(0))), set('j', num(1)), set('n', x), set('d', y), call('w' + q, x, y));
      head.push(push('R', R('operator_join', { STRING1: R('operator_join', { STRING1: R('operator_join', { STRING1: v('a'), STRING2: text('/') }), STRING2: R('operator_join', { STRING1: v('b'), STRING2: v('i') }) }), STRING2: R('operator_join', { STRING1: text('/'), STRING2: [3, [13, 'L', 'L'], [10, '']] }) })));
    }
  }
  // 3つのリストが交互に伸びる。置き場所を数え違えると、隣のリストの中身を壊す
  const three = ['A', 'B', 'C'], times = () => pick([() => num(ri(9)), () => arg('n'), () => arg('d'), () => v('d'), () => len(pick(three)), () => bin('add', arg('n'), num(ri(4)))])();
  const grow = d => Array.from({ length: 1 + ri(3) }, () => { const k = rnd(), i = v(pick(['i', 'j']));
    if (k < .5 || !d) return push(pick(three), pick([i, v('a'), num(ri(99))]));
    if (k < .7) return B(rnd() < .5 ? 'control_if' : 'control_if_else', { CONDITION: cmp(pick(['lt', 'gt']), bin('mod', i, num(2 + ri(3))), num(1)), SUBSTACK: [2, chain(grow(d - 1))], SUBSTACK2: [2, chain(grow(d - 1))] });
    if (k < .9) return B('control_repeat', { TIMES: rnd() < .5 ? num(ri(6)) : v('d'), SUBSTACK: [2, chain([...grow(d - 1), add('j', num(1)), ...stop(200)])] });
    return add('a', num(1)); });
  for (let q = 0; q < 2; q++) make('g' + q, ['n', 'd'], [set('i', num(0)), B('control_repeat', { TIMES: times(), SUBSTACK: [2, chain([...grow(2), add('i', num(1)), ...stop(200)])] })]);
  for (const l of three) head.push(B('data_deletealloflist', {}, f('LIST', l)));
  for (let k = 0; k < 8; k++) { const d = num(ri(5)); head.push(set('fuel', num(0)), set('d', d), call('g' + (k & 1), num(4 + ri(24)), rnd() < .8 ? d : tiny())); }
  for (const l of three) head.push(push('R', [3, [13, l, l], [10, '']]));
  chain(head);
  for (const b of Object.values(blocks)) if (b.opcode === 'control_if') delete b.inputs.SUBSTACK2;
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries(['a', 'b', 'i', 'j', 'n', 'd', 'fuel'].map(n => [n, [n, 0]])), lists: Object.fromEntries(['L', 'R', 'A', 'B', 'C'].map(l => [l, [l, []]])), broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkReach(bw, tw, rnd, n) {
  let bad = 0, values = 0;
  for (let k = 0; k < n; k++) {
    const p = genReach(rnd), a = await tw(p, 10);
    let b; try { b = bw(p); } catch (x) { b = { R: [String(x)] }; }
    values += a.R.length;
    const at = a.R.findIndex((x, i) => String(x) !== String((b.R ?? [])[i]));
    if (at < 0 && a.R.length) continue;
    if (++bad < 4) { console.log(`REACH DIFF project ${k} w${at >> 2} call ${at & 3}\n  Scratch  ${String(a.R[at]).slice(0, 300)}\n  FastWarp ${String((b.R ?? [])[at]).slice(0, 300)}`); if (process.env.KEEP) (await import('node:fs')).writeFileSync(process.env.KEEP + '/reach' + k + '.json', JSON.stringify(p)); }
  }
  console.log(`loops near the ends of lists fuzz: ${n} projects, ${values} calls, ${bad} bad`);
  return bad || !values;
}
