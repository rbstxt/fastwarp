// sbweb.mjs ENGINE_DIR [DIST]: ScratchBenchをChromiumのFastWarpだけで1周
import fs from 'node:fs';const d=process.argv[2];const {serve}=await import(d+'/tools/ref/server.mjs');const {launch,openProject}=await import(d+'/tools/conform/common.mjs');
const s=await serve(),br=await launch();const {page,errors}=await openProject(br,s,'bw','scratchbench');
const out=await page.evaluate(async()=>{ref.flag();const start=performance.now();let due=start,threads=1;while(threads&&performance.now()-start<100000){({threads}=await ref.step(1,{gpu:false}));due=Math.max(due+1000/30,performance.now());await new Promise(d=>setTimeout(d,due-performance.now()))}return ref.list('output')});
for(const l of out)console.log('[PROJECT] '+l);console.error(errors);await br.close();s.close();process.exit();
