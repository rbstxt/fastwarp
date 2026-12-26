import {Session} from 'node:inspector'
import {promisify} from 'node:util'
const names=new Map(),units=[],effects=new Map()
function number(m,v){if(!m.has(v))m.set(v,m.size+1);return m.get(v)}
export function analyze(project){
const ops='control_wait control_repeat_until control_while control_forever control_stop control_wait_until operator_random looks_show looks_hide looks_switchcostumeto looks_nextcostume looks_setsizeto looks_changesizeby looks_seteffectto looks_cleargraphiceffects looks_gotofrontback looks_goforwardbackwardlayers motion_goto motion_pointtowards motion_ifonedgebounce sensing_timer sensing_keypressed sensing_mousedown sensing_mousex sensing_mousey sensing_touchingobject sensing_of pen_stamp pen_clear pen_penDown pen_penUp procedures_call control_repeat control_for_each control_if control_if_else event_broadcast data_showvariable data_hidevariable looks_costumenumbername sensing_answer'.split(' ')

 for(const t of project.targets){
 const B=t.blocks,defs=new Map()
 for(const b of Object.values(B))if(b.opcode==='procedures_definition'){
 const m=B[b.inputs.custom_block[1]]?.mutation;if(!m)continue
 const u={n:units.length+1,b,B,m,defs,amt:0,self:0}
 units.push(u);defs.set(m.proccode,u)
 }
 for(const b of Object.values(B))if(b.mutation&&defs.has(b.mutation.proccode))b.mutation.proccode='U'+defs.get(b.mutation.proccode).n+' '+b.mutation.proccode
 }
 for(const u of units){
 const types=new Set;const r=new Set,w=new Set,c=new Set,e=new Set,seen=new Set
 function walk(x,d,level=0){
 if(Array.isArray(x)){if([12,13].includes(x[0]))read(x[2]);return}
 if(!u.B[x]||seen.has(x))return
 seen.add(x)
 const b=u.B[x],o=b.opcode,f=b.fields||{},v=(f.LIST||f.VARIABLE)?.[1]
 if(ops.includes(o))types.add(ops.indexOf(o)+1)
 function read(v){if(!d.has(v))r.add(number(names,v))}
 for(const [k,i] of Object.entries(b.inputs||{}))if(!k.startsWith('SUBSTACK'))walk(i[1],d,level)
 if(v){if(!/setvariable|deleteall/.test(o))read(v)
 if(/setvariable|changevariable|addto|delete|insert|replace|for_each/.test(o)){w.add(number(names,v));d.add(v)}
 if(f.LIST)e.add(1)}
 if(o==='procedures_call'){const a=+(/^U(\d+) /.exec(b.mutation.proccode)?.[1]||0);c.add(a);e.add(2)}
 if(/^pen/.test(o))e.add(3)
 if(/^(motion|looks)/.test(o))e.add(4)
 if(/random/.test(o))e.add(5)
 if(/^sensing/.test(o))e.add(6)
 if(/wait|forever|until|stop|clone|broadcast/.test(o))e.add(7)
 if(!/^(data|pen|motion|looks|procedures|control|operator|argument|sensing)/.test(o))e.add(8)
 if(/repeat|until|forever|while|for_each/.test(o)){u.loops=(u.loops||0)+1}
 for(const k of ['SUBSTACK','SUBSTACK2'])walk(b.inputs?.[k]?.[1],new Set(d),level+1)
 walk(b.next,d,level)
 }
 walk(u.b.next,new Set)
 console.log("OPS",u.n,+ (String(u.m.warp)==="true"),JSON.parse(u.m.argumentids).length,[...c].join(".")||0,...types)
 u.row=[r,w,c,e].map(s=>[...s].join('.')||'0')
 }
}
const S=new Session();S.connect()
const post=promisify(S.post.bind(S))
export async function start(){await post('Profiler.enable');await post('Profiler.setSamplingInterval',{interval:100});await post('Profiler.start')}
export async function stop(id,ms){
 const {profile}=await post('Profiler.stop'),nodes=new Map(profile.nodes.map(n=>[n.id,n]))
 let total=0
 function visit(i,stack){
 const n=nodes.get(i),f=n.callFrame.functionName,m=/^U(\d+) /.exec(f)
 if(m)stack=[...stack,+m[1]]
 const k=n.hitCount||0
 if(stack.length){for(const x of new Set(stack))units[x-1].amt+=k;units[stack.at(-1)-1].self+=k}
 if(f!=='(idle)')total+=k
 for(const child of n.children||[])visit(child,stack)
 }
 visit(1,[])
 console.log('RESULT',id,ms.toFixed(4),total,units.length)
 for(const u of units.sort((a,b)=>b.amt-a.amt).slice(0,5))console.log('PROC',id,u.n,(100*u.amt/total).toFixed(2),(100*u.self/total).toFixed(2),u.loops||0,...u.row)
 S.disconnect()
}
export {names}
