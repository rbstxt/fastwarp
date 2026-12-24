// Makes a copy of an unpacked project whose log blocks say their text instead, for programs that only print
// what is said. usage: node tools/conform/say-results.mjs IN/project.json OUT/project.json
import { readFileSync, writeFileSync } from 'node:fs';
const [from, to] = process.argv.slice(2), project = JSON.parse(readFileSync(from, 'utf8'));
let changed = 0;
for (const target of project.targets) for (const block of Object.values(target.blocks)) {
  if (block.opcode !== 'procedures_call' || block.mutation?.proccode !== '\u200b\u200blog\u200b\u200b %s') continue;
  block.opcode = 'looks_say';
  block.inputs = { MESSAGE: Object.values(block.inputs)[0] };
  delete block.mutation;
  changed++;
}
if (!changed) throw new Error('nothing to say');
writeFileSync(to, JSON.stringify(project));
