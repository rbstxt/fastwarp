// What scratch-vm's interpreter does with scripts in the cases that matter, one by one: the order of threads, messages,
// clones, stops, waits, questions and hats with an edge. crates/rw-native-engine/tests/threads.rs plays them again with
// `cargo test`, from crates/rw-native-engine/tests/threads.json, which --capture writes.
// usage: node tools/native-bench/thread-cases.mjs [--capture] [--all] [name...]
//   Without --capture FastWarp Native is compared; --all adds TurboWarp's compiler and the engine in the browser.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import {browserEngine, difference, native, official, turbowarp} from './virtual.mjs';
import {project, show} from './scripts.mjs';

const log = (tag, ...more) => ['log', more.reduce((text, value) => ['join', text, ['join', ' ', value]], tag)];
const v = ['var', 'v'], a = ['var', 'a'], timer = ['timer'];
const sprite = (name, scripts, more = {}) => ({name, vars: {v: 0}, scripts, ...more});
const hidden = (name, scripts, more = {}) => sprite(name, scripts, {hidden: true, ...more});
const twice = body => ['repeat', 2, body];
/** Counts passes: a script that logs each time its turn comes, as long as nobody asks for a redraw. */
const beat = (n, tag = '.') => [['flag'], ['repeat', n, [['log', tag]]]];

// name: [sprites besides the stage, {frames, actions, stage scripts, turbo, ...}]
const cases = {
    'the flag starts sprites from front to back and the stage last': [[sprite('A', [[['flag'], log('A1')], [['flag'], log('A2')]]), sprite('B', [[['flag'], log('B')]])], {stage: [[['flag'], log('stage')]]}],
    'threads take turns at every end of a loop': [[hidden('A', [[['flag'], ['repeat', 3, [log('A')]], log('A end')]]), hidden('B', [[['flag'], ['repeat', 2, [log('B')]], log('B end')]])]],
    'a loop of no rounds does not wait': [[hidden('A', [[['flag'], ['repeat', 0, [log('no')]], ['until', ['=', 1, 1], [log('no')]], ['while', ['=', 1, 2], [log('no')]], ['forEach', 'v', 0, [log('no')]], log('A')]]), hidden('B', [[['flag'], log('B')]])]],
    'half a round is rounded': [[hidden('A', [[['flag'], ['repeat', 1.5, [log('r')]], ['repeat', 0.4, [log('no')]], ['repeat', 'x', [log('no')]], ['forEach', 'v', 2.5, [log('each', v)]]]])]],
    'layers decide who hears a message first': [[hidden('A', [[['receive', 'm'], log('A')]]), hidden('B', [[['receive', 'm'], log('B')]]), hidden('C', [[['flag'], ['broadcast', 'm'], ['wait', 0], ['front'], ['broadcast', 'm'], ['wait', 0], ['back'], ['broadcast', 'm']], [['receive', 'm'], log('C')]])], {frames: 5}],
    'a clone stands behind what it was made from': [[hidden('A', [[['flag'], ['set', 'v', 1], ['clone', '_myself_'], ['set', 'v', 2], ['clone', '_myself_'], ['wait', 0], ['broadcast', 'm']], [['cloned'], log('born', v), ['change', 'v', 10]], [['receive', 'm'], log('m', v)]]), hidden('B', [[['receive', 'm'], log('B')]])], {frames: 4}],
    'a clone of a clone, and of another sprite': [[hidden('A', [[['flag'], ['clone', '_myself_'], ['clone', 'B']], [['cloned'], ['change', 'v', 1], log('A', v), ['if', ['<', v, 3], [['clone', '_myself_']]]]]), hidden('B', [[['cloned'], ['change', 'v', 1], log('B', v)]])]],
    'a script that hears its message again begins anew in its place': [[hidden('A', [[['flag'], ['broadcast', 'm'], ['wait', 0], ['broadcast', 'm']]]), hidden('B', [[['receive', 'm'], log('begin'), ['wait', 0.05], log('end')], beat(3, 'after')])], {frames: 7}],
    'a script that sends itself its message goes on until it has to wait': [[hidden('A', [[['flag'], ['broadcast', 'm']], [['receive', 'm'], ['change', 'v', 1], log('begin', v), ['if', ['<', v, 3], [['broadcast', 'm']]], log('same turn', v), ['wait', 0], log('later', v)]])], {frames: 5}],
    'waiting for its own message starts over in the same frame': [[hidden('A', [[['flag'], ['broadcast', 'm']], [['receive', 'm'], ['change', 'v', 1], log(v), ['if', ['<', v, 5], [['broadcastWait', 'm']]], log('done', v)]])], {frames: 3}],
    'broadcast and wait waits for all': [[hidden('A', [[['flag'], ['broadcastWait', 'm'], log('all done', timer)]]), hidden('B', [[['receive', 'm'], log('B'), ['wait', 0.05], log('B end')]]), hidden('C', [[['receive', 'm'], log('C')]])], {frames: 6}],
    'broadcast and wait with nobody there does not wait': [[hidden('A', [[['flag'], ['broadcastWait', 'nobody'], log('A')]]), hidden('B', [[['flag'], log('B')]])]],
    'broadcast and wait for scripts without a block': [[hidden('A', [[['flag'], ['broadcastWait', 'm'], log('A', timer)], beat(3)]), hidden('B', [[['receive', 'm']]])]],
    'a second sender ends the wait of the first': [[hidden('A', [[['flag'], ['broadcastWait', 'm'], log('first', timer)]]), hidden('B', [[['flag'], ['wait', 0.03], ['broadcastWait', 'm'], log('second', timer)]]), hidden('C', [[['receive', 'm'], log('begin'), ['wait', 0.1], log('end')]])], {frames: 9}],
    'messages sent while waiting for one': [[hidden('A', [[['flag'], ['broadcastWait', 'm'], log('A')]]), hidden('B', [[['receive', 'm'], ['broadcastWait', 'n'], log('B')]]), hidden('C', [[['receive', 'n'], ['wait', 0], log('C')]])], {frames: 5}],
    'waiting for a script whose promise is kept': [[hidden('A', [[['receive', 'm'], ['volume', 50]]]), hidden('B', [[['flag'], ['broadcastWait', 'm'], log('B', timer)]]), hidden('C', [[['receive', 'n'], ['ask', '?']], [['flag'], ['broadcastWait', 'n'], log('C', timer)]])], {frames: 6, actions: [{at: 3, answer: 'x'}]}],
    'names of messages in any case, and made up as they run': [[hidden('A', [[['flag'], ['broadcast', ['join', 'HE', 'llo']], ['broadcast', 'nobody']]]), hidden('B', [[['receive', 'Hello'], log('hello')]])], {messages: ['nobody']}],
    'stop this script': [[hidden('A', [[['flag'], ['repeat', 3, [log('A'), ['if', ['=', 1, 1], [['stopThis']]]]], log('no')], [['flag'], log('other')]])]],
    'stop this script leaves only the custom block': [[hidden('A', [[['flag'], ['call', 'p', 1], log('back'), ['call', 'q', 1], log('back')]], {procs: {p: {body: [log('p'), ['forever', [['stopThis']]], log('no')]}, q: {warp: true, body: [log('q'), ['repeat', 5, [['stopThis']]], log('no')]}}})]],
    'stop other scripts spares its own and other sprites': [[hidden('A', [beat(9, 'A'), [['flag'], ['wait', 0], ['stopOthers'], log('stopped'), ['wait', 0], log('still here')], beat(9, 'a')]), hidden('B', [[['flag'], twice([['wait', 0], log('B')])]])], {frames: 5}],
    'stop other scripts lets those that wait for them go on': [[hidden('A', [[['receive', 'm'], ['forever', [['wait', 0]]]], [['flag'], ['wait', 0.05], ['stopOthers']]]), hidden('B', [[['flag'], ['broadcastWait', 'm'], log('go on', timer)]])], {frames: 6}],
    'after stop all the others in this pass still get their turn': [[hidden('A', [[['flag'], log('A'), ['wait', 0], log('no')]]), hidden('B', [[['flag'], log('stop'), ['stopAll'], log('no')]])], {stage: [[['flag'], log('stage'), ['wait', 0], log('no')]]}],
    'what they start then lives on': [[hidden('A', [[['receive', 'm'], twice([log('m'), ['wait', 0]])]]), hidden('B', [[['flag'], ['stopAll']]]), hidden('C', [[['flag'], ['broadcast', 'm'], log('C')]])], {frames: 5, stage: [[['flag'], ['broadcast', 'm']]]}],
    'stop all takes clones and questions away': [[hidden('A', [[['flag'], ['clone', '_myself_'], ['wait', 0], ['ask', 'one'], log('no')], [['key', 'a'], ['stopAll']], [['key', 'b'], ['broadcast', 'm']], [['receive', 'm'], log('m', v)], [['cloned'], ['set', 'v', 'clone']]])], {frames: 8, actions: [{at: 1, key: 'b'}, {at: 1, key: 'b', down: false}, {at: 3, key: 'a'}, {at: 5, answer: 'late'}, {at: 6, key: 'b'}]}],
    'no more than 300 clones': [[hidden('A', [[['flag'], ['call', 'p', 0], ['broadcastWait', 'count'], log('clones', a), ['broadcastWait', 'less'], ['set', 'a', 0], ['call', 'p', 0], ['broadcastWait', 'count'], log('clones', a)], [['cloned'], ['set', 'v', 1]], [['receive', 'count'], ['change', 'a', v]], [['receive', 'less'], ['if', ['=', v, 1], [['change', 'b', 1], ['if', ['<', ['var', 'b'], 51], [['deleteClone']]]]]]], {procs: {p: {warp: true, body: [['repeat', 310, [['clone', '_myself_']]]]}}})], {frames: 6}],
    'delete this clone ends all its scripts, and none of the original': [[hidden('A', [[['flag'], ['clone', '_myself_'], ['deleteClone'], log('original', v)], [['cloned'], ['set', 'v', 1], ['broadcast', 'm'], ['wait', 0], log('gone'), ['deleteClone'], log('no')], [['receive', 'm'], ['if', ['=', v, 1], [['forever', [log('m'), ['wait', 0]]]]]]])], {frames: 6}],
    'a script that has begun anew goes on after it deleted its clone': [[hidden('A', [[['flag'], ['clone', '_myself_'], ['wait', 0], ['broadcast', 'm']], [['cloned'], ['set', 'v', 1]], [['receive', 'm'], ['change', 'a', 1], ['if', ['<', a, 9], [['broadcast', 'm'], ['deleteClone'], log(v)]]]])]],
    'a script that a message starts again behind the others is not forgotten': [[hidden('A', [[['flag'], ['broadcastWait', 'n'], ['broadcast', 'm']]])], {frames: 5, stage: [[['receive', 'm'], ['ask', '?'], ['broadcast', 'n'], ['ask', '?']], [['receive', 'n'], log('n'), ['forever', []]]], actions: [{at: 1, broadcast: 'N'}, {at: 4, answer: 'x'}]}],
    'wait 0 waits for the next frame': [[hidden('A', [[['flag'], log(timer), ['wait', 0], log(timer), ['wait', -1], log(timer), ['wait', 'x'], log(timer), ['wait', 0.04], log(timer), ['wait', 0.034], log(timer)]])], {frames: 9}],
    'wait until': [[hidden('A', [[['flag'], ['waitUntil', ['=', a, 0]], log('at once'), ['waitUntil', ['=', a, 3]], log('three'), ['waitUntil', ['>', timer, 0.05]], log(['round', ['*', timer, 100]])]]), hidden('B', [[['flag'], ['repeat', 5, [['change', 'a', 1], log('B', a)]]]])], {frames: 5}],
    'without screen refresh wait until gives up after half a second': [[hidden('A', [[['flag'], ['call', 'p', 0]]], {procs: {p: {warp: true, body: [log('wait'), ['waitUntil', ['=', a, 1]], log('over')]}}}), hidden('B', [[['flag'], twice([log('B')]), ['set', 'a', 1]]])], {frames: 5}],
    'without screen refresh wait takes no other turn': [[hidden('A', [[['flag'], log(timer), ['call', 'p', 0], log(timer)]], {procs: {p: {warp: true, body: [['wait', 0.1], log('waited')]}}}), hidden('B', [beat(3, 'B')])], {frames: 4}],
    'a custom block that calls itself waits, one without screen refresh does not': [[hidden('A', [[['flag'], ['call', 'p', 3], ['call', 'q', 3]]], {procs: {p: {body: [log('p', ['arg']), ['if', ['>', ['arg'], 1], [['call', 'p', ['+', ['arg'], -1]]]]]}, q: {warp: true, body: [log('q', ['arg']), ['if', ['>', ['arg'], 1], [['call', 'q', ['+', ['arg'], -1]]]]]}}}), hidden('B', [beat(4, 'B')])]],
    'a hat with an edge fires once': [[hidden('A', [[['timerOver', 0.05], log('fired', ['round', ['*', timer, 100]])], [['key', 'a'], ['resetTimer']]])], {frames: 12, actions: [{at: 5, key: 'a'}]}],
    'a hat with an edge that still runs is not looked at': [[hidden('A', [[['timerOver', 0.05], log('fired'), ['repeat', 6, [['wait', 0]]], log('end')], [['key', 'a'], ['resetTimer']]])], {frames: 16, actions: [{at: 5, key: 'a'}]}],
    'the flag forgets what a hat with an edge has seen': [[hidden('A', [[['timerOver', 0.05], log('fired', ['round', ['*', timer, 100]])]])], {frames: 12, actions: [{at: 6, flag: true}]}],
    'every clone has edges of its own': [[hidden('A', [[['timerOver', 0.05], log('fired', v)], [['flag'], ['wait', 0.1], ['clone', '_myself_'], ['resetTimer']], [['cloned'], ['set', 'v', 1]]])], {frames: 12}],
    'a key does not start again what still runs': [[hidden('A', [[['key', 'space'], log('space'), ['wait', 0.05], log('end')], [['key', 'any'], log('any')], [['key', 'a'], log('a')]])], {frames: 9, actions: [{at: 0, key: ' '}, {at: 1, key: ' '}, {at: 1, key: 'A'}, {at: 5, key: ' '}]}],
    'questions wait for each other': [[sprite('A', [[['flag'], ['ask', 'one'], log('A', ['answer'])]]), sprite('B', [[['flag'], ['ask', 'two'], log('B', ['answer'])], [['flag'], ['ask', 'three'], log('b', ['answer'])]])], {frames: 9, actions: [{at: 2, answer: '1'}, {at: 4, answer: '2'}, {at: 5, answer: '3'}, {at: 7, answer: '4'}]}],
    'stopping who asks brings the next question': [[hidden('A', [[['flag'], ['ask', 'one'], log('no')], [['flag'], ['wait', 0.05], ['stopOthers']]]), hidden('B', [[['flag'], ['wait', 0], ['ask', 'two'], log('B', ['answer'])]])], {frames: 9, actions: [{at: 6, answer: 'yes'}]}],
    'the flag clears the answer': [[hidden('A', [[['flag'], log('answer', ['answer']), ['ask', '?'], log('answer', ['answer'])]])], {frames: 8, actions: [{at: 2, answer: 'x'}, {at: 4, flag: true}]}],
    'what is seen ends the frame': [[sprite('A', [[['flag'], twice([['show'], log('show')]), twice([['say', 'x'], log('say')]), twice([['say', ''], log('empty')]), twice([['clone', '_myself_'], log('clone')]), twice([['moveX', 1], log('move')]), twice([['ghost', 1], log('ghost')])]])], {frames: 14}],
    'what a hidden sprite does is not seen': [[hidden('A', [[['flag'], twice([['say', 'x'], log('say')]), twice([['clone', '_myself_'], log('clone')]), twice([['moveX', 1], log('move')]), twice([['ghost', 1], log('ghost')]), ['ask', 'x']]])], {frames: 4}],
    'a question that the sprite says is seen': [[sprite('A', [[['flag'], ['ask', '?']]]), hidden('B', [beat(3, 'B')])], {frames: 4}],
    'the backdrop and the pen are seen': [[hidden('A', [[['flag'], twice([['backdrop', 'one'], log('backdrop')]), twice([['clearPen'], log('pen')])]])], {frames: 6}],
    'turbo mode goes on': [[sprite('A', [[['flag'], ['repeat', 5, [['moveX', 1], log('A')]], ['wait', 0], log('waited')]])], {frames: 3, turbo: true}],
    'say for a time, volume and sound effects wait for the next frame at least': [[hidden('A', [[['flag'], ['sayFor', 'x', 0], log(timer), ['volume', 50], log(timer, ['volumeNow']), ['pitch', 10], log(timer), ['thinkFor', 'x', 0.05], log(timer), ['sayFor', 'x', 'x'], log(timer)]])], {frames: 9}],
    'play sound until done': [[hidden('A', [[['flag'], ['playUntilDone', 'meow'], log('A', timer), ['playUntilDone', 'none'], log('at once'), ['play', 'meow'], log('goes on', timer)]], {sounds: {pop: 0.02, meow: 0.08}}), hidden('B', [[['flag'], ['broadcastWait', 'm'], log('B', timer)], [['receive', 'm'], ['playUntilDone', 1]]], {sounds: {pop: 0.02}})], {frames: 6}],
    'a sound played again, a new pitch and stop all sounds end the wait': [[hidden('A', [[['flag'], ['playUntilDone', 'long'], log('played again', timer), ['playUntilDone', 'long'], log('an octave up', timer), ['playUntilDone', 'long'], log('stopped', timer)], [['flag'], ['wait', 0.05], ['play', 'long'], ['wait', 0.1], ['setPitch', 120], ['clearSoundEffects'], ['wait', 0.2], ['setPitch', 120], ['wait', 0.2], ['stopSounds'], log('stop', timer)]], {sounds: {long: 0.3}})], {frames: 24}],
    'glide': [[hidden('A', [[['flag'], ['glide', 0, 10, 0], log('at once', ['x']), ['glide', 0.1, 100, 0], log('there', ['x'])], beat(1, 'B')])], {frames: 6}],
    'switch backdrop and wait': [[hidden('A', [[['flag'], ['backdropWait', 'two'], log('A', ['backdropName']), ['backdropWait', 'two'], log('again'), ['nextBackdrop'], ['wait', 0], log(['backdropName'])]]), hidden('B', [[['backdropIs', 'two'], log('two'), ['wait', 0], log('two end')], [['backdropIs', 'three'], log('three')]])], {frames: 10}],
    'the flag starts everything anew': [[hidden('A', [[['flag'], ['change', 'v', 1], log('flag', v, timer), ['clone', '_myself_'], ['forever', [['wait', 0.05], log('A', v)]]], [['cloned'], ['set', 'v', 'clone'], ['wait', 0.2], log('no')]])], {frames: 9, actions: [{at: 4, flag: true}]}],
    'a click on the stage': [[hidden('A', [[['click'], log('no')]])], {frames: 5, stage: [[['click'], log('stage', ['mouseDown'])]], actions: [{at: 1, mouse: [200, 100], down: true}, {at: 3, mouse: [200, 100], down: false}]}],
    'lists end at 200,000 items': [[hidden('A', [[['flag'], ['call', 'p', 0], ['set', 'a', ['logLength']], ['insertLog', 'last', 'no'], ['insertLog', 200001, 'no'], ['insertLog', 1, 'first'], ['insertLog', 200000, 'end'], ['set', 'b', ['join', ['logLength'], ['join', ['itemOfLog', 1], ['join', ['itemOfLog', 200000], ['itemOfLog', 199999]]]]], ['clearLog'], ['log', a], ['log', ['var', 'b']]]], {procs: {p: {warp: true, body: [['repeat', 49999, [['log', 0], ['log', 0], ['log', 0], ['log', 0]]], ['log', 0], ['log', 0], ['log', 1], ['log', 2], ['log', 3], ['log', 4]]}}})], {frames: 2}],
    'texts that several variables and items hold': [[hidden('A', [[['flag'], ['repeat', 3, [['repeat', 60, [['change', 'v', 1], ['set', 'a', ['join', 'text ', v]], ['set', 'b', a], ['log', a], ['insertLog', 1, ['var', 'b']]]], ['wait', 0]]]]])], {frames: 5}]
};

const args = process.argv.slice(2), has = name => args.includes(name) && !!args.splice(args.indexOf(name), 1);
const capture = has('--capture'), all = has('--all');
const fixture = fileURLToPath(new URL('../../crates/rw-native-engine/tests/threads.json', import.meta.url));
const out = [];
let failures = 0;
for (const [name, [sprites, {stage = [], frames = 3, actions = [], turbo = false} = {}]] of Object.entries(cases)) {
    if (args.length && !args.some(x => name.includes(x))) continue;
    const tree = {sprites: [{name: 'Stage', vars: {a: 0, b: 0}, scripts: stage}, ...sprites], backdrops: ['one', 'two', 'three']};
    const spec = {project: project(tree), frames, seed: 1, trace: 'log', ...(actions.length && {actions}), ...(turbo && {turbo})};
    const want = await official(spec), lines = Object.fromEntries(want.state[0].lists).log;
    if (args.length) console.log(`${show({...tree, actions, turbo})}\n  ${JSON.stringify(want.trace)} ${JSON.stringify(lines)}`);
    if (capture) { out.push({name, spec, trace: want.trace, log: lines}); continue; }
    for (const [who, run] of [['native', native], ...(all ? [['turbowarp', turbowarp], ['browser', browserEngine]] : [])]) {
        const wrong = difference(want, await run(spec).catch(e => e), {looks: false});
        if (wrong && who === 'native') failures++;
        if (wrong || who === 'native') console.log(`${wrong ? 'FAIL' : 'ok'}\t${who}\t${name}${wrong ? `\n\t${wrong}` : ''}`);
    }
}
if (capture) {
    // The project on a line of its own, since it says nothing to a reader.
    fs.writeFileSync(fixture, `[\n${out.map(({name, spec, trace, log}) => `{"name": ${JSON.stringify(name)},\n "trace": ${JSON.stringify(trace)}, "log": ${JSON.stringify(log)},\n "spec": ${JSON.stringify(spec)}}`).join(',\n')}\n]\n`);
    console.log(`${out.length} cases`);
}
process.exit(failures ? 1 : 0);
