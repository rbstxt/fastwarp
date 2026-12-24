// bn.mjs dist 作品.sb3… : 1つだけ残した計測を動かし、結果のリストを出す
import fs from 'fs';
const H = process.cwd() + '/eng/web/host/';
const {loadProjectData} = await import(H + 'loader.js'), {readSB3} = await import(H + 'zip.js');
const HostAudio = (await import(H + 'audio.js')).default, fallback = (await import(H + 'fallback-renderer.js')).default;
if (process.env.NORELAX) WebAssembly.validate = () => false;
const [dist, ...files] = process.argv.slice(2);
const wasm = n => new Uint8Array(fs.readFileSync(`${dist}/${n}.wasm`));
for (let k = 0; k < (+process.env.REPS || 2); k++) for (const file of files) {
  const project = await readSB3(new Blob([fs.readFileSync(file)]));
  const {runtime} = await loadProjectData({
    projectBytes: project.projectBytes, assetBytes: async a => (await project.assets.get(a)?.()) ?? null,
    rtBytes: wasm('rt'), bwcBytes: wasm('bwc'), renderer: fallback(null), audio: new HostAudio({headless: true}), monitors: null, env: {}
  });
  runtime.greenFlag();
  const stage = runtime.targets[0], list = stage.info.lists.find(l => l.name === 'output'), t = performance.now();
  const value = n => stage.readVariable(stage.info.variables.find(v => v.name === n));
  let quiet = 0;
  while (performance.now() - t < 8000 && quiet < 30) {
    const s = performance.now();
    runtime.step();
    quiet = performance.now() - s < 2 && value('b_n') ? quiet + 1 : 0;
    await new Promise(r => setTimeout(r, 0));
  }
  console.log(file.split('/').pop(), 'bestrate', value('b_bestrate'), 'chk', value('b_chk'), stage.readListItems(list, 0, 6).join(' | ').slice(0, 160));
}
process.exit(0);
