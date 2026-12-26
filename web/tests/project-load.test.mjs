// SPDX-License-Identifier: GPL-3.0-only
//
// Regression tests for the project load path:
// - the preloader hands its fetched bytes (and parsed project.json) to the page's loader without
//   copying or re-fetching, once;
// - project.json text is prepared like scratch-parser before JSON.parse;
// - an archive is scanned once and project.json inflated and parsed once for inspection, and the
//   fast loader validates and deserializes that same archive and object without parsing again.

import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {makeZip} from '../../tools/e2e/fixtures.mjs';
import {makeDeflatedZip} from '../../tools/perf/project-load-fixture.mjs';
import {createPreloadHandoff} from '../preload-handoff.js';
import {parseProjectJsonBytes, parseProjectJsonText, stripBackspaceControlChars} from '../sb3-json.js';
import {ProjectRejected, scanZipEntries} from '../project-guard.js';
import {connectEvents} from '../events.js';
import {inspectProjectInput, tryFastLoadProject} from '../fast-sb3.js';
import {hydrateLazyVmLists, hydrateLazyVmListsNow} from '../lazy-vm-blocks.js';
import {fastViewBox} from '../../engine/web/render/svg/fast-viewbox.js';
import {scanProjectJsonForLargeLists} from '../sb3-list-scan.js';

const project = {
    targets: [{
        isStage: true,
        name: 'Stage',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: [{
            name: 'backdrop1',
            dataFormat: 'svg',
            assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
            md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
            rotationCenterX: 240,
            rotationCenterY: 180,
        }],
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
    }],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp project load test'},
};
const projectText = JSON.stringify(project);
const projectBytes = new TextEncoder().encode(projectText);
const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

async function countProjectJsonParses(run) {
    const original = JSON.parse;
    let count = 0;
    JSON.parse = function (text, reviver) {
        if (typeof text === 'string' && text.includes('"targets"')) count++;
        return original.call(this, text, reviver);
    };
    try {
        const result = await run();
        return {result, count};
    } finally {
        JSON.parse = original;
    }
}

describe('preload handoff', () => {
    test('hands out the exact fetched buffer and its parsed JSON once', async () => {
        const handoff = createPreloadHandoff();
        const url = 'https://projects.scratch.mit.edu/1?token=t';
        const buffer = projectBytes.buffer.slice(0);
        const parsed = {targets: []};
        handoff.begin(url);
        handoff.finish(url, buffer, parsed);

        assert.equal(await handoff.takeBuffer('https://projects.scratch.mit.edu/2'), null, 'another URL');
        assert.equal(handoff.takeJson({}), null, 'JSON is only released for the handed buffer');
        const taken = await handoff.takeBuffer(url);
        assert.equal(taken, buffer, 'the same ArrayBuffer is handed over, not a copy');
        assert.equal(handoff.takeJson(buffer), parsed);
        assert.equal(handoff.takeJson(buffer), null, 'the parsed JSON is handed over once');
        assert.equal(await handoff.takeBuffer(url), null, 'bytes are handed over once');
        assert.equal(handoff.peekBuffer(), null);
        assert.equal(handoff.peekJson(), null);
    });

    test('waits for an in-flight fetch and falls back when the fetch fails', async () => {
        const handoff = createPreloadHandoff();
        handoff.begin('https://example.test/a.json');
        const waiting = handoff.takeBuffer('https://example.test/a.json');
        const buffer = new ArrayBuffer(8);
        handoff.finish('https://example.test/a.json', buffer, null);
        assert.equal(await waiting, buffer);
        assert.equal(handoff.takeJson(buffer), null);

        handoff.begin('https://example.test/b.json');
        const failed = handoff.takeBuffer('https://example.test/b.json');
        handoff.fail('https://example.test/b.json');
        assert.equal(await failed, null);
    });

    test('keeps the JSON hidden until its buffer is handed out', async () => {
        const handoff = createPreloadHandoff();
        const buffer = new ArrayBuffer(4);
        const parsed = {targets: []};
        handoff.begin('u');
        handoff.finish('u', buffer, parsed);
        assert.equal(handoff.takeJson(buffer), null);
        assert.equal(await handoff.takeBuffer('u'), buffer);
        assert.equal(handoff.takeJson(buffer), parsed);
    });
});

describe('project.json text preparation', () => {
    test('strips real backspace escapes like scratch-parser and keeps literal ones', () => {
        assert.equal(stripBackspaceControlChars('{"x":"a\\bb"}'), '{"x":"ab"}');
        assert.equal(stripBackspaceControlChars('{"x":"a\\\\bb"}'), '{"x":"a\\\\bb"}');
        assert.equal(stripBackspaceControlChars('{"x":"a\\u0008b"}'), '{"x":"ab"}');
        assert.deepEqual(parseProjectJsonText('{"x":"a\\bb"}'), {x: 'ab'});
        assert.deepEqual(parseProjectJsonText('{"x":"a\\\\bb"}'), {x: 'a\\bb'});
        assert.deepEqual(parseProjectJsonText('{"x":"a\\u0008b"}'), {x: 'ab'});
        assert.throws(() => parseProjectJsonText('{not json'));
    });

    test('parses project.json bytes as UTF-8', () => {
        assert.deepEqual(parseProjectJsonBytes(new TextEncoder().encode('{"name":"作品"}')), {name: '作品'});
    });
});

describe('large-list JSON scan', () => {
    test('empties large list contents while strictly scanning the whole input', () => {
        const withList = JSON.parse(projectText);
        withList.targets[0].lists = {numbers: ['numbers', Array.from({length: 1001}, (_, index) => index)]};
        const bytes = new TextEncoder().encode(JSON.stringify(withList));
        const scanned = scanProjectJsonForLargeLists(bytes);
        assert.ok(scanned);
        assert.equal(scanned.stripped.length, 1);
        assert.equal(scanned.stripped[0].targetIndex, 0);
        assert.equal(scanned.stripped[0].id, 'numbers');
        assert.equal(scanned.stripped[0].count, 1001);
        const parsed = JSON.parse(new TextDecoder().decode(scanned.bytes));
        assert.deepEqual(parsed.targets[0].lists.numbers, ['numbers', []]);
        assert.equal(parsed.targets[0].name, 'Stage');
    });

    test('never repairs malformed JSON by cutting bytes out of it', () => {
        const validProject = JSON.parse(projectText);
        validProject.targets[0].lists = {numbers: ['numbers', Array.from({length: 1001}, () => 0)]};
        const large = JSON.stringify(validProject);
        assert.ok(scanProjectJsonForLargeLists(new TextEncoder().encode(large)));
        const contentsEnd = large.indexOf(']]}');
        assert.notEqual(contentsEnd, -1);
        const malformed = [
            `${large.slice(0, contentsEnd)},${large.slice(contentsEnd)}`,
            large.replace('[0,0', '[01,0'),
            `${large.slice(0, contentsEnd)},"unterminated${large.slice(contentsEnd)}`,
            `${large} trailing`,
        ];
        for (const text of malformed) {
            assert.equal(scanProjectJsonForLargeLists(new TextEncoder().encode(text)), null, text.slice(0, 100));
        }
    });
});

describe('fastViewBox (BloodWarp costume fast path)', () => {
    test('reads a complete root viewBox without parsing XML', () => {
        assert.deepEqual(fastViewBox('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20" viewBox="0 0 10 20"><rect/></svg>'),
            {x: 0, y: 0, width: 10, height: 20});
        assert.deepEqual(fastViewBox('<svg viewBox=\'-5.5, 2.25, 1e2, 3.5E1\'/>'),
            {x: -5.5, y: 2.25, width: 100, height: 35});
        assert.deepEqual(fastViewBox('<?xml version="1.0" encoding="UTF-8"?>\n<!-- exported -->\n<svg\n viewBox="1,2,3,4" width="3" height="4">'),
            {x: 1, y: 2, width: 3, height: 4});
        assert.deepEqual(fastViewBox('\n<svg viewBox="0 0 60 60" xmlns="http://www.w3.org/2000/svg"></svg>'),
            {x: 0, y: 0, width: 60, height: 60});
    });

    test('rounds to 32-bit floats like the DOM', () => {
        assert.deepEqual(fastViewBox('<svg viewBox="0.1 -0.2 95.18 66.70001"/>'),
            {x: Math.fround(0.1), y: Math.fround(-0.2), width: Math.fround(95.18), height: Math.fround(66.70001)});
    });

    test('leaves drawings without a complete root viewBox to the normal parser', () => {
        const cases = [
            '',
            '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
            '<svg viewbox="0 0 10 10"/>',
            '<svg viewBox="0 0 10"/>',
            '<svg viewBox="0 0 10 10 10 10"/>',
            '<svg viewBox="0 0 10 10 junk"/>',
            '<svg viewBox="0,,0 10 10"/>',
            '<svg viewBox="0 0 0 10"/>',
            '<svg viewBox="0 0 10 -5"/>',
            '<svg data-viewBox="0 0 10 10"/>',
            '<svg x:viewBox="0 0 10 10"/>',
            '<svg data-viewBox="0 0 9 9" viewBox="0 0 10 10"/>',
            '<svg viewBox="0 0 10 10" viewBox="0 0 10 10"/>',
            '<svg:svg viewBox="0 0 10 10"/>',
            '<svgx viewBox="0 0 10 10"/>',
            '<g><svg viewBox="0 0 10 10"/></g>',
            '<?xml version="1.0"<svg viewBox="0 0 10 10"/>',
            '<!DOCTYPE svg<svg viewBox="0 0 10 10"/>',
            `<svg ${'a="1" '.repeat(1000)} viewBox="0 0 10 10"/>`,
        ];
        for (const text of cases) {
            assert.equal(fastViewBox(text), null, text.slice(0, 80));
        }
    });
});

describe('toolbox updates follow the editor mode', () => {
    const makeHost = inEditor => {
        const events = [];
        const calls = {blocksJson: 0, blocksXml: 0};
        const editingTarget = {id: 'sprite-1', isStage: false};
        const runtime = {
            on() {}, off() {}, emit() {}, targets: [],
            getTargetForStage: () => null,
            getBlocksXML: () => {
                calls.blocksXml++;
                return [{xml: '<xml/>'}];
            },
            getBlocksJSON: () => {
                calls.blocksJson++;
                return [{type: 'event_whenflagclicked'}];
            },
            _blockInfo: [],
        };
        const vm = {
            on() {}, off() {},
            emitWorkspaceUpdate() {},
            emitTargetsUpdate() {},
            runtime,
            renderer: {on() {}, off() {}},
            editingTarget,
        };
        const stage = {updateMonitors() {}, resizeMonitors() {}};
        const api = connectEvents(vm, stage, (type, data) => events.push({type, data}), () => {}, () => {}, {
            inEditor: () => inEditor.value,
            canEmit: () => true,
            canPrompt: () => true,
            isLoading: () => false,
            vmGeneration: () => 1,
            vmLoad: () => null,
        });
        return {api, vm, events, calls, inEditor};
    };

    test('player mode never builds or sends the toolbox or block definitions', () => {
        const inEditor = {value: false};
        const {api, vm, events, calls} = makeHost(inEditor);
        api.updateToolbox(vm.editingTarget);
        vm.emitWorkspaceUpdate();
        assert.deepEqual(events, []);
        assert.equal(calls.blocksJson, 0);
        assert.equal(calls.blocksXml, 0);

        // Entering the editor sends them, once.
        inEditor.value = true;
        api.updateToolbox(vm.editingTarget);
        assert.equal(events.length, 1);
        assert.equal(events[0].type, 'toolboxUpdate');
        assert.equal(events[0].data.blocks_json, '[{"type":"event_whenflagclicked"}]');
        assert.equal(events[0].data.xml, '<xml/>');
        assert.equal(calls.blocksJson, 1);
        assert.equal(calls.blocksXml, 1);
    });
});

describe('single-pass project inspection', () => {
    const scanSizedItems = () => Array.from({length: 1100}, (_, index) => `${index}:${'x'.repeat(4096)}`);

    test('archive entries keep their local header offset', () => {
        const zip = makeZip([
            {name: 'project.json', data: Buffer.from(projectText)},
            {name: 'a.svg', data: Buffer.from(svgBytes)},
        ]);
        const scan = scanZipEntries(zip);
        assert.equal(scan.zip64, false);
        assert.equal(scan.entries.length, 2);
        for (const entry of scan.entries) {
            assert.equal(typeof entry.localOffset, 'number');
            assert.equal(zip.readUInt32LE(entry.localOffset, true), 0x04034b50);
        }
    });

    test('scans the archive and parses project.json once, and the fast loader reuses both', async () => {
        const zip = makeDeflatedZip([
            {name: 'project.json', data: Buffer.from(projectText)},
            {name: 'a.svg', data: Buffer.from(svgBytes)},
        ]);
        const data = zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength);
        const {result: prepared, count} = await countProjectJsonParses(() => inspectProjectInput(data));
        assert.equal(count, 1, 'project.json is parsed once for inspection');
        assert.equal(prepared.kind, 'zip');
        assert.equal(prepared.json.targets.length, 1);
        assert.ok(prepared.fastZip);
        const inflated = await prepared.fastZip.file('a.svg').async('uint8array');
        assert.deepEqual(Array.from(inflated), Array.from(svgBytes));

        const calls = {deserialize: [], loaded: 0};
        const vm = {
            runtime: {
                storage: {},
                handleProjectLoaded() {
                    calls.loaded++;
                },
            },
            async deserializeProject(json, fastZip) {
                calls.deserialize.push([json, fastZip]);
            },
        };
        let prechecks = 0;
        const status = await countProjectJsonParses(() => tryFastLoadProject(vm, prepared, async validated => {
            prechecks++;
            assert.equal(validated, prepared.json);
            return true;
        }));
        assert.equal(status.result, 'loaded');
        assert.equal(status.count, 0, 'the fast loader does not parse project.json again');
        assert.equal(prechecks, 1);
        assert.equal(calls.deserialize.length, 1);
        assert.equal(calls.deserialize[0][0], prepared.json, 'the validated object is already parsed');
        assert.equal(calls.deserialize[0][1], prepared.fastZip, 'the archive is not scanned again');
        assert.equal(prepared.json.projectVersion, 3);
        assert.equal(calls.loaded, 1);
    });

    test('the fast loader skips its pre-check when the installer already ran it', async () => {
        const zip = makeDeflatedZip([{name: 'project.json', data: Buffer.from(projectText)}]);
        const prepared = await inspectProjectInput(zip);
        prepared.prechecked = true;
        let prechecks = 0;
        const vm = {
            runtime: {storage: {}, handleProjectLoaded() {}},
            async deserializeProject() {},
        };
        const status = await tryFastLoadProject(vm, prepared, async () => {
            prechecks++;
            return true;
        });
        assert.equal(status, 'loaded');
        assert.equal(prechecks, 0);
    });

    test('project JSON bytes are parsed once unless the preloader already parsed them', async () => {
        const bytes = projectBytes.buffer.slice(projectBytes.byteOffset, projectBytes.byteOffset + projectBytes.byteLength);

        const fresh = await countProjectJsonParses(() => inspectProjectInput(bytes));
        assert.equal(fresh.count, 1);
        assert.equal(fresh.result.kind, 'bare');
        assert.equal(fresh.result.json.targets.length, 1);

        const preloaded = {targets: project.targets};
        const reused = await countProjectJsonParses(() => inspectProjectInput(bytes, preloaded));
        assert.equal(reused.count, 0, 'the preloader parse is reused, not repeated');
        assert.equal(reused.result.json, preloaded, 'the pre-parsed object is validated in place');
    });

    test('non-JSON binary input is not decoded and falls back to vm.loadProject', async () => {
        const sb2 = new Uint8Array([0x53, 0x63, 0x72, 0x61, 0x74, 0x63, 0x68, 0x56, 0x32, 0x00, 0x00]);
        const prepared = await inspectProjectInput(sb2.buffer);
        assert.equal(prepared.json, null);
        assert.equal(prepared.fastZip, null);
        const vm = {
            runtime: {storage: {}, handleProjectLoaded() {}},
            async deserializeProject() {
                assert.fail('must not deserialize when falling back');
            },
        };
        assert.equal(await tryFastLoadProject(vm, prepared), 'fallback');
    });

    test('a project without targets falls back instead of deserializing', async () => {
        const prepared = await inspectProjectInput(JSON.stringify({foo: 1}));
        assert.equal(prepared.json.foo, 1);
        const vm = {runtime: {storage: {}}, async deserializeProject() { assert.fail('no deserialize'); }};
        assert.equal(await tryFastLoadProject(vm, prepared), 'fallback');
    });

    test('exact deflated project bytes can compile and rehydrate deferred hidden lists', async () => {
        const items = Array.from({length: 1200}, (_, index) => index);
        const withList = JSON.parse(projectText);
        withList.targets[0].lists = {numbers: ['numbers', items]};
        const text = JSON.stringify(withList);
        const zip = makeDeflatedZip([{name: 'project.json', data: Buffer.from(text)}]);
        const prepared = await inspectProjectInput(zip);
        assert.equal(await prepared.readOriginalBytes().then(bytes => new TextDecoder().decode(bytes)), text);
        assert.equal(new TextDecoder().decode(prepared.readOriginalBytesSync()), text);

        const target = {isOriginal: true, isStage: true, variables: {}, getName: () => 'Stage'};
        const vm = {
            runtime: {
                storage: {},
                targets: [],
                handleProjectLoaded() {},
            },
            async deserializeProject(json) {
                assert.equal(json.targets[0].lists.numbers[1].length, 0, 'the hidden list is empty before deserialize');
                target.variables.numbers = {value: json.targets[0].lists.numbers[1]};
                this.runtime.targets.push(target);
            },
        };
        const status = await tryFastLoadProject(vm, prepared, null, {lazyBlocks: true});
        assert.equal(status, 'loaded');
        assert.equal(prepared.compileOriginalBytes, true);
        assert.equal(target.variables.numbers.value.length, 0);
        assert.ok(vm._rwLazyLists, 'the original values are still deferred');

        hydrateLazyVmListsNow(vm);
        assert.deepEqual(target.variables.numbers.value, items);
        assert.equal(vm._rwLazyLists, undefined);
    });

    test('editor and invalid loads restore scanned list contents before validation', async () => {
        const items = scanSizedItems();
        const withList = JSON.parse(projectText);
        withList.targets[0].lists = {numbers: ['numbers', items]};
        const zip = makeDeflatedZip([{name: 'project.json', data: Buffer.from(JSON.stringify(withList))}]);
        const prepared = await inspectProjectInput(zip);
        assert.equal(prepared.json.targets[0].lists.numbers[1].length, 0, 'the player scan starts empty');
        const vm = {
            runtime: {storage: {}, targets: [], handleProjectLoaded() {}},
            async deserializeProject(json) {
                assert.equal(json.targets[0].lists.numbers[1].length, items.length, 'editor input is complete again');
            },
        };
        assert.equal(await tryFastLoadProject(vm, prepared, null, {lazyBlocks: false}), 'loaded');

        const invalid = JSON.parse(JSON.stringify(withList));
        invalid.targets[0].costumes = [null];
        const invalidPrepared = await inspectProjectInput(makeDeflatedZip([
            {name: 'project.json', data: Buffer.from(JSON.stringify(invalid))},
        ]));
        const invalidVm = {
            runtime: {storage: {}, targets: [], handleProjectLoaded() {}},
            async deserializeProject() { assert.fail('invalid scanned input must not deserialize'); },
        };
        assert.equal(await tryFastLoadProject(invalidVm, invalidPrepared, null, {lazyBlocks: true}), 'fallback');
        assert.equal(invalidPrepared.json.targets[0].lists.numbers[1].length, items.length, 'invalid input was reparsed in full');
    });

    test('visible zipped lists are fully parsed while hidden ones stay deferred', async () => {
        const items = scanSizedItems();
        const hiddenItems = scanSizedItems();
        const withList = JSON.parse(projectText);
        withList.targets[0].lists = {
            numbers: ['numbers', items],
            hidden: ['hidden', hiddenItems],
        };
        withList.monitors = [{opcode: 'data_listcontents', id: 'numbers', visible: true}];
        const prepared = await inspectProjectInput(makeDeflatedZip([
            {name: 'project.json', data: Buffer.from(JSON.stringify(withList))},
        ]));
        assert.equal(prepared.strippedLists?.length, 1);
        assert.equal(prepared.strippedLists[0].id, 'hidden');
        assert.equal(prepared.json.targets[0].lists.numbers[1].length, items.length);
        assert.equal(prepared.json.targets[0].lists.hidden[1].length, 0);
    });

    test('visible lists are not deferred, and asynchronous hydration reads original bytes once needed', async () => {
        const items = Array.from({length: 1100}, (_, index) => `item${index}`);
        const withList = JSON.parse(projectText);
        withList.targets[0].lists = {numbers: ['numbers', items]};
        withList.monitors = [{opcode: 'data_listcontents', id: 'numbers', visible: true}];
        const prepared = await inspectProjectInput(new TextEncoder().encode(JSON.stringify(withList)));
        const target = {isOriginal: true, isStage: true, variables: {}, getName: () => 'Stage'};
        const vm = {
            runtime: {storage: {}, targets: [], handleProjectLoaded() {}},
            async deserializeProject(json) {
                assert.equal(json.targets[0].lists.numbers[1].length, items.length, 'visible lists stay installed');
                target.variables.numbers = {value: json.targets[0].lists.numbers[1]};
                this.runtime.targets.push(target);
            },
        };
        assert.equal(await tryFastLoadProject(vm, prepared, null, {lazyBlocks: true}), 'loaded');
        assert.equal(vm._rwLazyLists, undefined);

        // A hidden list in the same bare input is restored through the async byte reader.
        withList.monitors[0].visible = false;
        const prepared2 = await inspectProjectInput(new TextEncoder().encode(JSON.stringify(withList)));
        const target2 = {isOriginal: true, isStage: true, variables: {}, getName: () => 'Stage'};
        const vm2 = {
            runtime: {storage: {}, targets: [], handleProjectLoaded() {}},
            async deserializeProject(json) {
                target2.variables.numbers = {value: json.targets[0].lists.numbers[1]};
                this.runtime.targets.push(target2);
            },
        };
        assert.equal(await tryFastLoadProject(vm2, prepared2, null, {lazyBlocks: true}), 'loaded');
        assert.equal(target2.variables.numbers.value.length, 0);
        await hydrateLazyVmLists(vm2, {useEngine: false});
        assert.deepEqual(target2.variables.numbers.value, items);
    });

    test('custom-stage monitor positions decide whether original bytes are exact', async () => {
        const loadWithMonitorX = async x => {
            const custom = JSON.parse(projectText);
            custom.targets[0].comments = {
                config: {
                    blockId: null,
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100,
                    minimized: true,
                    text: '{"width":960,"height":720} // _twconfig_',
                },
            };
            custom.targets[0].variables = {numbers: ['numbers', 1]};
            custom.monitors = [{opcode: 'data_variable', id: 'numbers', visible: true, x, y: 100, params: {VARIABLE: 'numbers'}}];
            const prepared = await inspectProjectInput(new TextEncoder().encode(JSON.stringify(custom)));
            const vm = {
                runtime: {storage: {}, targets: [], handleProjectLoaded() {}},
                async deserializeProject() {},
            };
            assert.equal(await tryFastLoadProject(vm, prepared), 'loaded');
            return prepared.compileOriginalBytes === true;
        };
        assert.equal(await loadWithMonitorX(100), true, 'inside the enlarged stage, the monitor round-trips');
        assert.equal(await loadWithMonitorX(-300), false, 'a monitor clamped by the stage shift needs serialization');
    });

    test('malformed asset entries fall back instead of breaking the duplicate scan', async () => {
        const malformed = JSON.parse(projectText);
        malformed.targets[0].costumes = [null];
        const prepared = await inspectProjectInput(new TextEncoder().encode(JSON.stringify(malformed)));
        const vm = {
            runtime: {storage: {}, handleProjectLoaded() {}},
            async deserializeProject() { assert.fail('must not deserialize an invalid project'); },
        };
        assert.equal(await tryFastLoadProject(vm, prepared), 'fallback');
    });

    test('duplicated archive entries are rejected before any project.json parse', async () => {
        const zip = makeZip([
            {name: 'project.json', data: Buffer.from(projectText)},
            {name: 'PROJECT.JSON', data: Buffer.from(projectText)},
        ]);
        const {count} = await countProjectJsonParses(() =>
            assert.rejects(() => inspectProjectInput(zip), ProjectRejected));
        assert.equal(count, 0);
    });
});
