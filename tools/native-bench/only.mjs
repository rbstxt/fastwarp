// only.mjs NAME OUT: ScratchBench with one benchmark, 40 rounds (for local profiles)
import fs from 'node:fs'; const [,,name,out]=process.argv; const D=process.argv[4].replace(/\/*$/,'/'); const p=JSON.parse(fs.readFileSync(D+'project.json'));
for(const t of p.targets)for(const b of Object.values(t.blocks)){ if(b.opcode!=='control_repeat')continue; const s=t.blocks[b.inputs.SUBSTACK?.[1]]; const c=s?.mutation?.proccode; if(!c?.startsWith('k_'))continue; b.inputs.TIMES=[1,[6,c==='k_'+name?'40':'0']]; }
fs.mkdirSync(out,{recursive:true}); fs.writeFileSync(out+'/project.json',JSON.stringify(p)); if(!fs.existsSync(out+'/assets'))fs.symlinkSync(D+'assets',out+'/assets');
