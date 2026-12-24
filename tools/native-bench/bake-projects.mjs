// Downloads ScratchBench's recorded projects and bakes their recordings in, with scratch-bench's own code
// (src/fetch-projects.ts and src/bake.ts, written for Bun). Used by projects.mjs; prints one JSON line.
// usage: bun tools/native-bench/bake-projects.mjs CLONE-OF-SCRATCH-BENCH [id...]
import fs from 'node:fs';
import path from 'node:path';

const [clone, ...ids] = process.argv.slice(2);
const {manifest, bakeProjects, projectFile} = await import(path.resolve(clone, 'src/projects.ts'));
const {fetchProjects} = await import(path.resolve(clone, 'src/fetch-projects.ts'));
const {unzip} = await import(path.resolve(clone, 'src/sb3.ts'));
const wanted = manifest().filter(p => !ids.length || ids.includes(p.id));
await fetchProjects(wanted, line => console.error(line));
// Not fetched: not baked. With ids given, projects fetched earlier are left out of the answer.
const baked = bakeProjects(line => console.error(line)).filter(p => wanted.some(w => w.id === p.id));
// What of the project a runtime without a renderer cannot do: such scripts take another path than in the recording.
const SEES = /^(sensing_touching|sensing_coloris|pen_|videoSensing_|motion_ifonedgebounce)/;
for (const p of baked) {
    const project = JSON.parse(new TextDecoder().decode(unzip(fs.readFileSync(projectFile(p.id))).get('project.json')));
    p.needsRenderer = {};
    for (const t of project.targets) for (const b of Object.values(t.blocks)) if (SEES.test(b?.opcode)) p.needsRenderer[b.opcode] = (p.needsRenderer[b.opcode] ?? 0) + 1;
}
console.log(JSON.stringify({baked, missing: wanted.filter(w => !baked.some(p => p.id === w.id)).map(w => ({id: w.id, title: w.title}))}));
