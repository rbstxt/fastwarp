// Runs one runtime on one project as ScratchBench's src/measure.ts does (github.com/gradylink/scratch-bench, MIT):
// startup_ms is from the spawn to the first "[PROJECT] ..." line on stdout, a run ends at the suite's last line, and
// the process is killed there. Shared by scratchbench.mjs, projects.mjs and parity.mjs.
//
// Peak memory: measure.ts reads the child's ru_maxrss. Bun spawns with vfork, and Linux counts the memory of the
// spawning process into ru_maxrss across the exec, so there a child never shows less than Bun's own peak (about
// 20 MB for /bin/true; more in a long session). Here it is VmHWM of the process itself, which has no such floor.
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, '../..');
const PROJECT_LINE = /\[PROJECT\] (.*)$/;
const MEMORY_LIMIT_MB = +(process.env.BENCH_MEMORY_LIMIT_MB || 6144); // as measure.ts

export const round = (x, digits = 1) => x === null || x === undefined ? null : +x.toFixed(digits);

/** Median as src/stats.ts has it: the mean of the two middle values when their number is even. */
export function median (values) {
    const v = values.filter(x => Number.isFinite(x)).sort((a, b) => a - b), mid = v.length >> 1;
    return v.length ? (v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) : null;
}

// Elsewhere there is no VmHWM: on macOS this is what `ps` shows at each look, the greatest of which counts.
const peakRssMb = pid => {
    if (process.platform === 'darwin') return +spawnSync('ps', ['-o', 'rss=', '-p', pid], {encoding: 'utf8'}).stdout / 1024 || null;
    try { return +/VmHWM:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1] / 1024; } catch { return null; }
};

const live = new Set();
const killGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } } };
process.on('exit', () => { for (const pid of live) killGroup(pid, 'SIGKILL'); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

/** `isDone(line)` ends the run. `untilExit` lets the process end by itself instead (for --frames and --timing). */
export function runOnce ({cmd, env}, {isDone = () => false, timeoutMs = 300000, untilExit = false} = {}) {
    return new Promise(resolve => {
        const result = {ok: false, error: null, startup_ms: null, run_ms: null, wall_ms: null, peak_rss_mb: null, lines: [], stderr: '', exit_code: null};
        const start = performance.now();
        const child = spawn(cmd[0], cmd.slice(1), {stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: {...process.env, ...env}});
        if (child.pid) live.add(child.pid);
        let first = null, done = null, buffer = '', stop = null, stopped = false;
        const sample = () => { const mb = child.pid && peakRssMb(child.pid); if (mb > result.peak_rss_mb) result.peak_rss_mb = mb; };
        const kill = why => { stop ??= why; sample(); killGroup(child.pid, 'SIGKILL'); };
        const timer = setTimeout(() => kill(`timed out after ${timeoutMs / 1000} s`), timeoutMs);
        const watch = setInterval(() => { sample(); if (result.peak_rss_mb > MEMORY_LIMIT_MB) kill(`stopped after it used more than ${MEMORY_LIMIT_MB} MB of memory`); }, 200);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            const now = performance.now();
            buffer += chunk;
            for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
                const m = PROJECT_LINE.exec(buffer.slice(0, nl).replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/, ''));
                buffer = buffer.slice(nl + 1);
                if (!m || stopped) continue;
                first ??= now;
                result.lines.push(m[1]);
                if (done === null && isDone(m[1])) {
                    done = now;
                    sample(); // before the kill: /proc/PID goes away with the process
                    if (untilExit) continue;
                    stopped = true;
                    killGroup(child.pid, 'SIGTERM');
                    setTimeout(() => killGroup(child.pid, 'SIGKILL'), 3000).unref();
                }
            }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => { result.stderr = (result.stderr + chunk).slice(-20000); });
        const finish = (code, error) => {
            clearTimeout(timer);
            clearInterval(watch);
            live.delete(child.pid);
            result.exit_code = code;
            result.peak_rss_mb = round(result.peak_rss_mb);
            if (first !== null) result.startup_ms = round(first - start);
            const ended = done ?? (untilExit && code === 0 ? performance.now() : null);
            if (ended !== null) {
                result.ok = true;
                result.wall_ms = round(ended - start);
                if (first !== null) result.run_ms = round(ended - first);
            } else result.error = error ?? stop ?? `exited (code ${code}) before the end${result.stderr.trim() ? `: ${result.stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 600)}` : ''}`;
            resolve(result);
        };
        child.on('error', e => finish(null, `could not start: ${e.message}`));
        child.on('close', code => finish(code));
    });
}

const defaultBinary = () => process.env.FASTWARP_RUN || ['release', 'fast'].map(p => path.join(repo, 'crates/rw-native-engine/target', p, 'fastwarp-run')).find(p => fs.existsSync(p));

/**
 * "native,v8,tw,old=/path/to/fastwarp-run" -> runners. `command(project, extra)`: project is {dir, sb3}, where sb3 may be
 * missing. The native binary gets the .sb3 as ScratchBench would pass it, the Node hosts the unpacked directory.
 */
export function parseRunners (spec, nativeArgs = []) {
    const nice = {tw: 'TurboWarp (Node)', v8: 'engine in V8 (Node)', native: 'FastWarp Native'};
    const names = new Set(), fail = message => { console.error(message); process.exit(2); };
    return spec.split(',').map(x => x.trim()).filter(Boolean).map(item => {
        const at = item.indexOf('='), name = at < 0 ? item : item.slice(0, at);
        if (names.has(name)) fail(`runner ${name} is there twice; name the second binary: ${name}2=PATH`);
        names.add(name);
        if (at < 0 && (name === 'tw' || name === 'v8')) {
            return {name, label: nice[name], native: false, command: (project, extra = []) => ({cmd: ['node', path.join(here, `${name}-host.mjs`), project.dir, '--stream', ...extra]})};
        }
        if (at < 0 && name !== 'native') fail(`unknown runner ${name}; use tw, v8, native or NAME=/path/to/fastwarp-run`);
        const binary = at < 0 ? defaultBinary() : path.resolve(item.slice(at + 1));
        if (!binary || !fs.existsSync(binary)) fail(`${name}: no binary${binary ? ` at ${binary}` : '; build crates/rw-native-engine, or set FASTWARP_RUN'}`);
        return {name, label: at < 0 ? nice.native : name, native: true, binary, command: (project, extra = []) => ({cmd: [binary, 'run', project.sb3 ?? project.dir, ...nativeArgs, ...extra]})};
    });
}

/** The JSON line `--timing` prints on stderr, or null. */
export function timingOf (run) {
    for (const line of run.stderr.trim().split('\n').reverse()) {
        if (!line.startsWith('{')) continue;
        try { return JSON.parse(line); } catch { /* cut or something else */ }
    }
    return null;
}

/** DIR (project.json + assets/) and DIR/suite.sb3 if it is there, or an .sb3, unpacked into `tmp` for the Node hosts. */
export async function openProject (file, tmp) {
    if (fs.statSync(file).isDirectory()) {
        const sb3 = path.join(file, 'suite.sb3');
        return {dir: file, sb3: fs.existsSync(sb3) ? sb3 : undefined};
    }
    const {execFileSync} = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(tmp, 'project-'));
    execFileSync('unzip', ['-q', '-o', file, '-d', path.join(dir, 'assets')]);
    fs.renameSync(path.join(dir, 'assets/project.json'), path.join(dir, 'project.json'));
    return {dir, sb3: file};
}

/** Projects are other people's work, or ScratchBench's: nothing of them may land in the repository. */
export function outsideRepo (dir) {
    const full = path.resolve(dir);
    if (full === repo || full.startsWith(repo + path.sep)) throw new Error(`${dir} must be outside ${repo}`);
    return full;
}

export const hostInfo = () => ({cpu: os.cpus()[0]?.model.trim() ?? '?', cores: os.cpus().length, load: os.loadavg().map(x => round(x, 2)), node: process.version, platform: `${os.platform()} ${os.release()}`});

export const parseArgs = (argv, values, switches = []) => {
    const opt = {}, pos = [];
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
        if (name === null) pos.push(argv[i]);
        else if (switches.includes(name)) opt[name] = true;
        else if (values.includes(name) && i + 1 < argv.length) opt[name] = argv[++i];
        else throw new Error(`unknown option or missing value: ${argv[i]}`);
    }
    return {opt, pos};
};
