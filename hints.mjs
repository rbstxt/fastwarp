// 出来上がったwasmの各ifのうち、片側にだけ外部の関数の呼び出しがあるものへ、そちらが稀だという印を付ける試作
const leb=n=>{const o=[];do{let b=n&127;n>>>=7;if(n)b|=128;o.push(b)}while(n);return o};
export function hint(u){
  let p=8;const rd=()=>{let v=0,s=0,b;do{b=u[p++];v|=(b&127)<<s;s+=7}while(b&128);return v>>>0};
  let imports=0,code=0,codeEnd=0;const per=[];let count=0;
  while(p<u.length){const at=p,id=u[p++],n=rd(),e=p+n;
    if(id===2){const c=rd();for(let i=0;i<c;i++){for(let k=0;k<2;k++){const l=rd();p+=l}const k=u[p++];if(k===0){rd();imports++}else if(k===2){const f=u[p++];rd();if(f&1)rd()}else if(k===3)p+=2;else if(k===1){p++;const f=u[p++];rd();if(f&1)rd()}else if(k===4){p++;rd()}}}
    if(id===10){code=at;const c=rd();
      for(let i=0;i<c;i++){const size=rd(),start=p,end=p+size;const h=[];
        const nl=rd();for(let k=0;k<nl;k++){rd();p++}
        const st=[];
        const call=()=>{for(let i=st.length-1;i>=0;i--)if(st[i].if!=null){st[i][st[i].arm]=true;if(process.env.HINT==='1')continue;break}};
        while(p<end){const pos=p,op=u[p++];
          if(op===2||op===3||op===4||op===6){if(u[p]===0x40||u[p]>=0x60&&u[p]<128)p++;else rd();st.push(op===4?{if:pos,arm:'a'}:{if:null})}
          else if(op===5){st.at(-1).arm='b'}
          else if(op===0x0b){const x=st.pop();if(x&&x.if!=null&&!!x.a!==!!x.b){h.push([x.if-start,x.a?0:1])}}
          else if(op===0x1f){if(u[p]===0x40||u[p]>=0x60)p++;else rd();const c=rd();for(let k=0;k<c;k++){const t=u[p++];if(t<2)rd();rd()}st.push({if:null})}
          else if(op===0x0c||op===0x0d||op===0x08||op===0x07||op>=0x20&&op<=0x26||op===0xd2||op===0x3f||op===0x40)rd();
          else if(op===0x10||op===0x12){const f=rd();if(f<imports+23)call()}
          else if(op===0x11){rd();rd();call()}
          else if(op===0x0e){const c=rd();for(let k=0;k<=c;k++)rd()}
          else if(op===0x1c){const c=rd();p+=c}
          else if(op>=0x28&&op<=0x3e){rd();rd()}
          else if(op===0x41||op===0x42){while(u[p++]&128);}
          else if(op===0x43)p+=4;else if(op===0x44)p+=8;
          else if(op===0xfc){const k=rd();if(k===10||k===8||k===12||k===14)  {rd();rd()}else if(k===11||k===9||k>=13)rd()}
          else if(op===0xfd){const k=rd();if(k<=11||k===92||k===93){rd();rd()}else if(k===12||k===13)p+=16;else if(k>=21&&k<=34)p++;else if(k>=84&&k<=91){rd();rd();p++}}
          else if(op===0xd0)p++;
          else if(op<=1||op===0x0f||op===0x1a||op===0x1b||op>=0x45&&op<=0xc4||op===0xd1){}
          else throw Error('op '+op.toString(16));
        }
        if(p!==end)throw Error('end');
        h.sort((a,b)=>a[0]-b[0]);if(h.length){per.push([imports+i,h]);count+=h.length}
      }}
    p=e}
  const name=new TextEncoder().encode('metadata.code.branch_hint');
  const body=[...leb(name.length),...name,...leb(per.length)];
  for(const [f,h] of per){body.push(...leb(f),...leb(h.length));for(const [o,v] of h)body.push(...leb(o),1,v)}
  const sec=[0,...leb(body.length),...body];
  const o=new Uint8Array(u.length+sec.length);o.set(u.subarray(0,code));o.set(sec,code);o.set(u.subarray(code),code+sec.length);
  if(process.env.SAY)console.log('印',count);
  return o}
if(process.env.HINT){for(const k of ['compile','instantiate','Module']){const f=WebAssembly[k];
  const fix=b=>{if(b instanceof WebAssembly.Module)return b;const u=new Uint8Array(b.buffer??b,b.byteOffset??0,b.byteLength);return u.length>30?hint(u):b};
  WebAssembly[k]=k==='Module'?new Proxy(f,{construct:(t,[b,...r])=>new t(fix(b),...r)}):(b,...r)=>f.call(WebAssembly,fix(b),...r)}}
