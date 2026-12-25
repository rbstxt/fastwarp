// 小さなカスタムブロックを互いに呼び合う作品を乱数で作り、本家のインタープリターと比べる。
// コンパイラは小さなものを呼ばずにその場に書き(inline_small)、変数をループの間もローカルに置く。
export function genHelpers(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'h' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0] ?? null; };
  const f = (k, n) => ({ [k]: [n, n] }), X = (o, i, g) => [3, B(o, i, g), [10, '']], num = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']];
  const vars = ['a', 'b', 'c'], lists = ['L', 'M'], odd = [0, 1, 2, 3, -1, 0.5, '', 'x', '7', '-0', 'Infinity'];
  const P = Array.from({ length: 2 + ri(4) }, (_, i) => ({ code: `h${i}`, args: ['p', 'q'].slice(0, ri(3)), ids: [`${i}p`, `${i}q`] }));
  const E = (d, a) => pick([...(a.length ? [() => X('argument_reporter_string_number', {}, { VALUE: [pick(a), null] }), () => X('argument_reporter_string_number', {}, { VALUE: [pick(a), null] })] : []), () => v(pick(vars)), () => v(pick(vars)), () => num(pick(rnd() < 0.8 ? [0, 1, 2, 3, 5] : odd)),
    () => X('data_itemoflist', { INDEX: d > 0 ? E(d - 1, a) : v(pick(vars)) }, f('LIST', pick(lists))), () => X('data_lengthoflist', {}, f('LIST', pick(lists))),
    ...(d > 0 ? [0, 1, 2].map(() => () => X('operator_' + pick(['add', 'subtract', 'multiply', 'mod', 'add']), { NUM1: E(d - 1, a), NUM2: E(d - 1, a) })) : []), ...(d > 0 ? [() => X('operator_mathop', { NUM: E(d - 1, a) }, { OPERATOR: [pick(['abs', 'floor', 'sqrt']), null] }), () => X('operator_join', { STRING1: E(d - 1, a), STRING2: E(d - 1, a) }), () => X('operator_letter_of', { LETTER: E(d - 1, a), STRING: E(d - 1, a) })] : [])])();
  const cond = (d, a) => [2, d > 0 && rnd() < 0.3 ? B('operator_' + pick(['and', 'or']), { OPERAND1: cond(d - 1, a), OPERAND2: cond(d - 1, a) }) : B('operator_' + pick(['lt', 'gt', 'equals']), { OPERAND1: E(1, a), OPERAND2: E(0, a) })];
  const mutation = p => ({ tagName: 'mutation', children: [], proccode: p.code + ' %s'.repeat(p.args.length), argumentids: JSON.stringify(p.ids.slice(0, p.args.length)), warp: 'true' });
  const call = (p, a) => B('procedures_call', Object.fromEntries(p.args.map((_, k) => [p.ids[k], E(1, a)])), {}, { mutation: mutation(p) });
  const one = (a) => pick([() => B('data_setvariableto', { VALUE: E(2, a) }, f('VARIABLE', pick(vars))), () => B('data_changevariableby', { VALUE: E(1, a) }, f('VARIABLE', pick(vars))), () => B('data_setvariableto', { VALUE: E(1, a) }, f('VARIABLE', pick(vars))),
    () => B('data_replaceitemoflist', { INDEX: E(1, a), ITEM: E(1, a) }, f('LIST', pick(lists))), () => B('data_addtolist', { ITEM: E(1, a) }, f('LIST', pick(lists))), () => B('data_deleteoflist', { INDEX: rnd() < 0.5 ? num('last') : E(0, a) }, f('LIST', pick(lists))), () => B('data_insertatlist', { INDEX: E(0, a), ITEM: E(0, a) }, f('LIST', pick(lists)))])();
  // 手続きiは番号の大きいものだけを呼ぶ。輪は、残りの回数fuelを減らすときだけ作る
  const S = (d, a, i, loops) => { const later = P.filter((_, k) => k > i); const r = rnd();
    if (r < 0.35 && later.length) return call(pick(later), a);
    if (d > 0 && r < 0.55) return rnd() < 0.5 ? B('control_if', { CONDITION: cond(1, a), SUBSTACK: [2, body(d - 1, a, i, loops)] }) : B('control_if_else', { CONDITION: cond(1, a), SUBSTACK: [2, body(d - 1, a, i, loops)], SUBSTACK2: [2, body(d - 1, a, i, loops)] });
    if (loops && d > 0 && r < 0.75) return pick([() => B('control_repeat', { TIMES: num(ri(6)), SUBSTACK: [2, body(d - 1, a, i, loops)] }), () => B('control_for_each', { VALUE: num(ri(6)), SUBSTACK: [2, body(d - 1, a, i, loops)] }, f('VARIABLE', 'e'))])();
    return one(a); };
  const body = (d, a, i, loops) => chain(Array.from({ length: 1 + ri(3) }, () => S(d, a, i, loops)));
  P.forEach((p, i) => {
    const m = mutation(p), shown = p.args.map(a => B('argument_reporter_string_number', {}, { VALUE: [a, null] }, { shadow: true }));
    const proto = B('procedures_prototype', Object.fromEntries(p.args.map((_, k) => [p.ids[k], [1, shown[k]]])), {}, { shadow: true, mutation: { ...m, argumentnames: JSON.stringify(p.args), argumentdefaults: JSON.stringify(p.args.map(() => '')) } });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def;
    const parts = [body(i === 0 ? 2 : 1, p.args, i, i === 0 || rnd() < 0.2)];
    if (rnd() < 0.3) parts.push(B('control_if', { CONDITION: [2, B('operator_gt', { OPERAND1: v('fuel'), OPERAND2: num(0) })], SUBSTACK: [2, chain([B('data_changevariableby', { VALUE: num(-1) }, f('VARIABLE', 'fuel')), call(pick(P), p.args)])] }));
    let tail = def;
    for (const k of parts) { blocks[tail].next = k; blocks[k].parent = tail; tail = k; while (blocks[tail].next) tail = blocks[tail].next; }
  });
  const log = () => [...vars, 'e', 'fuel'].map(n => B('data_addtolist', { ITEM: v(n) }, f('LIST', 'out'))).concat(lists.map(l => B('data_addtolist', { ITEM: [3, [13, l, l], [10, '']] }, f('LIST', 'out'))));
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), ...[0, 1].flatMap(() => [B('data_setvariableto', { VALUE: num(ri(6)) }, f('VARIABLE', 'fuel')), call(P[0], []), ...log()])]);
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries([['a', pick(odd)], ['b', pick([1, 2, 3])], ['c', 1], ['e', 0], ['fuel', 0]].map(([n, x]) => [n, [n, x]])), lists: { out: ['out', []], L: ['L', [3, 1, 2]], M: ['M', [pick(odd), 5, 4]] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkHelpers(bw, tw, rnd, n) {
  let bad = 0, values = 0, skipped = 0;
  for (let k = 0; k < n; k++) {
    const p = genHelpers(rnd); let a;
    // 長くなりすぎる文字列は、JavaScriptの方が扱えない
    try { a = await tw(p, 5); } catch (x) { if (!(x instanceof RangeError)) throw x; skipped++; continue; }
    if (Object.values(a).flat().some(x => String(x).length > 1e6)) { skipped++; continue; }
    let b; try { b = bw(p); } catch (x) { b = { out: [String(x)] }; }
    values += a.out.length;
    const x = JSON.stringify(a.out.map(String)), y = JSON.stringify((b.out ?? []).map(String));
    if (x !== y && ++bad < 4) { console.log(`HELPERS DIFF project ${k}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`); if (process.env.KEEP) (await import('fs')).writeFileSync(`${process.env.KEEP}/h${k}.json`, JSON.stringify(p)); }
  }
  console.log(`helpers fuzz: ${n} projects, ${values} values, ${skipped} too long, ${bad} bad`);
  return bad || !values;
}
