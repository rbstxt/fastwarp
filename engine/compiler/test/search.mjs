// 同じリストを何度も検索する作品を乱数で作り、本物のrtで動かして本家のインタープリターと比べる。
// rtはよく検索されるリストに索引を作るので、コンパイラーがその場で書く「置き換える・最後を削除・すべて削除・追加」の
// あとに旗(INDEXED)を下ろし忘れると、古い答えが出る。usage: node search.mjs [seed] [projects]
import fs from 'node:fs';
import { tw } from './fuzz.mjs';
import { compileProject } from '../../web/host/loader.js';
import createFallbackRenderer from '../../web/host/fallback-renderer.js';
let s = +(process.argv[2] ?? 1);
const rnd = () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)];
const gen = () => {
  let id = 0; const blocks = {};
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => { const k = 'q' + id++; blocks[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra }; return k; };
  const chain = ids => { for (let i = 1; i < ids.length; i++) { blocks[ids[i - 1]].next = ids[i]; blocks[ids[i]].parent = ids[i - 1]; } return ids[0]; };
  const f = (k, n) => ({ [k]: [n, n] }), num = x => [1, [4, String(x)]], text = x => [1, [10, String(x)]], v = n => [3, [12, n, n], [10, '']];
  const words = rnd() < .5, name = () => words ? pick(['a', 'A', 'b', 'c', '敵']) + ri(20) : ri(60), op = (o, a, b) => [2, B('operator_' + o, { NUM1: a, NUM2: b })];
  const list = () => f('LIST', pick(['L', 'M'])), near = () => op('add', op('mod', v('i'), num(3 + ri(40))), num(1 + ri(3)));
  const needle = () => rnd() < .3 ? text(name()) : words ? [2, B('operator_join', { STRING1: text(pick(['a', 'b', 'c'])), STRING2: near() })] : near();
  const look = () => pick([
    () => B('data_changevariableby', { VALUE: [2, B('data_itemnumoflist', { ITEM: needle() }, list())] }, f('VARIABLE', 'sum')),
    () => B('data_changevariableby', { VALUE: [2, B('data_itemnumoflist', { ITEM: needle() }, list())] }, f('VARIABLE', 'sum')),
    () => B('control_if', { CONDITION: [2, B('data_listcontainsitem', { ITEM: needle() }, list())], SUBSTACK: [2, B('data_changevariableby', { VALUE: num(1000) }, f('VARIABLE', 'sum'))] })])();
  const loop = (n, body) => [B('data_setvariableto', { VALUE: num(ri(50)) }, f('VARIABLE', 'i')), B('control_repeat', { TIMES: num(n), SUBSTACK: [2, chain([B('data_changevariableby', { VALUE: num(1) }, f('VARIABLE', 'i')), ...body])] })];
  const at = () => rnd() < .5 ? num(1 + ri(30)) : near();
  const edit = () => pick([
    () => B('data_replaceitemoflist', { INDEX: at(), ITEM: rnd() < .5 ? text(name()) : near() }, list()), () => B('data_replaceitemoflist', { INDEX: at(), ITEM: text(name()) }, list()),
    () => B('data_deleteoflist', { INDEX: text('last') }, list()), () => B('data_deleteoflist', { INDEX: at() }, list()), () => B('data_insertatlist', { INDEX: at(), ITEM: text(name()) }, list()),
    () => B('data_addtolist', { ITEM: rnd() < .5 ? text(name()) : near() }, list())])();
  const refill = l => [B('data_deletealloflist', {}, f('LIST', l)), ...loop(20 + ri(20), [B('data_addtolist', { ITEM: rnd() < .5 ? v('i') : near() }, f('LIST', l))])];
  const some = () => [...loop(40 + ri(60), Array.from({ length: 1 + ri(3) }, look)), ...(rnd() < .15 ? refill(pick(['L', 'M'])) : Array.from({ length: ri(3) }, edit)),
    ...(rnd() < .4 ? loop(5 + ri(40), [look(), edit(), look()]) : []), B('data_addtolist', { ITEM: v('sum') }, f('LIST', 'out'))];
  const mutation = { tagName: 'mutation', children: [], proccode: 'work', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' };
  const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation }), def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true }); blocks[proto].parent = def;
  chain([def, ...Array.from({ length: 2 + ri(4) }, some).flat()]);
  chain([B('event_whenflagclicked', {}, {}, { topLevel: true }), B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'work', argumentids: '[]', warp: 'true' } })]);
  const items = () => Array.from({ length: 18 + ri(30) }, name), assetId = 'cd21514d0531fdffb22204e0ec5ed84a';
  return { targets: [{ isStage: true, name: 'Stage', blocks, variables: { i: ['i', 0], sum: ['sum', 0] }, lists: { out: ['out', []], L: ['L', items()], M: ['M', items()] }, broadcasts: {}, comments: {}, currentCostume: 0,
    costumes: [{ name: 'c', assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }], sounds: [], volume: 100, layerOrder: 0, tempo: 60 }], monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' } };
};
const [rtBytes, bwcBytes] = ['rt', 'bwc'].map(n => fs.readFileSync(new URL(`../../dist/${n}.wasm`, import.meta.url)));
let bad = 0, values = 0; const n = +(process.argv[3] ?? 200);
for (let k = 0; k < n; k++) {
  const p = gen(), a = await tw(p, 10);
  const { runtime } = await compileProject({ projectBytes: Buffer.from(JSON.stringify(p)), rtBytes, bwcBytes, renderer: createFallbackRenderer(null, {}), audio: null });
  runtime.greenFlag(); for (let i = 0; i < 10; i++) runtime.step();
  const b = {}; for (const t of runtime.targets) for (const l of t.info.lists) b[l.name] = t.readListItems(l, 0, t.listLength(l));
  for (const name of ['out', 'L', 'M']) {
    values += a[name].length; const x = JSON.stringify(a[name].map(String)), y = JSON.stringify([...b[name]].map(String));
    if (x !== y) { if (++bad < 4) console.log(`SEARCH DIFF project ${k} ${name}\n  Scratch  ${x.slice(0, 300)}\n  FastWarp ${y.slice(0, 300)}`); break; }
  }
}
console.log(`searched lists fuzz: ${n} projects, ${values} values, ${bad} bad`);
process.exit(bad || !values ? 1 : 0);
