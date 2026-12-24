// Statements (as shapes, see shapes.mjs) that write a variable or list, or move a sprite, each with the kinds of blocks around it.
// usage: touches.mjs DIR SPRITE WHAT     WHAT: a name of a variable or list, or a regular expression of opcodes in slashes
import fs from 'node:fs'; import path from 'node:path';
const [,,dir,sprite,what]=process.argv,p=JSON.parse(fs.readFileSync(path.join(dir,'project.json'),'utf8')),ids=new Map(),ops=/^\/(.*)\/$/.exec(what),seen=new Map();
const short=(k,id)=>{const key=k+id;if(!ids.has(key))ids.set(key,k+ids.size);return ids.get(key);};
for(const t of p.targets){const B=t.blocks;if(sprite!=='*'&&t.name!==sprite)continue;
 const prim=a=>a[0]===12?short('v',a[2]):a[0]===13?short('l',a[2]):(typeof a[1]==='string'&&a[1]!==''&&isFinite(a[1]))||typeof a[1]==='number'?'#':`"${String(a[1]).length}`;
 const show=id=>{const b=B[id];if(Array.isArray(b))return prim(b);if(!b)return '-';
  const f=Object.entries(b.fields??{}).map(([k,v])=>k==='VARIABLE'?short('v',v[1]):k==='LIST'?short('l',v[1]):k==='VALUE'?short('a',v[0]):v[0]);
  const i=Object.entries(b.inputs??{}).filter(([k])=>!/SUBSTACK|custom_block/.test(k)).map(([,v])=>typeof v[1]==='string'?show(v[1]):v[1]?prim(v[1]):'-');
  return b.opcode.replace(/^(operator|data|control|procedures|sensing|motion|looks)_/,'')+'('+[...f,...i].join(',')+')';};
 for(const [id,b] of Object.entries(B)){if(Array.isArray(b))continue;const f=b.fields?.VARIABLE??b.fields?.LIST;
  if(ops?!new RegExp(ops[1]).test(b.opcode):!(f?.[0]===what&&/^data_(set|change|add|delete|insert|replace)/.test(b.opcode)))continue;
  const around=[];let c=id,a=b.parent;while(a&&B[a]){const x=B[a];if(x.next!==c)around.push(show(a).slice(0,90));else if(!x.parent&&x.topLevel)around.push(x.opcode+(B[x.inputs?.custom_block?.[1]]?.mutation?.warp==='true'?' warp':''));c=a;a=x.parent;}
  const s=`${t.name}: ${show(id).slice(0,300)}  IN  ${around.join(' < ')}`;seen.set(s,(seen.get(s)??0)+1);}}
for(const [s,n] of [...seen].slice(0,30))console.log('TOUCH',n,s);
// two
