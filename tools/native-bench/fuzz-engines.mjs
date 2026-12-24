// The three ways tools/native-bench/fuzz.mjs runs a project besides FastWarp Native itself. Each answers
// {variable or list name: value(s)} once every green-flag script has ended, or throws.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadProjectData } from '../../engine/web/host/loader.js';
import HostAudio from '../../engine/web/host/audio.js';
import createFallbackRenderer from '../../engine/web/host/fallback-renderer.js';

const root = fileURLToPath(new URL('../../', import.meta.url)), req = createRequire(import.meta.url);
console.warn = console.info = () => {}; // scratch-vm's log
export const VM = req(root + 'engine/tools/ref/dist/vm.cjs');

// scratch-vm follows `parent`, which generators and the shrinker do not keep.
export function link (p) {
  for (const { blocks } of p.targets) {
    for (const b of Object.values(blocks)) if (b.opcode) b.parent = null;
    for (const [k, b] of Object.entries(blocks)) for (const c of [b.next, ...Object.values(b.inputs ?? {}).flatMap(i => i.slice(1))]) if (typeof c === 'string' && blocks[c]) blocks[c].parent = k;
  }
  return p;
}

async function scratchVm (p, compiled) {
  const vm = new VM(); let error = null;
  vm.setCompilerOptions({ enabled: compiled });
  vm.on('COMPILE_ERROR', (t, e) => { error = e; });
  if (!compiled) officialTrig(vm);
  vm.runtime.currentStepTime = 1000 / 30;
  await vm.loadProject(JSON.stringify(link(p))); vm.greenFlag();
  for (let i = 0; i < 3000 && vm.runtime.threads.length; i++) vm.runtime._step();
  if (error) throw error;
  if (vm.runtime.threads.length) throw new Error('scripts never ended');
  return Object.fromEntries(vm.runtime.targets.flatMap(t => Object.values(t.variables)).filter(v => v.type !== 'broadcast_msg').map(v => [v.name, v.value]));
}

// The one thing in which TurboWarp's interpreter is not Scratch's: scratch-vm rounds sin, cos and tan with
// parseFloat(x.toFixed(10)) (src/blocks/scratch3_operators.js, src/util/math-util.js), TurboWarp with Math.round.
export function officialTrig (vm) {
  const primitives = vm.runtime._primitives, mathop = primitives.operator_mathop;
  const fix = x => parseFloat(x.toFixed(10)), rad = deg => (Math.PI * deg) / 180;
  primitives.operator_mathop = args => {
    const n = Number(args.NUM) || 0;
    switch (String(args.OPERATOR).toLowerCase()) {
    case 'sin': return fix(Math.sin(rad(n)));
    case 'cos': return fix(Math.cos(rad(n)));
    case 'tan': { const a = n % 360; return a === -270 || a === 90 ? Infinity : a === -90 || a === 270 ? -Infinity : fix(Math.tan(rad(a))); }
    }
    return mathop(args);
  };
}

/** scratch-vm's interpreter with Scratch's own trigonometry: what scratch.mit.edu answers. */
export const official = p => scratchVm(p, false);
/** TurboWarp as people run it, compiler on. */
export const turbowarp = p => scratchVm(p, true);

const read = name => new Uint8Array(fs.readFileSync(root + 'engine/dist/' + name));
/** The same rt.wasm and bwc.wasm under V8 with the real JavaScript host: FastWarp in the browser, less the drawing. */
export async function browserEngine (p) {
  const { runtime } = await loadProjectData({
    projectBytes: new TextEncoder().encode(JSON.stringify(p)), assetBytes: async () => null,
    rtBytes: read('rt.wasm'), bwcBytes: read('bwc.wasm'), renderer: createFallbackRenderer(null),
    audio: new HostAudio({ headless: true, now: () => Date.now() }), monitors: null,
    env: { now: () => Date.now(), perfNow: () => performance.now(), random: () => Math.random(), username: () => '' }
  });
  runtime.greenFlag();
  for (let i = 0; i < 3000 && runtime.threads.length; i++) runtime.step();
  if (runtime.threads.length) throw new Error('scripts never ended');
  return Object.fromEntries(runtime.targets.flatMap(t => [
    ...(t.info.variables || []).map(v => [v.name, t.readVariable(v)]),
    ...(t.info.lists || []).map(v => [v.name, t.readListItems(v, 0, t.listLength(v))])
  ]));
}
