function makeBuilder(vars, lists) {
  const blocks = {};
  let nextId = 0;
  const B = (opcode, inputs = {}, fields = {}, extra = {}) => {
    const id = 'p' + nextId++;
    blocks[id] = { opcode, inputs, fields, parent: null, next: null, shadow: false, topLevel: false, ...extra };
    return id;
  };
  const chain = (...ids) => {
    const flat = ids.flat().filter(Boolean);
    for (let i = 1; i < flat.length; i++) {
      let tail = flat[i - 1];
      while (blocks[tail].next) tail = blocks[tail].next;
      blocks[tail].next = flat[i];
      blocks[flat[i]].parent = tail;
    }
    return flat[0] ?? null;
  };
  const num = x => [1, [4, String(x)]];
  const str = x => [1, [10, String(x)]];
  const v = name => [3, [12, name, 'id_' + name], [10, '']];
  const R = (opcode, inputs = {}, fields = {}) => [3, B(opcode, inputs, fields), [10, '']];
  const C = (opcode, inputs = {}, fields = {}) => [2, B(opcode, inputs, fields)];
  const op = (name, a, b) => R('operator_' + name, { NUM1: a, NUM2: b });
  const cmp = (name, a, b) => C('operator_' + name, { OPERAND1: a, OPERAND2: b });
  const not = a => C('operator_not', { OPERAND: a });
  const and = (a, b) => C('operator_and', { OPERAND1: a, OPERAND2: b });
  const or = (a, b) => C('operator_or', { OPERAND1: a, OPERAND2: b });
  const lf = name => ({ LIST: [name, 'id_' + name] });
  const vf = name => ({ VARIABLE: [name, 'id_' + name] });
  const item = (list, idx) => R('data_itemoflist', { INDEX: idx }, lf(list));
  const find = (list, val) => R('data_itemnumoflist', { ITEM: val }, lf(list));
  const set = (name, val) => B('data_setvariableto', { VALUE: val }, vf(name));
  const add = (name, val) => B('data_changevariableby', { VALUE: val }, vf(name));
  const push = (list, val) => B('data_addtolist', { ITEM: val }, lf(list));
  const rep = (list, idx, val) => B('data_replaceitemoflist', { INDEX: idx, ITEM: val }, lf(list));
  const delAll = list => B('data_deletealloflist', {}, lf(list));
  const if_ = (cond, body) => B('control_if', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const ifelse = (cond, a, b) => B('control_if_else', { CONDITION: cond, SUBSTACK: [2, chain(a)], SUBSTACK2: [2, chain(b)] });
  const repeat = (times, body) => B('control_repeat', { TIMES: times, SUBSTACK: [2, chain(body)] });
  const until = (cond, body) => B('control_repeat_until', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const while_ = (cond, body) => B('control_while', { CONDITION: cond, SUBSTACK: [2, chain(body)] });
  const defProc = (name, body, warp = true) => {
    const mutation = { tagName: 'mutation', children: [], proccode: name, argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: String(warp) };
    const proto = B('procedures_prototype', {}, {}, { shadow: true, mutation });
    const def = B('procedures_definition', { custom_block: [1, proto] }, {}, { topLevel: true });
    blocks[proto].parent = def;
    chain(def, body);
    return () => B('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: name, argumentids: '[]', warp: String(warp) } });
  };
  const build = body => {
    const run = defProc('run', body, true);
    const flag = B('event_whenflagclicked', {}, {}, { topLevel: true });
    chain(flag, run());
    return {
      targets: [{
        isStage: true, name: 'Stage',
        variables: Object.fromEntries(Object.entries(vars).map(([k, val]) => ['id_' + k, [k, val]])),
        lists: Object.fromEntries(Object.entries(lists).map(([k, val]) => ['id_' + k, [k, val]])),
        broadcasts: {}, blocks, comments: {}, currentCostume: 0,
        costumes: [{ name: 'c', assetId: 'cd21514d0531fdffb22204e0ec5ed84a', md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg', dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0 }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
      }],
      monitors: [], extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };
  };
  return { B, chain, num, str, v, R, C, op, cmp, not, and, or, item, find, set, add, push, rep, delAll, if_, ifelse, repeat, until, while_, defProc, build };
}
import fs from 'node:fs';
const N=200, seq=Array.from({length:N},(_,i)=>i+1);
{
const {B,chain,R,op,v,num,item,set,add,repeat,rep,build}=makeBuilder({i:0,j:0,dx:0,dy:0,d:0},{x:seq,y:seq,a:seq,b:seq,c:seq,e:seq});
const mutation={tagName:'mutation',children:[],proccode:'update %s',argumentids:'["arg"]',argumentnames:'["factor"]',argumentdefaults:'[""]',warp:'true'};
const proto=B('procedures_prototype',{}, {},{shadow:true,mutation});
const arg=()=>R('argument_reporter_string_number',{}, {VALUE:['factor',null]});
chain(B('procedures_definition',{custom_block:[1,proto]}, {},{topLevel:true}),['a','b','c','e'].map((l,i)=>rep(l,v('j'),op(i%2?'subtract':'add',item(l,v('j')),op('multiply',v(i<2?'dx':'dy'),arg())))));
const sq=k=>op('multiply',v(k),v(k));
const p=build([set('i',num(0)),repeat(num(N),[add('i',num(1)),set('j',num(0)),repeat(num(N),[add('j',num(1)),...['x','y'].map(k=>set('d'+k,op('subtract',item(k,v('j')),item(k,v('i'))))),set('d',R('operator_mathop',{NUM:op('add',sq('dx'),sq('dy'))},{OPERATOR:['sqrt',null]})),B('procedures_call',{arg:op('divide',num(1),op('add',num(1),v('d')))},{},{mutation})])])]);
fs.writeFileSync('dist/pairs.json',JSON.stringify(p));
}
{
const {B,chain,R,v,num,add,repeat,build}=makeBuilder({k:0},{});
const p=build([repeat(num(N),[add('k',num(1)),B('control_create_clone_of',{CLONE_OPTION:[1,B('control_create_clone_of_menu',{}, {CLONE_OPTION:['_myself_',null]},{shadow:true})]})])]);
const s=p.targets[0];Object.assign(s,{isStage:false,name:'Dots',x:0,y:0,size:100,direction:90,visible:true,layerOrder:1,rotationStyle:'all around'});
chain(B('event_whenbroadcastreceived',{}, {BROADCAST_OPTION:['move','msg']},{topLevel:true}),add('k',num(1)),B('looks_seteffectto',{VALUE:v('k')},{EFFECT:['COLOR',null]}),B('looks_setsizeto',{SIZE:v('k')}),B('motion_gotoxy',{X:v('k'),Y:v('k')}),B('looks_show'));
const b=makeBuilder({},{});const stage=b.build([]).targets[0];stage.broadcasts={msg:'move'};b.chain(b.B('event_whenflagclicked',{},{},{topLevel:true}),b.B('control_forever',{SUBSTACK:[2,b.B('event_broadcast',{BROADCAST_INPUT:[1,[11,'move','msg']]})]}));
p.targets.unshift(stage);fs.writeFileSync('dist/dots.json',JSON.stringify(p));
}
