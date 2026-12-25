// Scratch Parity Test (git.rotur.dev/Mist/scratch-parity, 2740 checks of what official Scratch does) in FastWarp Native.
// The engine must never recognize a check; fix the behaviour it describes.
// usage: node tools/native-bench/parity.mjs PROJECT [--runners native] [--min 0] [--limit 300] [--json OUT.json] [--native-args "..."]
//   PROJECT  directory from `suite.sh DIR parity`, or an .sb3
//   --min    fails when a native runner passes fewer checks than that, eight times in a row: one check waits for the
//            clock with at most 200000 turns of a loop, which takes about half of the millisecond it needs
//   tw and v8 can be runners too, but have no renderer here: engine/tools/conform/parity.mjs is their real result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openProject, parseArgs, parseRunners, runOnce} from './measure.mjs';

const {opt, pos} = parseArgs(process.argv.slice(2), ['runners', 'min', 'limit', 'json', 'native-args']);
if (!pos.length) { console.error('usage: node tools/native-bench/parity.mjs PROJECT [--runners native] [--min 0] [--limit 300]'); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-parity-'));
process.on('exit', () => fs.rmSync(tmp, {recursive: true, force: true}));
const project = await openProject(pos[0], tmp), all = {};
const VERDICT = /Tests Were (?:Not )?Successful: (\d+)\/(\d+)/; // src/suites.ts of scratch-bench

for (const r of parseRunners(opt.runners ?? 'native', opt['native-args']?.split(/\s+/).filter(Boolean))) {
    for (let turn = 1; ; turn++) {
        const run = await runOnce(r.command(project), {isDone: line => VERDICT.test(line), timeoutMs: +(opt.limit ?? 300) * 1000});
        // A line can come twice, from the log block and from the list; groups are told apart by their heading.
        const groups = new Map();
        let group = null;
        for (const line of run.lines) {
            const f = /^\[(PASSED|FAILED)\] (.+?): (\d+)\/(\d+)/.exec(line);
            if (f && !VERDICT.test(line)) {
                group = groups.get(f[2]) ?? {name: f[2], passed: +f[3], total: +f[4], failures: new Set()};
                groups.set(f[2], group);
            } else if (group && /^[┣┗] /.test(line)) group.failures.add(line.slice(2));
        }
        const verdict = VERDICT.exec(run.lines.at(-1) ?? ''), passed = verdict ? +verdict[1] : null, total = verdict ? +verdict[2] : null;
        const failed = [...groups.values()].filter(g => g.passed < g.total);
        all[r.name] = {passed, total, wall_ms: run.wall_ms, error: run.error, failed: failed.map(g => ({...g, failures: [...g.failures]}))};
        console.log(`### Scratch Parity Test, ${r.label}: ${verdict ? `${passed}/${total} (${(passed / total * 100).toFixed(2)}%), ${(run.wall_ms / 1000).toFixed(1)} s` : `did not finish: ${run.error}`}\n`);
        if (!verdict) console.log(`Groups that finished: ${groups.size}, checks passed in them: ${[...groups.values()].reduce((n, g) => n + g.passed, 0)}. Last lines:\n\n\`\`\`\n${run.lines.slice(-15).join('\n')}\n\`\`\`\n`);
        if (failed.length) console.log(`\`\`\`\n${failed.map(g => [`${g.name}: ${g.passed}/${g.total}`, ...[...g.failures].map(x => `  ${x.slice(0, 300)}`)].join('\n')).join('\n')}\n\`\`\`\n`);
        const short = r.native && (passed ?? 0) < +(opt.min ?? 0);
        if (short && verdict && turn < 8) { console.log(`${passed} checks, fewer than --min ${opt.min}: once more\n`); continue; }
        if (short) { console.log(`**${r.name} passes ${passed ?? 0} checks, fewer than --min ${opt.min}**\n`); process.exitCode = 1; }
        if (r.native && !verdict) process.exitCode = 1;
        break;
    }
}
if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(all, null, 1));
