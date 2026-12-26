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

import {names,analyze} from './profile.mjs'
analyze(project)
if(recording)console.log('INPUT',id,recording.frames,...recording.inputs.slice(0,12).map(i=>i.frame))
for(const mode of ['checkReuse','off','reuse']){
let seed=1
const env={log(){},random:()=> (seed=seed*16807%2147483647)/2147483647,[mode]:true}
const {runtime,timing,info}=await loadProjectData({projectBytes:read(dir+'/project.json'),assetBytes:async a=>fs.existsSync(dir+'/assets/'+a)?read(dir+'/assets/'+a):null,rtBytes:read('dist/rt.wasm'),bwcBytes:read('dist/bwc.wasm'),renderer:fallback(null),audio:new Audio({headless:true}),monitors:null,env})
const ctx={runtime,interval:1000/(recording?.framerate||30)}
let next=0,ms=0,frames=0
if(recording){setupBWInput(ctx,recording);runtime.scheduler.timer={start(){},time:()=>0,timeElapsed:()=>0}}
else runtime.greenFlag()
for(let f=0;f<240;f++){
 if(recording){ctx.frame=f;runtime.scheduler.passLimit=recording.passes[f]??1
 while(f<2&&recording.inputs[next]?.frame<=f)ctx.apply(recording.inputs[next++]);ctx.mouseHold()}
 const before=runtime.projectExports.reuse_hits?.value
 const start=performance.now();runtime.step();if(f>=60){ms+=performance.now()-start;if(runtime.projectExports.reuse_hits?.value!==before)frames++}
 await new Promise(r=>setImmediate(r))
}
console.log('RESULT',id,frames,['off','reuse','checkReuse'].indexOf(mode),240,+!!recording,(ms/180).toFixed(5),timing.compile.toFixed(3),Number(runtime.projectExports.reuse_hits?.value??0),+!!runtime.projectExports.reuse_hits)
if(info.records){
 console.log("BYTES",id,runtime.values.readI32(info.records),info.recordBytes)
 const mem=new DataView(runtime.memory.buffer),get=a=>mem.getUint32(a,true),addr={}
 for(const z of runtime.targets)for(const e of [...z.info.variables,...z.info.lists])addr[z.variableAddress(e)]=names.get(e.id)||0
 for(let d=info.records+16;d<info.records+info.recordBytes;d+=get(d+36)){
 const a=[];for(let i=0;i<get(d);i++){const h=d+768+i*64;a.push([addr[get(h)]||0,get(h+4),get(h+52),get(h+60)].join('.'))}
 if(mode==='checkReuse')for(let i=0;i<get(d);i++){
 const h=d+768+i*64,flags=get(h+4)
 if(flags&16){
 const L=get(h),V=get(h+56),v=runtime.values.readValue(V)
 const xs=runtime.values.listItems(L,0,get(L+4))
 console.log('STAMP',id,get(d+28),addr[V]||0,addr[L]||0,+Number.isFinite(v),+(typeof v==='string'),xs.length,xs.filter(x=>typeof x==='string'&&x!=='').length,get(h+60),+Number.isFinite(Number(v)),xs.filter(x=>typeof x==='string'&&x!==''&&Number.isFinite(Number(x))).length)
 }
}
let total=0
 const bank=get(d+56)
 if(bank)for(let k=1;k<16;k++){const slot=get(bank+k*4);if(slot){total+=get(slot+24);console.log('POS',id,get(d+28),k,get(slot+40),get(slot+24),get(slot+12),get(slot+20),get(slot+752))}}
 console.log('HITS',id,get(d+28),get(d+24),total,get(d+24)+total)
 console.log('UNIT',id,get(d+28),get(d+40),get(d+24),get(d+12),get(d+20),get(d+8),get(d+748),get(d+752),...a)
 }
}
}
process.exit()
