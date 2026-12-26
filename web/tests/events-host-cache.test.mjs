// SPDX-License-Identifier: GPL-3.0-only
//
// Unit tests for web/events.js workspace/toolbox/monitor bookkeeping:
// - Blockly edits invalidate only the edited target's workspace frame, and the synchronous
//   PROJECT_CHANGED of that edit must not discard other sprites' cached frames.
// - Unchanged toolbox XML/JSON definitions are not rebuilt or re-sent.
// - targetsUpdate avoids rebuilding metadata when only the editing position changed.
// - MONITORS_UPDATE skips monitor-block syncing while visibility is unchanged.
//
// Run with: node --test web/tests/events-host-cache.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {blockEventInvalidationScope, connectEvents} from '../events.js';

function emitter() {
    const listeners = new Map();
    return {
        on(type, fn) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
            return this;
        },
        off(type, fn) {
            const list = listeners.get(type);
            if (!list) return this;
            const index = list.indexOf(fn);
            if (index !== -1) list.splice(index, 1);
            return this;
        },
        emit(type, ...args) {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(...args);
            return true;
        },
    };
}

function makeBlock(id) {
    return {
        id,
        opcode: 'motion_movesteps',
        x: 0,
        y: 0,
        inputs: {},
        fields: {},
        topLevel: true,
        shadow: false,
        next: null,
    };
}

function makeTarget(id, {isStage = false} = {}) {
    const blocksMap = {[`${id}-block`]: makeBlock(`${id}-block`)};
    const blocks = {
        _scripts: [`${id}-block`],
        reads: 0,
    };
    Object.defineProperty(blocks, '_blocks', {
        get() {
            blocks.reads++;
            return blocksMap;
        },
    });
    return {
        id,
        name: id,
        isStage,
        x: 0,
        y: 0,
        direction: 90,
        size: 100,
        visible: true,
        draggable: false,
        rotationStyle: 'all around',
        currentCostume: 0,
        costumes: [],
        sounds: [],
        variables: {},
        comments: {},
        blocks,
    };
}

function makeTargetsUpdateEntry(target) {
    return {
        id: target.id,
        name: target.name,
        isStage: target.isStage,
        x: target.x,
        y: target.y,
        direction: target.direction,
        size: target.size,
        visible: target.visible,
        draggable: target.draggable,
        rotationStyle: target.rotationStyle,
        currentCostume: target.currentCostume,
        costumes: target.costumes.map(c => ({...c})),
        sounds: target.sounds.map(s => ({...s})),
        variables: {...target.variables},
    };
}

function setup() {
    const runtime = emitter();
    const vm = emitter();
    const stage = makeTarget('stage', {isStage: true});
    const a = makeTarget('sprite-a');
    const b = makeTarget('sprite-b');
    runtime.targets = [stage, a, b];
    runtime.threads = [];
    runtime._blockInfo = [];
    runtime.platform = null;
    runtime.getTargetForStage = () => stage;
    runtime.hasCloudData = () => false;
    runtime.monitorBlocks = {getBlock: () => null};
    runtime.getBlocksJSON = () => [{type: 'motion_movesteps'}];
    runtime.getBlocksXML = () => [{id: 'motion', xml: '<category id="motion"/>'}];
    vm.runtime = runtime;
    vm.renderer = emitter();
    vm.editingTarget = a;
    vm.listenerCount = () => 0;
    vm.emitWorkspaceUpdate = () => {};
    vm.deserializeProject = () => Promise.resolve();
    const stageStub = {resizeMonitors() {}, updateMonitors() {}};
    const events = [];
    const binaries = [];
    let loading = false;
    let inBlockDispatch = false;
    const api = connectEvents(
        vm,
        stageStub,
        (type, data) => events.push({type, ...data}),
        error => { throw error; },
        frame => binaries.push(frame),
        {
            inEditor: () => true,
            canEmit: () => true,
            canPrompt: () => true,
            vmGeneration: () => 1,
            isLoading: () => loading,
            isBlockDispatch: () => inBlockDispatch,
            onWorkspaceRejected: message => { throw new Error(message); },
        },
    );
    return {
        vm, runtime, stage, a, b, events, binaries, api, stageStub,
        setLoading: value => { loading = Boolean(value); },
        dispatch: fn => {
            inBlockDispatch = true;
            try {
                return fn();
            } finally {
                inBlockDispatch = false;
            }
        },
    };
}

describe('blockEventInvalidationScope', () => {
    it('scopes ordinary workspace events to the editing target and widens variable events', () => {
        assert.equal(blockEventInvalidationScope({type: 'move'}), 'editing');
        assert.equal(blockEventInvalidationScope({type: 'change', element: 'field'}), 'editing');
        assert.equal(blockEventInvalidationScope({type: 'comment_create'}), 'editing');
        assert.equal(blockEventInvalidationScope({type: 'endDrag', isOutside: false}), 'editing');
        assert.equal(blockEventInvalidationScope({type: 'endDrag', isOutside: true}), null);
        assert.equal(blockEventInvalidationScope({type: 'var_create'}), null);
        assert.equal(blockEventInvalidationScope({type: 'var_rename'}), null);
        assert.equal(blockEventInvalidationScope({type: 'var_delete'}), null);
        assert.equal(blockEventInvalidationScope({type: 'change'}, 'variable'), null);
        assert.equal(blockEventInvalidationScope({type: 'create'}, 'flyout'), null);
        assert.equal(blockEventInvalidationScope({type: 'change'}, 'monitor'), null);
    });
});

describe('workspace binary frame cache', () => {
    it('re-encodes only the edited target and keeps other sprites cached across the edit', () => {
        const host = setup();
        const {vm, api, a, b} = host;

        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 1);
        assert.equal(host.binaries.length, 1);

        vm.editingTarget = b;
        vm.emitWorkspaceUpdate();
        assert.equal(b.blocks.reads, 1);
        assert.equal(host.binaries.length, 2);

        // Switching back re-sends A's cached frame without encoding it again.
        vm.editingTarget = a;
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 1);
        assert.equal(host.binaries.length, 3);

        // Editing one block of A: dispatchBlock invalidated A before the VM's PROJECT_CHANGED.
        api.invalidateWorkspaceCache(a.id);
        host.dispatch(() => vm.emit('PROJECT_CHANGED'));
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 2);
        assert.equal(host.binaries.length, 4);

        // B was untouched, so its cached frame survives the edit in A.
        vm.editingTarget = b;
        vm.emitWorkspaceUpdate();
        assert.equal(b.blocks.reads, 1);
        assert.equal(host.binaries.length, 5);

        // A PROJECT_CHANGED outside dispatchBlock can affect several targets: drop all frames.
        vm.emit('PROJECT_CHANGED');
        vm.editingTarget = a;
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 3);
        assert.equal(host.binaries.length, 6);
    });

    it('invalidates a single target when asked, or all targets without an id', () => {
        const host = setup();
        const {vm, api, a, b} = host;
        vm.emitWorkspaceUpdate();
        vm.editingTarget = b;
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 1);
        assert.equal(b.blocks.reads, 1);

        api.invalidateWorkspaceCache(a.id);
        vm.editingTarget = a;
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 2);
        vm.editingTarget = b;
        vm.emitWorkspaceUpdate();
        assert.equal(b.blocks.reads, 1);

        api.invalidateWorkspaceCache();
        vm.editingTarget = a;
        vm.emitWorkspaceUpdate();
        assert.equal(a.blocks.reads, 3);
    });
});

describe('toolbox update deduplication', () => {
    it('skips toolbox updates while deserializing and sends definitions once after PROJECT_LOADED', () => {
        const host = setup();
        const {vm, runtime, api, events} = host;
        let xmlCalls = 0;
        let jsonCalls = 0;
        runtime.getBlocksXML = () => {
            xmlCalls++;
            return [{id: 'motion', xml: '<category id="motion"/>'}];
        };
        runtime.getBlocksJSON = () => {
            jsonCalls++;
            return [{type: 'motion_movesteps'}];
        };
        const toolboxEvents = () => events.filter(event => event.type === 'toolboxUpdate');

        host.setLoading(true);
        vm.emitWorkspaceUpdate();
        assert.equal(toolboxEvents().length, 0);
        assert.equal(xmlCalls, 0);
        assert.equal(jsonCalls, 0);

        host.setLoading(false);
        vm.emitWorkspaceUpdate();
        assert.equal(toolboxEvents().length, 1);
        assert.equal(toolboxEvents()[0].xml, '<category id="motion"/>');
        assert.equal(toolboxEvents()[0].blocks_json, '[{"type":"motion_movesteps"}]');
        assert.equal(xmlCalls, 1);
        assert.equal(jsonCalls, 1);

        // Same target and grammar: reuse the XML string and omit the unchanged grammar table.
        vm.emitWorkspaceUpdate();
        assert.equal(toolboxEvents().length, 2);
        assert.equal(toolboxEvents()[1].xml, '<category id="motion"/>');
        assert.equal(toolboxEvents()[1].blocks_json, '');
        assert.equal(xmlCalls, 1);
        assert.equal(jsonCalls, 1);

        // Locale changes invalidate both the grammar and the toolbox XML.
        api.invalidateBlocksJson();
        api.updateToolbox();
        assert.equal(toolboxEvents().length, 3);
        assert.equal(toolboxEvents()[2].blocks_json, '[{"type":"motion_movesteps"}]');
        assert.equal(xmlCalls, 2);
        assert.equal(jsonCalls, 2);

        // PROJECT_LOADED clears the Rust-side last_blocks_json, so the next update sends all of it.
        runtime.emit('PROJECT_LOADED');
        api.updateToolbox();
        assert.equal(toolboxEvents().length, 4);
        assert.equal(toolboxEvents()[3].blocks_json, '[{"type":"motion_movesteps"}]');
        assert.equal(xmlCalls, 3);
        assert.equal(jsonCalls, 3);
    });
});

describe('targetsUpdate change detection', () => {
    it('only resolves the lazy target list and emits when structure or dynamic fields change', () => {
        const host = setup();
        const {vm, events, stage, a, b} = host;
        let targetListReads = 0;
        const targetList = () => [makeTargetsUpdateEntry(stage), makeTargetsUpdateEntry(a), makeTargetsUpdateEntry(b)];
        const emitTargets = () => vm.emit('targetsUpdate', {
            editingTarget: a.id,
            get targetList() {
                targetListReads++;
                return targetList();
            },
        });
        const targetUpdates = () => events.filter(event => event.type === 'targetsUpdate');
        const positionUpdates = () => events.filter(event => event.type === 'editingTargetPosition');

        emitTargets();
        assert.equal(targetUpdates().length, 1);
        assert.equal(positionUpdates().length, 1);
        assert.equal(targetListReads, 1);

        // A moving sprite changes only its position: the lazy targetList getter (which calls
        // toJSON for every target) is never evaluated.
        a.x = 25;
        a.y = -10;
        emitTargets();
        assert.equal(targetUpdates().length, 1);
        assert.equal(positionUpdates().length, 2);
        assert.equal(targetListReads, 1);

        // Size is part of the dynamic signature for the editing target.
        a.size = 150;
        emitTargets();
        assert.equal(targetUpdates().length, 2);
        assert.equal(targetListReads, 2);
        assert.equal(targetUpdates()[1].targets.length, 3);

        // Costume names are structural.
        a.costumes.push({name: 'costume1', assetId: 'asset1', dataFormat: 'svg'});
        emitTargets();
        assert.equal(targetUpdates().length, 3);
        assert.equal(targetListReads, 3);

        a.costumes[0].name = 'renamed';
        emitTargets();
        assert.equal(targetUpdates().length, 4);
        assert.equal(targetListReads, 4);

        // Same metadata again: skipped without reading targetList.
        emitTargets();
        assert.equal(targetUpdates().length, 4);
        assert.equal(targetListReads, 4);
    });
});

describe('monitor visibility updates', () => {
    it('skips monitor-block syncing and monitorsUpdate until visibility changes', () => {
        const host = setup();
        const {vm, runtime, events, stageStub} = host;
        let blockLookups = 0;
        let stageUpdates = 0;
        const wasUpdate = stageStub.updateMonitors.bind(stageStub);
        stageStub.updateMonitors = monitors => {
            stageUpdates++;
            wasUpdate(monitors);
        };
        runtime.monitorBlocks = {
            getBlock() {
                blockLookups++;
                return {isMonitored: false};
            },
        };
        const makeMonitor = (id, visible) => ({id, visible, mode: 'default', opcode: 'data_variable'});
        const monitorsUpdate = () => events.filter(event => event.type === 'monitorsUpdate');

        let records = [makeMonitor('m1', true), makeMonitor('m2', false)];
        vm.emit('MONITORS_UPDATE', {values: () => records});
        assert.equal(stageUpdates, 1);
        assert.equal(blockLookups, 2);
        assert.equal(monitorsUpdate().length, 1);
        assert.deepEqual(JSON.parse(monitorsUpdate()[0].monitors_json),
            [{id: 'm1', visible: true}, {id: 'm2', visible: false}]);

        // Values changed, visibility did not.
        records = [makeMonitor('m1', true), makeMonitor('m2', false)];
        vm.emit('MONITORS_UPDATE', {values: () => records});
        assert.equal(stageUpdates, 2);
        assert.equal(blockLookups, 2);
        assert.equal(monitorsUpdate().length, 1);

        // Visibility of one monitor changed.
        records = [makeMonitor('m1', true), makeMonitor('m2', true)];
        vm.emit('MONITORS_UPDATE', {values: () => records});
        assert.equal(blockLookups, 4);
        assert.equal(monitorsUpdate().length, 2);

        // Adding a hidden monitor syncs its block but does not change the visible set.
        records = [makeMonitor('m1', true), makeMonitor('m2', true), makeMonitor('m3', false)];
        vm.emit('MONITORS_UPDATE', {values: () => records});
        assert.equal(blockLookups, 7);
        assert.equal(monitorsUpdate().length, 2);
    });

    it('forwards only the monitor ids whose records changed', () => {
        const host = setup();
        const {vm, runtime, stageStub} = host;
        const updates = [];
        stageStub.updateMonitors = (monitors, changed) => updates.push({monitors, changed});
        const record = {
            id: 'm1', visible: true, mode: 'default', opcode: 'data_variable', value: 1,
            merge(delta) {
                let changed = false;
                for (const [key, value] of Object.entries(delta)) {
                    if (!Object.is(this[key], value)) {
                        this[key] = value;
                        changed = true;
                    }
                }
                return changed;
            },
        };
        const state = {
            map: new Map([[record.id, record]]),
            set(id, delta) {
                const current = this.map.get(id);
                if (current) current.merge(delta);
                else this.map.set(id, {...delta});
            },
            delete(id) {
                this.map.delete(id);
            },
            filter(callback) {
                for (const [id, current] of [...this.map]) if (!callback(current)) this.map.delete(id);
            },
        };
        runtime._monitorState = state;
        const payload = () => ({values: () => Array.from(state.map.values())});

        vm.emit('MONITORS_UPDATE', payload());
        assert.equal(updates.length, 1);
        assert.equal(updates[0].changed, undefined);

        state.set(record.id, {id: record.id, value: 1});
        vm.emit('MONITORS_UPDATE', payload());
        assert.equal(updates.length, 1, 'an unchanged record is not repainted');

        state.set(record.id, {id: record.id, value: 2});
        vm.emit('MONITORS_UPDATE', payload());
        assert.equal(updates.length, 2);
        assert.equal(updates[0].monitors, updates[1].monitors);
        assert.equal(updates[1].monitors[0].value, 2);
        assert.deepEqual([...updates[1].changed], ['m1']);

        state.set(record.id, {id: record.id, visible: false});
        vm.emit('MONITORS_UPDATE', payload());
        assert.equal(updates.length, 3);
        assert.notEqual(updates[1].monitors, updates[2].monitors);
        assert.equal(updates[2].monitors.length, 0);
        assert.equal(updates[2].changed, undefined);
    });
});
