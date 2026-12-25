// node precheck.mjs <dist dir | https://site> [path…] : ページを開きエラーを数える
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PW);
const [t,...paths]=process.argv.slice(2); let base=t, srv;
if(!t.startsWith('http')){const M={'.js':'text/javascript','.wasm':'application/wasm','.html':'text/html','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'};
 srv=http.createServer((q,r)=>{let p=path.join(t,decodeURIComponent(new URL(q.url,'http://x').pathname)); if(fs.existsSync(p)&&fs.statSync(p).isDirectory())p=path.join(p,'index.html'); if(!fs.existsSync(p)&&fs.existsSync(p+'.html'))p+='.html'; if(!fs.existsSync(p)){r.writeHead(404);return r.end()} r.writeHead(200,{'content-type':M[path.extname(p)]||'application/octet-stream'}); fs.createReadStream(p).pipe(r)}).listen(0); base='http://127.0.0.1:'+srv.address().port}
const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
for(const p of paths.length?paths:['/editor']){const pg=await b.newPage(); const e=[]; pg.on('pageerror',x=>e.push(String(x).slice(0,200))); pg.on('console',m=>m.type()=='error'&&e.push('console '+m.text().slice(0,200)));
 const s=Date.now(); const r=await pg.goto(base+p,{waitUntil:'load',timeout:30000}); await pg.waitForTimeout(7000); await pg.screenshot({path:`${process.env.OUT||'.'}/pre${paths.indexOf(p)}.png`}); console.log(p,r.status(),(Date.now()-s)+'ms','errors',e.length,e.slice(0,4)); await pg.close()}
await b.close(); srv?.close(); process.exit(0)
