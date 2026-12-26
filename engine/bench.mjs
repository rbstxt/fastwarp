import fs from 'node:fs';
import {compileProject} from './web/host/loader.js';
import fallback from './web/host/fallback-renderer.js';
const counts={};
const real=WebAssembly.instantiate;
if(process.env.COUNT) WebAssembly.instantiate=function(bytes,opts){
 if(opts.h) for(const [key,f] of Object.entries(opts.h))if(typeof f==='function')opts.h[key]=(...a)=>{counts[key]=(counts[key]||0)+1;return f(...a)};
 return real(bytes,opts);
};
for(const name of ['pairs','dots']){
for(let i=0;i<12;i++){
const dir=(i%4===0||i%4===3)? '../old':'../new';
const {runtime:r,info}=await compileProject({projectBytes:fs.readFileSync('dist/'+name+'.json'),rtBytes:fs.readFileSync(dir+'/rt.wasm'),bwcBytes:fs.readFileSync(dir+'/bwc.wasm'),renderer:fallback(null,{}),audio:null});
const step=()=>{if(name==='pairs')r.greenFlag();r.step()};
r.greenFlag();for(let k=0;k<50;k++)step();
for(const k in counts)delete counts[k];
const n=name==='pairs'?200:3000;const t=performance.now();for(let k=0;k<n;k++)step();
console.log(name,dir,((performance.now()-t)*1000/n).toFixed(2),r.cloneCounter,counts);if(process.env.COUNT)break;
}}
