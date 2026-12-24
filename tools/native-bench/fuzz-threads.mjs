// Random projects of many scripts that wait, send messages, make clones and stop each other, with keys and answers in
// between, played in made-up time. The order in which the scripts got their turns, frame by frame, must be that of
// scratch-vm's interpreter. The first word of a difference says who else has it, as in fuzz.mjs:
//   native  only FastWarp Native: a fault in crates/rw-native-engine
//   engine  the engine in the browser too: a fault in engine/
//   turbowarp  as `engine`, but TurboWarp's compiler differs from Scratch in the same way
// usage: node tools/native-bench/fuzz-threads.mjs [seed] [count] [size] [looks|still] [--shrink] [--show N] [--avoid a,b] [--only K] [--allow engine,turbowarp] [--browser]
//   looks    motion, looks and sensing with odd arguments, in a few scripts that hardly meet
//   still    as usual but without a look at the time, so that FastWarp Native can go by the real clock (virtual.mjs)
//   --browser  plays them only in the engine of the browser, without FastWarp Native
//   --avoid  blocks to leave out (hide: engine/rt does not ask for a redraw when a sprite shows and hides in one pass); --only  plays project K alone and prints it; --allow  kinds that do not fail the run
import {browserEngine, difference, native as nativeEngine, official, turbowarp} from './virtual.mjs';
import {project, show} from './scripts.mjs';

const args = process.argv.slice(2), has = name => args.includes(name) && !!args.splice(args.indexOf(name), 1);
const option = (name, usual) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : usual);
const native = has('--browser') ? browserEngine : nativeEngine;
const shrinking = has('--shrink'), shown = +option('--show', 8), only = option('--only', null);
const avoid = new Set(option('--avoid', '').split(',')), allowed = option('--allow', '').split(',');
const mode = args.length > 3 ? args.pop() : 'threads';
const [seed = 1, count = 200, size = 24] = args.map(Number);

function dice (k) {
    let s = (seed * 7919 + k * 104729 + 1) % 2147483647;
    for (let i = 0; i < 5; i++) s = s * 48271 % 2147483647;
    const random = () => (s = s * 48271 % 2147483647) / 2147483647;
    const int = n => Math.floor(random() * n), pick = list => list[int(list.length)], chance = p => random() < p;
    return {random, int, pick, chance};
}

/** Motion, looks and sensing with ordinary and odd arguments: what host.rs and imports.rs do. No sprite is fenced in. */
function generateLooks (k) {
    const {random, int, pick, chance} = dice(k);
    const round = (n, digits) => Number(n.toFixed(digits));
    const number = () => pick([() => int(400) - 200, () => int(400) - 200, () => round(random() * 100 - 50, 2), () => int(10), () => 0, () => -0.5, () => 90, () => 180, () => 1e6, () => 1 / 3])();
    const odd = () => pick(['', ' ', 'abc', '12', ' 7 ', '-0', '0x10', '1e2', '.5', 'NaN', 'Infinity', '-Infinity', 'true', '1,5', '٣', '１', ['=', 1, 1], ['=', 1, 2], ['join', 'S', '2'], ['var', 'v'], ['var', 'a']]);
    const value = () => (chance(0.8) ? number() : odd());
    const place = () => pick(['_mouse_', 'S1', 'S2', 's1', 'Stage', '_stage_', 'nobody', odd()]);
    const effects = ['COLOR', 'FISHEYE', 'WHIRL', 'PIXELATE', 'MOSAIC', 'BRIGHTNESS', 'GHOST'];
    const costumes = ['box', '3', 'next costume', 'Ü', '01'], backdrops = ['one', '1', 'three'];
    const costume = names => pick([() => pick(names), () => pick(names), () => int(8) - 2, () => value(), () => odd(), () => pick(['next costume', 'previous costume', 'next backdrop', 'previous backdrop'])])();
    const properties = ['x position', 'y position', 'direction', 'costume #', 'costume name', 'size', 'volume', 'backdrop #', 'backdrop name', 'background #', 'v', 'a', 'b', 'nothing'];
    const reporter = stage => pick([
        ...(stage ? [] : [() => ['x'], () => ['y'], () => ['direction'], () => ['sizeNow'], () => ['costumeNow', pick(['number', 'name'])], () => ['distance', place()]]),
        () => ['of', pick(properties), pick(['S1', 'S2', '_stage_', 'Stage', 'nobody', ['join', 'S', '1']])], () => ['of', pick(properties), pick(['S1', 'S2', '_stage_'])],
        () => ['volumeNow'], () => ['backdropNumber'], () => ['backdropName'], () => ['mouseX'], () => ['mouseY'], () => ['mouseDown'], () => ['key', pick(['space', 'a', 'A', 'any', 'up arrow', 'enter', '5', ['+', 60, 5], ['+', 32, 0], odd()])],
        () => ['timer'], () => ['days'], () => ['username'], () => ['answer'], () => ['current', pick(['YEAR', 'MONTH', 'DATE', 'DAYOFWEEK', 'HOUR', 'MINUTE', 'SECOND'])], () => ['counter']
    ])();
    const block = stage => pick([
        ...(stage ? [] : [
            () => ['gotoxy', value(), value()], () => ['setX', value()], () => ['setY', value()], () => ['moveX', value()], () => ['moveY', value()], () => ['steps', value()], () => ['right', value()], () => ['left', value()],
            () => ['point', value()], () => ['towards', place()], () => ['goTo', place()], () => ['turns', pick(['all around', 'left-right', "don't rotate", 'other'])], () => ['size', value()], () => ['grow', value()],
            () => ['costume', costume(costumes)], () => ['costume', costume(costumes)], () => ['nextCostume'], () => ['show'], () => ['hide'], () => ['glide', pick([0, 0.05]), value(), value()], () => ['glideTo', pick([0, 0.05]), place()],
            () => ['say', value()], () => ['front'], () => ['forward', value()], () => ['clone', pick(['_myself_', 'S1', 's1'])]]),
        () => ['effect', pick(effects), value()], () => ['changeEffect', pick(effects), value()], () => ['clearEffects'], () => ['volume', value()], () => ['changeVolume', value()], () => ['pitch', value()],
        () => ['backdrop', costume(backdrops)], () => ['backdrop', costume(backdrops)], () => ['nextBackdrop'], () => ['resetTimer'], () => ['count'], () => ['wait', pick([0, 0.05, odd()])], () => ['set', pick(['a', 'b', 'v']), value()], () => ['change', pick(['a', 'b', 'v']), value()]
    ])();
    let mark = 0;
    const script = (hat, stage) => [hat, ...Array.from({length: size}, () => (chance(0.5) ? block(stage) : ['log', ['join', `${stage ? 'stage' : ''}${mark++} `, reporter(stage)]]))];
    const sprites = ['Stage', 'S1', 'S2'].map((name, i) => ({name, hidden: i > 0 && chance(0.2), costumes, vars: i ? {v: 0} : {a: 0, b: 0}, scripts: [script(['flag'], !i), ...(i && chance(0.4) ? [script(['cloned'], false)] : [])]}));
    const actions = Array.from({length: int(8)}, () => ({at: int(12), ...pick([
        () => ({key: pick([' ', 'a', 'A', 'ArrowUp', 'Enter', '5', 'é']), down: chance(0.7)}), () => ({mouse: [int(480) - 240, int(360) - 180]}), () => ({mouse: [int(700) - 350, int(500) - 250], down: chance(0.5)})
    ])()})).sort((x, y) => x.at - y.at);
    return {sprites, backdrops, frames: 14, actions, fenced: false};
}

/** A tree for scripts.mjs, with the frames to play and the input. */
function generateThreads (k) {
    const {random, int, pick, chance} = dice(k);
    const messages = ['m1', 'm2', 'm3'], globals = ['a', 'b'], keys = ['space', 'a', 'any'], backdrops = ['one', 'two', 'three'], sounds = ['pop', 'meow', 'long', 2, 'none'];
    const names = ['S1', 'S2', 'S3'].slice(0, 1 + int(3));
    let mark = 0, left = 0, sprite = null, procs = [], warped = [];
    const still = mode === 'still'; // nothing may take any time, or tell it
    const seconds = () => pick(still ? [0, 0, -1, 'x'] : [0, 0, 0.01, 0.02, 0.03, 0.05, 0.07, 0.1, 0.2, -1, 'x']);
    const number = () => pick([['var', 'a'], ['var', 'b'], ['var', 'v'], 1, 2, 3, ['+', ['var', 'v'], 1]]);
    const condition = () => pick([
        () => ['>', ['var', pick(globals)], int(8)], () => ['<', ['var', pick(globals)], int(8)], () => ['=', ['mod', ['var', pick(globals)], 2], 0],
        () => ['=', ['var', 'v'], int(3)], () => (still ? ['=', ['var', 'a'], int(9)] : ['>', ['timer'], pick([0.03, 0.1, 0.2])]), () => ['key', pick(keys)], () => ['mouseDown'],
        () => ['not', ['>', ['logLength'], 10 + int(60)]], () => ['>', ['logLength'], int(40)]
    ])();
    const value = () => pick([() => ['var', 'v'], () => ['var', 'a'], () => ['var', 'b'], () => [still ? 'answer' : 'timer'], () => ['answer'], () => ['volumeNow'], () => ['counter'], () => ['backdropName'],
        // Letters the compiled code leaves to the runtime: of a number, and past U+00FF.
        () => ['letter', 2, ['+', ['var', 'v'], 120]], () => ['letter', ['+', ['var', 'v'], 1], 'あいうえお']])();
    const log = () => { const tag = `${sprite}.${mark++}`; return ['log', chance(0.6) ? ['join', tag + ' ', ['join', ['var', 'v'], chance(0.4) ? ['join', ' ', value()] : '']] : tag]; };
    // What a block of each kind needs. In warp nothing may wait for time, which stands still there.
    const kinds = {
        log: [8, log], change: [4, () => ['change', pick([...globals, 'v']), 1]], set: [1, () => ['set', pick([...globals, 'v']), int(4)]],
        wait: [4, () => ['wait', seconds()], true], waitUntil: [2, () => ['waitUntil', condition()], true],
        repeat: [3, (d, w) => ['repeat', int(5), body(d, w)]], until: [2, (d, w) => ['until', condition(), body(d, w)], true],
        while: [1, (d, w) => ['while', condition(), body(d, w)], true], forever: [2, (d, w) => ['forever', body(d, w)], true],
        forEach: [1, (d, w) => ['forEach', pick(globals.concat('v')), int(4), body(d, w)]], atOnce: [0.3, (d, w) => ['atOnce', body(d, w)]],
        if: [2, (d, w) => ['if', condition(), body(d, w)]], ifElse: [2, (d, w) => ['ifElse', condition(), body(d, w), body(d, w)]],
        broadcast: [4, () => ['broadcast', pick(messages)]], broadcastWait: [4, () => ['broadcastWait', pick(messages)], true],
        stopAll: [0.2, () => ['stopAll']], stopThis: [1, () => ['stopThis']], stopOthers: [1, () => ['stopOthers']],
        clone: [2, () => ['clone', chance(0.7) ? '_myself_' : pick(names)]], deleteClone: [1.5, () => ['deleteClone']],
        ask: [1, () => ['ask', 'q'], true], say: [0.5, () => ['say', 'hi']], sayFor: [1, () => ['sayFor', 'hi', seconds()], true], thinkFor: [0.5, () => ['thinkFor', 'hm', seconds()], true],
        show: [1, () => ['show']], hide: [1, () => ['hide']], moveX: [2, () => ['moveX', 1 + int(3)]], glide: [1, () => ['glide', seconds(), int(50), int(50)], true], ghost: [1, () => ['ghost', 5]],
        volume: [0.7, () => ['volume', int(100)], true], pitch: [0.5, () => ['pitch', 10], true],
        play: [0.5, () => ['play', pick(sounds)]], playUntilDone: [1.5, () => ['playUntilDone', pick(sounds)], true], stopSounds: [0.3, () => ['stopSounds']], clearSoundEffects: [0.3, () => ['clearSoundEffects']], setPitch: [0.5, () => ['setPitch', pick([0, 120, -120, 60])], true],
        backdrop: [1, () => ['backdrop', pick(backdrops)]], backdropWait: [1, () => ['backdropWait', pick(backdrops)], true], nextBackdrop: [0.5, () => ['nextBackdrop']],
        front: [0.7, () => ['front']], back: [0.7, () => ['back']], forward: [0.7, () => ['forward', pick([1, 2, -1])]],
        resetTimer: [0.5, () => ['resetTimer']], count: [0.5, () => ['count']], call: [3, (_, w) => { const some = w ? warped : procs; return some.length ? ['call', pick(some), number()] : log(); }],
        clearPen: [0.3, () => ['clearPen']]
    };
    const notOnStage = new Set(['clone', 'deleteClone', 'say', 'sayFor', 'thinkFor', 'show', 'hide', 'moveX', 'glide', 'front', 'back', 'forward']);
    function block (depth, warp) {
        left--;
        for (;;) {
            let at = random() * Object.values(kinds).reduce((n, k) => n + k[0], 0);
            const [name, [, make, waits]] = Object.entries(kinds).find(([, k]) => (at -= k[0]) < 0) ?? ['log', kinds.log];
            if (avoid.has(name) || (still && name === 'playUntilDone') || (warp && waits) || (depth <= 0 && /body/.test(String(make))) || (sprite === 'Stage' && notOnStage.has(name))) continue;
            return make(depth - 1, warp);
        }
    }
    const body = (depth, warp) => Array.from({length: left > 0 ? int(5) : int(2)}, () => block(depth, warp));
    const hat = () => pick([['flag'], ['flag'], ['flag'], ['receive', pick(messages)], ['receive', pick(messages)], ['receive', pick(messages)], ['cloned'], ['cloned'], ['key', pick(keys)], ['backdropIs', pick(backdrops)], still ? ['flag'] : ['timerOver', pick([0.02, 0.1, 0.3])]]);
    const sprites = ['Stage', ...names].map((name, i) => {
        sprite = name; left = size; procs = []; warped = [];
        const defined = {};
        for (let n = int(3); n--;) { const warp = chance(0.4), list = body(2, warp); procs.push(`p${n}`); if (warp) warped.push(`p${n}`); defined[`p${n}`] = {warp, body: [...list, log()]}; }
        const scripts = [];
        // The variable v tells clones apart.
        if (i) scripts.push([['cloned'], ['change', 'v', 1], ...(chance(0.7) ? [log()] : [])]);
        while (left > 0 && (i || scripts.length < 3)) scripts.push([i === 1 && scripts.length === 1 ? ['flag'] : hat(), ...body(3, false)]);
        return {name, hidden: i > 0 && chance(0.4), sounds: {pop: 0.02, meow: 0.08, long: 0.3}, vars: i ? {v: 0} : {a: 0, b: 0, v: 0}, scripts, procs: defined};
    });
    const frames = 8 + int(16);
    const actions = Array.from({length: int(6)}, () => ({at: int(frames), ...pick([
        () => ({key: pick([' ', 'a', 'b']), down: chance(0.7)}), () => ({answer: 'yes' + int(9)}), () => ({answer: 'yes' + int(9)}), () => (chance(0.3) ? {flag: true} : {key: ' ', down: true}), () => (chance(0.2) ? {stop: true} : {broadcast: pick(messages).toUpperCase()})
    ])()})).sort((x, y) => x.at - y.at);
    return {sprites, backdrops, frames, actions, turbo: chance(0.1)};
}
const generate = mode === 'looks' ? generateLooks : generateThreads;
const spec = tree => ({project: project(tree), frames: tree.frames, seed: 1, trace: 'log', actions: tree.actions, turbo: tree.turbo && mode !== 'still', turns: 30000, still: mode === 'still'});
const attempt = async (run, x) => { try { return await run(x); } catch (e) { return e instanceof Error ? e : new Error(String(e)); } };
// The renderer that stands in for scratch-vm's knows no edge of the stage, so places count only where no sprite is fenced in.
const wordy = (want, got) => (want instanceof Error ? null : difference(want, got, {looks: mode === 'looks'}));

/** Who else differs from Scratch in the same way. */
async function classify (one, want, got) {
    const wrong = wordy(want, got);
    if (!wrong) return null;
    const alike = async run => { const other = await attempt(run, one); return !(other instanceof Error) && !(got instanceof Error) && !wordy(got, other); };
    const kind = !(await alike(browserEngine)) ? 'native' : await alike(turbowarp) ? 'turbowarp' : 'engine';
    return {kind, wrong};
}

/** Leaves out whatever the difference does not need. */
async function shrink (tree, kind) {
    const differs = async t => {
        const one = spec(t), want = await attempt(official, one);
        if (want instanceof Error) return false;
        return (await classify(one, want, await attempt(native, one)))?.kind === kind;
    };
    const lists = t => { // every place from which something can be taken out
        const out = [t.actions, ...t.sprites.map(s => s.scripts)];
        const walk = v => { if (!Array.isArray(v)) return; if (!v.length || Array.isArray(v[0])) out.push(v); v.forEach(walk); };
        for (const s of t.sprites) { for (const x of s.scripts) { out.push([x, 1]); x.slice(1).forEach(b => b.forEach(walk)); } for (const p of Object.values(s.procs ?? {})) walk(p.body); }
        return out;
    };
    // A script is its hat and then its blocks: the hat stays.
    const cut = (t, i, from, n) => { const at = lists(t)[i]; if (!at) return false; const [list, first] = Array.isArray(at[0]) && at[1] === 1 ? [at[0], 1] : [at, 0]; return list.length > first + from && list.splice(first + from, n).length > 0; };
    let again = true;
    while (again) {
        again = false;
        const keep = async change => { const t = structuredClone(tree); if (change(t) === false || !(await differs(t))) return false; tree = t; return (again = true); };
        for (let i = 0; i < lists(tree).length; i++) for (let n = 8; n >= 1; n >>= 1) for (let from = 0; ;) {
            const t = structuredClone(tree);
            if (!cut(t, i, from, n)) break;
            if (await differs(t)) { tree = t; again = true; } else from += n;
        }
        // The body in place of the block that holds it.
        const holders = t => { const out = []; const walk = list => list.forEach((b, i) => { if (!Array.isArray(b)) return; for (const x of b) if (Array.isArray(x) && Array.isArray(x[0])) { out.push([list, i, x]); walk(x); } }); for (const s of t.sprites) { s.scripts.forEach(x => walk(x)); Object.values(s.procs ?? {}).forEach(p => walk(p.body)); } return out; };
        for (let i = 0; i < holders(tree).length; i++) await keep(t => { const [list, at, x] = holders(t)[i]; list.splice(at, 1, ...x); });
        while (tree.frames > 1 && await keep(t => { t.frames--; }));
        for (const [i, s] of tree.sprites.entries()) {
            for (const name of Object.keys(s.procs ?? {})) if (!JSON.stringify(s).includes(`["call","${name}"`)) await keep(t => { delete t.sprites[i].procs[name]; });
            if (s.hidden) await keep(t => { t.sprites[i].hidden = false; });
        }
        if (tree.turbo) await keep(t => { t.turbo = false; });
        const last = tree.sprites.length - 1;
        if (last > 1) await keep(t => { t.sprites.pop(); });
    }
    return tree;
}

const kinds = {native: 0, engine: 0, turbowarp: 0};
let played = 0, skipped = 0, turns = 0;
for (let k = only === null ? 0 : +only; k < (only === null ? count : +only + 1); k++) {
    const tree = generate(k), one = spec(tree), want = await attempt(official, one);
    if (only !== null) console.log(show(tree));
    if (want instanceof Error) { if (skipped++ < 3 && want.message !== 'too many turns') console.log(`SKIPPED ${k}: ${want.stack.slice(0, 300)}`); continue; }
    played++;
    turns += want.trace.at(-1) ?? 0;
    const diff = await classify(one, want, await attempt(native, one));
    if (!diff || kinds[diff.kind]++ >= shown) continue;
    console.log(`${diff.kind.toUpperCase()} project ${k}: ${diff.wrong}`);
    if (!shrinking) continue;
    const small = await shrink(tree, diff.kind), last = spec(small);
    console.log(`${show(small).replace(/^/gm, '    ')}\n    ${small.frames} frames: ${wordy(await official(last), await attempt(native, last))}`);
}
console.log(`${played} projects (${skipped} skipped), ${turns} lines logged: ` + Object.entries(kinds).map(([kind, n]) => `${kind} ${n}`).join(', '));
process.exit(Object.entries(kinds).some(([kind, n]) => n && !allowed.includes(kind)) || !played ? 1 : 0);
