// Plays the engine's own test projects (engine/tests/projects) in FastWarp Native and compares what the sprites hold
// with expected.json, captured from TurboWarp by engine/tools/conform/micro.mjs.
// A test.json with `web` is only for the browser; the text says what Native does not do yet.
// usage: node tools/native-bench/own-projects.mjs [case...]      needs engine/dist; FASTWARP_RUN names the binary
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import {difference, native} from './virtual.mjs';

const root = fileURLToPath(new URL('../../engine/tests/projects/', import.meta.url));
const read = file => JSON.parse(fs.readFileSync(root + file, 'utf8'));
const wanted = process.argv.slice(2);
const cases = (wanted.length ? wanted : fs.readdirSync(root).sort()).filter(name => fs.existsSync(`${root}${name}/expected.json`));
// "random" as a list position uses the engine's own random numbers.
const ignored = name => /random/.test(name);
const NUMBERS = {NaN, Infinity, '-Infinity': -Infinity, '-0': -0};
const decode = v => (Array.isArray(v) ? v.map(decode) : v && typeof v === 'object' ? ('$number' in v ? NUMBERS[v.$number] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]))) : v);
const digest = items => { let h = 0; for (const c of items.slice(0, 2000).map(String).join('\n')) h = (h * 31 + c.charCodeAt(0)) | 0; return h; };

let failures = 0, played = 0;
for (const name of cases) {
    const {frames, seed, keys = [], web} = read(name + '/test.json');
    if (web) {
        console.log(`${name}\tNOT PLAYED\t${web}`);
        continue;
    }
    played++;
    // TurboWarp has no list limit.
    const spec = {project: root + name, frames, seed, listLimit: false, actions: keys.map(key => ({at: 0, key}))};
    const want = decode(read(name + '/expected.json').state), got = await native(spec).catch(e => e);
    // Of lists expected.json tells the length and, with the looks, a digest.
    for (const t of got.state ?? []) t.lists = t.lists.map(([n, items]) => [n, [items.length, digest(items)]]);
    for (const [k, t] of want.entries()) {
        t.lists = t.lists.map(([n, ...facts]) => [n, facts]);
        for (const list of got.state?.[k]?.lists ?? []) list[1].length = t.lists.find(l => l[0] === list[0])?.[1].length ?? 0;
    }
    const wrong = difference({state: want}, got, {ignored}) ?? (Object.keys(got.missing).length ? `not implemented: ${JSON.stringify(got.missing)}` : null);
    if (wrong) failures++;
    console.log(`${name}\t${wrong ? 'FAIL\t' + wrong : 'PASS'}`);
}
console.log(`${played - failures} of ${played} projects`);
process.exitCode = failures || !played ? 1 : 0;
