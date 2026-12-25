// Shapes of the blocks of a project that match a pattern, without its names or values. usage: shapes.mjs DIR REGEX [n]
import fs from 'node:fs'; import path from 'node:path';
const [,,dir,pat,n='40']=process.argv,re=new RegExp(pat),p=JSON.parse(fs.readFileSync(path.join(dir,'project.json'),'utf8')),count=new Map(),ids=new Map(),ops=new Map();
const short=(k,id)=>{const key=k+id;if(!ids.has(key))ids.set(key,k+ids.size);return ids.get(key);};
for(const t of p.targets){const B=t.blocks;
 const prim=a=>a[0]===12?short('v',a[2]):a[0]===13?short('l',a[2]):(typeof a[1]==='string'&&a[1]!==''&&isFinite(a[1]))||typeof a[1]==='number'?'#':`"${String(a[1]).length}`;
 const show=(id,d=0)=>{const b=B[id];if(Array.isArray(b))return prim(b);if(!b)return '-';
  const f=Object.entries(b.fields??{}).map(([k,v])=>k==='VARIABLE'?short('v',v[1]):k==='LIST'?short('l',v[1]):k==='VALUE'?short('a',v[0]):v[0]);
  const i=Object.entries(b.inputs??{}).filter(([k])=>!/SUBSTACK|custom_block/.test(k)).map(([,v])=>typeof v[1]==='string'?show(v[1],d+1):v[1]?prim(v[1]):'-');
  return b.opcode.replace(/^(operator|data|control|procedures|sensing|motion|looks)_/,'')+'('+[...f,...i].join(',')+')';};
 // The scripts that delete from lists, whole.
 const body=(k,i)=>{let o=[];for(;k;k=B[k].next){o.push(i+show(k));for(const q of ['SUBSTACK','SUBSTACK2'])if(B[k].inputs?.[q]?.[1])o.push(i+q.replace('SUBSTACK','{'),...body(B[k].inputs[q][1],i+' '));}return o;};
 for(const [id,b] of Object.entries(B))if(!Array.isArray(b)&&b.topLevel){const o=body(id,'');if(o.some(x=>/^ *(deleteoflist|insertatlist)/.test(x))&&o.length<400){const at=new Set();o.forEach((x,i)=>{if(/^ *(deleteoflist|insertatlist)/.test(x))for(let j=i-6;j<=i+4;j++)at.add(j);});console.log('SCRIPT '+o.length);o.forEach((x,i)=>{if(at.has(i))console.log('S '+x.slice(0,170));});}}
 for(const [id,b] of Object.entries(B)){if(Array.isArray(b))continue;ops.set(b.opcode,(ops.get(b.opcode)??0)+1);
  const parent=b.parent&&B[b.parent],value=parent&&Object.entries(parent.inputs??{}).some(([k,v])=>v[1]===id&&!/SUBSTACK/.test(k));
  if(value)continue;const s=show(id);if(re.test(s)){const w=s.slice(0,420);count.set(w,(count.get(w)??0)+1);}}}
console.log('ops',[...ops].sort((a,b)=>b[1]-a[1]).slice(0,60).map(x=>x.join(' ')).join(', '));
for(const [s,c] of [...count].sort((a,b)=>b[1]-a[1]).slice(0,+n))console.log('SHAPE',c,s);
const kinds={};for(const t of p.targets)for(const c of t.costumes){const f=path.join(dir,'assets',c.md5ext),g=[f,path.join(dir,c.md5ext)].find(x=>fs.existsSync(x));let k=c.dataFormat;if(g){const b=fs.readFileSync(g);if(k==='png'){let a=8;const ch=new Set();while(a<b.length){ch.add(b.toString('latin1',a+4,a+8));a+=12+b.readUInt32BE(a);}k+=' '+[...ch].join('/')+` type${b[25]} depth${b[24]}`;}if(k==='svg'){const s=b.toString();k+=['<image','gradient','<text','<path','jpeg'].filter(x=>s.toLowerCase().includes(x)).join(' ');}}
 k+=` res${c.bitmapResolution??1}`;kinds[k]=(kinds[k]??0)+1;}
console.log('COSTUMES',JSON.stringify(kinds));
// December 25
