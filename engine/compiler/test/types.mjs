// "5"という文字列と5という数値の違いは、リストの中身を1つの文字列として読むと見える。値を変数・引数・
// リスト・演算のあいだで乱数で動かし、本家のインタープリターとまったく同じ文字列になるかを確かめる。
// 実際の作品と同じく、入力欄の中のリストは [13, 名前, id] の短い形でも書く。
export function genTypes(rnd) {
  const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'y' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const digit = () => pick(['0', '1', '2', '5', '9', '10', '1.5', 'x', '']);
  const text = x => [1, [10, x]], num = x => [1, [4, x]], V = ['a', 'b', 'c'], Ls = ['L', 'M', 'N'];
  const X = (o, i, f) => [3, B(o, i, f), [10, '']], f = (k, n) => ({ [k]: [n, n] });
  const E = (d, arg) => {
    const k = ri(d > 0 ? 9 : 5);
    if (k < 2) return text(digit());
    if (k === 2) return [3, [12, ...Array(2).fill(pick(V))], [10, '']];
    if (k === 3) return arg ? X('argument_reporter_string_number', {}, { VALUE: ['p', null] }) : text(digit());
    if (k === 4) return X('data_itemoflist', { INDEX: [1, [7, String(1 + ri(3))]] }, f('LIST', pick(Ls)));
    if (k === 5) return X('operator_add', { NUM1: E(d - 1, arg), NUM2: num(String(ri(3))) });
    if (k === 6) return X('operator_letter_of', { LETTER: num(String(1 + ri(3))), STRING: E(d - 1, arg) });
    if (k === 7) return X('operator_join', { STRING1: E(d - 1, arg), STRING2: text(pick(['', '', '3'])) });
    return X('operator_length', { STRING: E(d - 1, arg) });
  };
  const S = (d, arg) => {
    const k = ri(d > 0 ? 8 : 6), L = pick(Ls);
    if (k < 2) return B('data_setvariableto', { VALUE: E(2, arg) }, f('VARIABLE', pick(V)));
    if (k === 2) return B('data_changevariableby', { VALUE: num(String(ri(3))) }, f('VARIABLE', pick(V)));
    if (k === 3) return B('data_addtolist', { ITEM: E(2, arg) }, f('LIST', L));
    if (k === 4) return B('data_replaceitemoflist', { INDEX: [1, [7, String(1 + ri(3))]], ITEM: E(2, arg) }, f('LIST', L));
    if (k === 5) return B('data_insertatlist', { INDEX: [1, [7, String(1 + ri(3))]], ITEM: E(1, arg) }, f('LIST', L));
    const body = [2, chain(Array.from({ length: 1 + ri(3) }, () => S(d - 1, arg)))];
    if (k === 6) return B('control_repeat', { TIMES: num(String(ri(4))), SUBSTACK: body });
    return B('control_if', { CONDITION: [2, B('operator_gt', { OPERAND1: E(1, arg), OPERAND2: text('1') })], SUBSTACK: body });
  };
  // 読まれないリストも残し、数値へ戻してよい経路と混ざる作品にする
  const seen = Ls.filter(() => rnd() < .6);
  const read = L => B('data_addtolist', { ITEM: X('operator_join', { STRING1: rnd() < .7 ? [3, [13, L, L], [10, '']] : X('data_listcontents', {}, f('LIST', L)), STRING2: text('|') }) }, f('LIST', 'out'));
  const run = (n, arg) => Array.from({ length: n }, () => [S(2, arg), ...(seen.length && rnd() < .5 ? [read(pick(seen))] : [])]).flat();
  const mutation = { tagName: 'mutation', children: [], proccode: 'move %s', argumentids: '["i"]', warp: String(rnd() < .7) };
  const proto = B('procedures_prototype', { i: [1, B('argument_reporter_string_number', {}, { VALUE: ['p', null] }, { shadow: true })] }, {}, { shadow: true, mutation: { ...mutation, argumentnames: '["p"]', argumentdefaults: '[""]' } });
  const definition = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
  blocks[proto].parent = definition;
  chain([definition, ...run(4, true)]);
  const call = () => B('procedures_call', { i: E(1, false) }, {}, { mutation });
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), ...run(3, false), call(), ...run(2, false), call(), ...seen.map(read)]);
  const start = () => { const x = digit(); return rnd() < .3 && x !== '' && x !== 'x' ? Number(x) : x; };
  const assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: Object.fromEntries(V.map(v => [v, [v, start()]])),
    lists: { out: ['out', []], ...Object.fromEntries(Ls.map(l => [l, [l, Array.from({ length: ri(4) }, start)]])) }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
    sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
}
export async function checkTypes(bw, tw, rnd, n) {
  let bad = 0, values = 0, tight = 0;
  for (let k = 0; k < n; k++) {
    const p = genTypes(rnd), a = (await tw(p, 10)).out;
    let b; try { b = bw(p).out; } catch (x) { b = [String(x)]; }
    values += a.length; for (const x of a) if (/^\S{2,}\|$/.test(x)) tight++;
    if (JSON.stringify(a.map(String)) === JSON.stringify(b.map(String))) continue;
    if (++bad < 4) { const i = a.findIndex((x, j) => String(x) !== String(b[j])); console.log(`TYPES DIFF project ${k} out[${i}] Scratch ${JSON.stringify(a[i])} / FastWarp ${JSON.stringify(b[i])}`); }
  }
  console.log(`value type fuzz: ${n} projects, ${values} list texts (${tight} without spaces), ${bad} bad`);
  return bad || !tight;
}
