// bn.mjs dist 作品.sb3… : 1つだけ残した計測を動かし、結果のリストを出す
import fs from 'fs';
const H = (fs.existsSync(process.argv[2] + '/web') ? fs.realpathSync(process.argv[2]) + '/web' : import.meta.dirname + '/eng/web') + '/host/';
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
  // 見出しの次の行に、残した計測の結果が出るまで進める
  while (performance.now() - t < 20000 && stage.listLength(list) < 2) {
    runtime.step();
    await new Promise(r => setTimeout(r, 0));
  }
  const row = String(stage.readListItems(list, 1, 1)[0]).split('|').map(x => x.trim());
  console.log(file.split('/').pop().padEnd(18), row[0], '最速', Number(row[4]).toFixed(2), '平均', Number(row[3]).toFixed(2), '検算', row[5]);
}
process.exit(0);
