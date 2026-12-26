import fs from 'node:fs'
import {loadProjectData} from './web/host/loader.js'
import fallback from './web/host/fallback-renderer.js'
import Audio from './web/host/audio.js'
const [id,dir,rec]=process.argv.slice(2),read=fs.readFileSync,project=JSON.parse(read(dir+'/project.json')), P=[null]
const recording=rec&&fs.existsSync(rec)?JSON.parse(read(rec)):null
const DRAG_DISTANCE=3,DRAG_HOLD_MS=400
  const setupBWInput = (ctx, recording) => {
    const runtime = ctx.runtime;
    const input = runtime.input;
    const mouse = ctx.mouse = { press: null, target: null, start: null, sprite: null };
    const pointer = (x, y) => {
      input.mouseCanvas(x + runtime.stageWidth / 2, runtime.stageHeight / 2 - y);
    };
    const inStage = (x, y) =>
      x > -runtime.stageWidth / 2 && x < runtime.stageWidth / 2 &&
      y > -runtime.stageHeight / 2 && y < runtime.stageHeight / 2;
    const pick = (x, y) => {
      pointer(x, y);
      const target = input.pick(x + runtime.stageWidth / 2, runtime.stageHeight / 2 - y);
      return target && !target.disposed ? target : null;
    };
    const startDrag = (x, y) => {
      const target = pick(x, y);
      if (!target || target.isStage || !target.draggable) return;
      runtime.layer(target, 0, 0);
      target.dragging = true;
      Object.assign(mouse, { target, start: { x, y }, sprite: { x: target.x, y: target.y } });
    };
    const click = (x, y, down) => {
      if (!inStage(x, y)) return;
      const target = pick(x, y);
      if (!target) return;
      if (down ? !target.draggable : target.draggable) runtime.startHats('click', null, target);
    };
    ctx.apply = event => {
      switch (event.type) {
        case 'greenFlag': return runtime.greenFlag();
        case 'stop': return runtime.stopAll();
        case 'turbo': return;
        case 'key': return input.key(event.key, event.down);
        case 'wheel': return input.wheel(event.dy);
        case 'answer': return runtime.submitAnswer(String(event.text));
        case 'variable': {
          const target = event.target === null
            ? runtime.getTargetForStage()
            : runtime.getSpriteTargetByName(event.target);
          const entry = target && (target.info.variables || []).find(v => v.id === event.id);
          if (entry) target.writeVariable(entry, event.value);
          return;
        }
        case 'mouse': {
          pointer(event.x, event.y);
          if (!('down' in event)) {
            if (mouse.press && mouse.target === null) {
              if (Math.hypot(event.x - mouse.press.x, event.y - mouse.press.y) > DRAG_DISTANCE) {
                startDrag(event.x, event.y);
                mouse.press = null;
              }
            } else if (mouse.target !== null) {
              const target = mouse.target;
              if (!target.disposed) {
                const x = event.x - mouse.start.x + mouse.sprite.x;
                const y = event.y - mouse.start.y + mouse.sprite.y;
                runtime.rt.rt_goto_forced(target.ptr, x, y);
              }
            }
            return;
          }
          const previous = input.isDown;
          input.isDown = !!event.down;
          runtime.values.writeI32(runtime.ioPtr + 16, input.isDown ? 1 : 0);
          if (previous === input.isDown) return;
          if (event.down) {
            if (event.button === 0 || event.button === undefined) {
              mouse.press = { x: event.x, y: event.y, frame: ctx.frame };
            }
            click(event.x, event.y, true);
          } else {
            mouse.press = null;
            const dragged = mouse.target !== null;
            if (!dragged) click(event.x, event.y, false);
            if (mouse.target !== null) {
              if (!mouse.target.disposed) mouse.target.dragging = false;
              mouse.target = null;
            }
          }
          return;
        }
      }
    };
    ctx.mouseHold = () => {
      const holdFrames = Math.ceil(DRAG_HOLD_MS / ctx.interval);
      if (mouse.press && mouse.target === null && ctx.frame - mouse.press.frame >= holdFrames) {
        startDrag(mouse.press.x, mouse.press.y);
        mouse.press = null;
      }
    };
    // The pointer starts at the middle of the stage; touching tests use the same pointer.
    pointer(0, 0);
  };
let serial=0
for(const t of project.targets){
 const B=t.blocks, defs=new Map()
 for(const b of Object.values(B))if(b.opcode==='procedures_definition'){
 const m=B[b.inputs.custom_block[1]].mutation
 defs.set(m.proccode,{b,m})
 }
 for(const {b,m} of defs.values()){
 if(String(m.warp)!=='true')continue
 const p={i:P.length,r:new Set,w:new Set,bad:false,s:false,h:[],n:0,k:[0,0,0],ms:0},seen=new Set
 P.push(p)
 function walk(x){
 if(Array.isArray(x)){if([12,13].includes(x[0]))p.r.add(x[2]);return}
 if(!B[x]||seen.has(x))return
 seen.add(x)
 const a=B[x],o=a.opcode,f=a.fields||{},v=(f.LIST||f.VARIABLE)?.[1]
 if(v){
 if(/setvariable|changevariable|addto|delete|insert|replace|for_each/.test(o))p.w.add(v)
 if(!/setvariable|deleteall/.test(o))p.r.add(v)
 }
 if(/^(motion|pen|looks)_/.test(o))p.s=true
 if(!/^(motion|pen|looks|data|operator|argument|procedures|control)_/.test(o)||/random|wait|stop|clone|forever|broadcast|backdrop|Backdro|say|think|layer|Layer|showvariable|hidevariable|showlist|hidelist|^motion_(goto$|pointtowards|glide|ifonedgebounce)/.test(o))p.bad=true
 if(o==='procedures_call')walk(defs.get(a.mutation.proccode)?.b.next)
 for(const i of Object.values(a.inputs||{}))walk(i[1])
 walk(a.next)
 }
 walk(b.next)
 }
 let idx=P.length-[...defs.values()].filter(({m})=>String(m.warp)==='true').length
 for(const {b,m} of defs.values()){
 if(String(m.warp)!=='true')continue
 const p=P[idx++],names=JSON.parse(m.argumentnames||'[]'),types=m.proccode.match(/%[bsn]/g)||[]
 p.a=names.length
 if(process.env.FOCUS && !process.env.FOCUS.split(",").includes(String(p.i)))continue
 let last=b
 while(B[last.next])last=B[last.next]
 function log(after,val,level){
 const x='__probe'+serial++
 B[x]={opcode:'procedures_call',parent:null,next:after.next,inputs:{arg0:val},fields:{},mutation:{tagName:'mutation',children:[],proccode:'\u200b\u200b'+level+'\u200b\u200b %s',argumentids:'["arg0"]',warp:'true'}}
 after.next=x
 }
 log(last,[1,[4,String(p.i)]],'error')
 log(b,[1,[4,String(p.i)]],'log')
 names.forEach((name,j)=>{
 const x='__arg'+serial++
 B[x]={opcode:'argument_reporter_'+(types[j]==='%b'?'boolean':'string_number'),inputs:{},fields:{VALUE:[name,null]},next:null}
 log(b,[2,x],'warn')
 })
 }
}
const stack=[],args=[],bits=new Float64Array(1),u=new BigUint64Array(bits.buffer)
function val(x){if(typeof x!=='number')return x;bits[0]=x;return u[0]}
let keyMs=0;let total=0,start,save=0,calls=0
function tick();const mark=performance.now(){let dt=performance.now()-start;total+=dt;if(stack.at(-1)?.hit)save+=dt}
function log(level,x,t){
 tick();const mark=performance.now()
 if(level==='warn')args.push(val(x))
 else if(level==='log'){
 const p=P[+x];if(!p)throw Error('marker')
 p.n++;calls++
 const a=args.splice(0)
 if(p.s)a.push(...new BigUint64Array(runtime.memory.buffer,t.ptr,23))
 if(!p.entries)p.entries=[...p.r].map(v=>{for(const z of [t,runtime.targets[0]])for(const l of [false,true]){
 const e=(l?z.info.lists:z.info.variables).find(e=>e.id===v)
 if(e)return [z===t,e,l]
 }p.bad=true;return null}).filter(Boolean)
 for(const [own,e,l] of p.entries){
 const z=own?t:runtime.targets[0]
 if(l){const n=z.listLength(e);a.push(n);const mem=runtime.memory.buffer,h=new Uint32Array(mem,z.variableAddress(e),4)
 if(h[3]&1){a.push(Buffer.from(new Uint8Array(mem,h[0],8*n)));continue}
 if(n>30000){p.bad=true;continue}
 for(const y of z.readListItems(e,0,n))a.push(val(y))
 }else a.push(val(z.readVariable(e)))
 }
 const j=p.h.findIndex(b=>a.length===b.length&&a.every((v,i)=>v===b[i]||(Buffer.isBuffer(v)&&Buffer.isBuffer(b[i])&&v.equals(b[i]))))
 ;[1,4,16].forEach((n,i)=>{if(j>=0&&j<n)p.k[i]++})
 stack.push({p,a,time:total,hit:stack.at(-1)?.hit||(!p.bad&&j>=0)})
 }else{
 const q=stack.pop()
 if(!q||q.p.i!==+x){stack.length=0;start=performance.now();return}
 q.p.ms+=total-q.time;q.p.h.unshift(q.a);q.p.h.length=Math.min(16,q.p.h.length)
 }
 keyMs+=performance.now()-mark;start=performance.now()
}
const {runtime}=await loadProjectData({projectBytes:Buffer.from(JSON.stringify(project)),assetBytes:async a=>fs.existsSync(dir+'/assets/'+a)?read(dir+'/assets/'+a):null,rtBytes:read('dist/rt.wasm'),bwcBytes:read('dist/bwc.wasm'),renderer:fallback(null),audio:new Audio({headless:true}),monitors:null,env:{log}})
const ctx={runtime,interval:1000/(recording?.framerate||30)};let next=0,f=0
if(recording){setupBWInput(ctx,recording);runtime.scheduler.timer={start(){},time:()=>0,timeElapsed:()=>0}}
else runtime.greenFlag()
const begin=performance.now(),epoch=Date.now()
for(;f<Math.min(180,recording?.frames??180)&&performance.now()-begin<15000&&calls<500000;f++){
 if(recording)Date.now=()=>epoch+Math.floor(f*ctx.interval)
 if(recording){ctx.frame=f;runtime.scheduler.passLimit=recording.passes[f]??1
 while(recording.inputs[next]?.frame<=f)ctx.apply(recording.inputs[next++]);ctx.mouseHold()}
 start=performance.now();runtime.step();tick()
 if(stack.length){for(const q of stack)q.p.bad=true;stack.length=0}
 await new Promise(r=>setImmediate(r))
}
const pct=x=>+(100*x/total).toFixed(3)
console.log('RESULT',id,f,calls,pct(save),+!!recording,total.toFixed(3),keyMs.toFixed(3))
for(const p of P.slice(1))if(p.n)console.log('PROC',id,p.i,pct(p.ms),p.n,...p.k,p.a,p.r.size,p.w.size,+p.s,+p.bad)
process.exit()
