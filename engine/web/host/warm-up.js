// The compiler is WebAssembly itself, and the first project it compiles runs on code that the browser has not
// optimized yet: two to four times as long as later ones. So while a project is still on its way, a worker
// compiles a made-up one a few times. Browsers optimize a WebAssembly.Module once for all the threads that
// use it; the worker has a memory of its own and nothing that it makes is kept.
const TIME = 100, GIVE_UP = 3000;

// Runs in the worker, from its text: it can use nothing from outside.
function work () {
    // Every kind of block that takes the compiler time, nested and in rows, with loops, lists and procedures.
    const sample = () => {
        const blocks = {}, variables = {}, lists = {};
        let count = 0, turn = 0;
        const from = list => list[turn++ % list.length];
        const add = (opcode, inputs = {}, fields = {}, more = {}) => {
            const id = `b${count++}`;
            blocks[id] = {opcode, inputs, fields, next: null, parent: null, shadow: false, topLevel: false, ...more};
            return id;
        };
        for (let i = 0; i < 12; i++) {
            variables[`v${i}`] = [`v${i}`, i];
            lists[`l${i}`] = [`l${i}`, [i, 'a', 2.5]];
        }
        const variable = () => ({VARIABLE: from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(i => [`v${i}`, `v${i}`]))});
        const list = () => ({LIST: from([0, 1, 2, 3, 4].map(i => [`l${i}`, `l${i}`]))});
        const held = id => [3, id, [10, '']];
        const value = (depth, inside) => {
            if (depth <= 0) {
                return from([
                    () => [1, [4, String(turn % 9)]],
                    () => held(add('data_variable', {}, variable())),
                    () => (inside ? held(add('argument_reporter_string_number', {}, {VALUE: ['x', null]})) : [1, [10, 'text']])
                ])();
            }
            const next = () => value(depth - 1, inside);
            return held(from([
                () => add('operator_add', {NUM1: next(), NUM2: next()}),
                () => add('data_itemoflist', {INDEX: next()}, list()),
                () => add('operator_multiply', {NUM1: next(), NUM2: next()}),
                () => add('operator_subtract', {NUM1: next(), NUM2: next()}),
                () => add('operator_join', {STRING1: next(), STRING2: next()}),
                () => add('operator_divide', {NUM1: next(), NUM2: next()}),
                () => add('operator_letter_of', {LETTER: next(), STRING: next()}),
                () => add('operator_mod', {NUM1: next(), NUM2: next()}),
                () => add('operator_mathop', {NUM: next()}, {OPERATOR: [from(['floor', 'sin', 'sqrt', 'abs', 'cos']), null]}),
                () => add('data_lengthoflist', {}, list()),
                () => add('operator_round', {NUM: next()}),
                () => add('operator_length', {STRING: next()}),
                () => add('motion_xposition')
            ])());
        };
        const test = (depth, inside) => {
            const next = () => value(depth, inside);
            return [2, from([
                () => add('operator_lt', {OPERAND1: next(), OPERAND2: next()}),
                () => add('operator_equals', {OPERAND1: next(), OPERAND2: next()}),
                () => add('operator_and', {OPERAND1: test(depth - 1, inside), OPERAND2: test(depth - 1, inside)}),
                () => add('operator_gt', {OPERAND1: next(), OPERAND2: next()}),
                () => add('operator_not', {OPERAND: test(depth - 1, inside)}),
                () => add('operator_contains', {STRING1: next(), STRING2: next()})
            ].slice(0, depth > 0 ? 6 : 2))()];
        };
        const row = (length, depth, inside) => {
            const next = d => value(d, inside);
            const ids = Array.from({length}, () => from([
                () => add('data_setvariableto', {VALUE: next(3)}, variable()),
                () => add('data_changevariableby', {VALUE: next(1)}, variable()),
                () => (depth ? add('control_repeat', {TIMES: next(1), SUBSTACK: [2, row(4, depth - 1, inside)]}) : add('data_deletealloflist', {}, list())),
                () => add('data_addtolist', {ITEM: next(2)}, list()),
                () => (depth ? add('control_if_else', {CONDITION: test(1, inside), SUBSTACK: [2, row(3, depth - 1, inside)], SUBSTACK2: [2, row(2, depth - 1, inside)]}) :
                    add('control_if', {CONDITION: test(1, inside), SUBSTACK: [2, add('data_setvariableto', {VALUE: next(1)}, variable())]})),
                () => add('data_replaceitemoflist', {INDEX: next(1), ITEM: next(2)}, list()),
                () => add('procedures_call', {x: next(2)}, {}, {mutation: {tagName: 'mutation', children: [], proccode: `p${turn % 4} %s`, argumentids: '["x"]', warp: 'true'}}),
                () => add('motion_gotoxy', {X: next(1), Y: next(1)}),
                () => (depth ? add('control_repeat_until', {CONDITION: test(1, inside), SUBSTACK: [2, row(3, depth - 1, inside)]}) : add('pen_penDown')),
                () => add('pen_setPenSizeTo', {SIZE: next(1)})
            ])());
            ids.forEach((id, i) => { blocks[id].next = ids[i + 1] ?? null; });
            return ids[0];
        };
        const top = {topLevel: true, x: 0, y: 0};
        for (let i = 0; i < 4; i++) {
            const names = {argumentids: '["x"]', argumentnames: '["x"]', argumentdefaults: '[""]'};
            const prototype = add('procedures_prototype', {}, {}, {shadow: true, mutation: {tagName: 'mutation', children: [], proccode: `p${i} %s`, warp: 'true', ...names}});
            const head = add('procedures_definition', {custom_block: [1, prototype]}, {}, top);
            blocks[head].next = row(10, 2, true);
        }
        for (const opcode of ['event_whenflagclicked', 'control_start_as_clone']) blocks[add(opcode, {}, {}, top)].next = row(10, 2, false);
        const costumes = [{name: 'c', assetId: '0'.repeat(32), md5ext: `${'0'.repeat(32)}.svg`, dataFormat: 'svg', rotationCenterX: 0, rotationCenterY: 0}];
        const target = {currentCostume: 0, costumes, sounds: [], volume: 100, broadcasts: {}, comments: {}, variables: {}, lists: {}, blocks: {}};
        return new TextEncoder().encode(JSON.stringify({
            targets: [
                {...target, isStage: true, name: 'Stage', layerOrder: 0, tempo: 60, videoState: 'off', videoTransparency: 50, textToSpeechLanguage: null, variables, lists},
                {...target, isStage: false, name: 's', layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', blocks}
            ],
            monitors: [], extensions: ['pen'], meta: {semver: '3.0.0', vm: '0', agent: ''}
        }));
    };
    self.onmessage = async ({data: {compiler, features, time}}) => {
        let turns = 0;
        try {
            const project = sample(), end = performance.now() + time;
            do {
                const {exports: c} = await WebAssembly.instantiate(compiler, {});
                const at = c.bwc_alloc(project.length) >>> 0;
                new Uint8Array(c.memory.buffer).set(project, at);
                const parsed = c.bwc_parse_for(at, project.length, features) >>> 0;
                if (!parsed || !c.bwc_size(parsed)) break;
                c.bwc_emit(parsed, 0x10000);
                turns++;
            } while (performance.now() < end);
        } catch (_) { /* The project itself will show what is wrong. */ }
        self.postMessage(turns);
    };
}

/** The text of the worker, which a test runs too. */
export const source = `(${work})()`;

/**
 * Has the browser optimize the compiler, on another thread. Resolves to how often the sample was compiled.
 * @param {WebAssembly.Module} compiler bwc.wasm
 * @param {number} features as bwc_parse_for of root.blood takes them
 */
export function warmUp (compiler, features) {
    // With one or two processors it would only get in the way.
    if (typeof Worker !== 'function' || !(navigator.hardwareConcurrency > 2)) return Promise.resolve(0);
    return new Promise(resolve => {
        const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        let worker = null, timer = 0;
        const end = turns => {
            clearTimeout(timer);
            if (worker) worker.terminate();
            URL.revokeObjectURL(url);
            resolve(turns);
        };
        const stop = () => end(0);
        try {
            worker = new Worker(url);
            worker.onmessage = ({data}) => end(data);
            worker.onerror = stop;
            worker.postMessage({compiler, features, time: TIME});
            timer = setTimeout(stop, GIVE_UP);
        } catch (_) { stop(); }
    });
}
