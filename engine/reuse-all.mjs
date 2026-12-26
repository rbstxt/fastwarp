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


import {createHash} from 'node:crypto'
const FRAMES=+process.env.FRAMES||300
const num=new Uint8Array(8),nv=new DataView(num.buffer)
function put(h,v){ if(typeof v==='number'){nv.setFloat64(0,v===v?v:NaN);h.update(num)}else h.update(typeof v+String(v)+'\0') }
function pen(r,h){const m=new DataView(r.memory.buffer);[40,64,12].forEach((stride,k)=>{const c=r.cmdPtr+12*k,n=m.getUint32(c+4,true);h.update(new Uint8Array(r.memory.buffer,m.getUint32(c,true),stride*n))})}
const out={}
for(const mode of (process.env.MODES||'off,reuse,checkReuse,off2').split(',')){
 let seed=1,time=1e6
 const env={log(){},now:()=>1.7e12+time,perfNow:()=>Math.floor(performance.now()*10)/10,random:()=>(seed=seed*16807%2147483647)/2147483647,[mode]:true}
 let where='load',marks=[],ms=0,per=[],hitAt=[]
 try{
 const {runtime,info}=await loadProjectData({projectBytes:read(dir+'/project.json'),assetBytes:async a=>fs.existsSync(dir+'/assets/'+a)?read(dir+'/assets/'+a):null,rtBytes:read('dist/rt.wasm'),bwcBytes:read('dist/bwc.wasm'),renderer:Object.assign(fallback(null),{isBehind:()=>false}),audio:new Audio({headless:true}),monitors:null,env})
 const ctx={runtime,interval:1000/(recording?.framerate||30)};let next=0,h=null
 runtime.scheduler.timer={start(){},time:()=>0,timeElapsed:()=>0}
 const draw=runtime.drawFrame.bind(runtime);runtime.drawFrame=()=>{if(h)pen(runtime,h);draw()}
 setupBWInput(ctx,recording);if(!recording)runtime.greenFlag()
 for(let f=0;f<FRAMES;f++){where=f;ctx.frame=f;runtime.scheduler.passLimit=recording?.passes[f]??1
  while(recording&&recording.inputs[next]?.frame<=f)ctx.apply(recording.inputs[next++]);ctx.mouseHold()
  const start=performance.now();runtime.step();if(f>=60)ms+=performance.now()-start
  time+=ctx.interval
 }
 console.log("TIME",id,FRAMES,ms/(FRAMES-60))
 }catch(e){console.log("FAIL",id,where)}
}
