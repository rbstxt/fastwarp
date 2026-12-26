// SPDX-License-Identifier: GPL-3.0-only
// Deferred scratch-vm block hydration for player-mode project loads.
//
// The engine compiles the serialized project bytes, so a player does not need scratch-vm's
// per-block JavaScript objects until the editor opens or scratch-vm itself has to run the
// project. The fast loader keeps the serialized `blocks` objects aside and installs empty block
// containers first; this module puts them back exactly where sb3.deserialize would have.

import sb3 from 'scratch-vm/src/serialization/sb3.js';
import {parseProjectJsonBytes} from './sb3-json.js';

const {deserializeBlocks, getExtensionIdForOpcode} = sb3;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// scratch-vm src/serialization/sb3.js fixSporkCompatibility. It runs after createBlock there too:
// the block records in the container are the same objects, so repairing them here updates both.
function fixSporkCompatibility(blocks) {
    for (const blockId in blocks) {
        if (!hasOwn(blocks, blockId)) continue;
        const block = blocks[blockId];
        switch (block.opcode) {
        case 'procedures_prototype':
            block.shadow = true;
            break;
        case 'argument_reporter_string_number':
        case 'argument_reporter_boolean': {
            const parent = blocks[block.parent];
            if (parent && parent.opcode === 'procedures_prototype') {
                block.shadow = true;
            }
            break;
        }
        case 'control_stop': {
            if (!block.mutation) {
                const stopOption = block.fields?.STOP_OPTION?.value;
                const hasNext = stopOption === 'other scripts in sprite' || stopOption === 'other scripts in stage';
                block.mutation = {
                    tagName: 'mutation',
                    hasnext: hasNext ? 'true' : 'false',
                    children: [],
                };
            }
            break;
        }
        }
    }
}

export function hasUnsafeVariableIds(json) {
    const unsafe = /[<>&'"]/;
    for (const target of json?.targets || []) {
        for (const group of ['variables', 'lists', 'broadcasts']) {
            for (const id of Object.keys(target?.[group] || {})) {
                if (unsafe.test(id)) return true;
            }
        }
    }
    return false;
}

/**
 * Remove serialized block graphs before sb3.deserialize. Returns a per-target array of the
 * original objects, or null when this project cannot use the lazy path. The objects are shared
 * with the parsed project, so no copy is made; everything else in the parsed project can be
 * collected after installation.
 */
export function takeLazyBlocks(json) {
    if (!json || !Array.isArray(json.targets) || hasUnsafeVariableIds(json)) return null;
    const taken = [];
    for (const target of json.targets) {
        if (!target || typeof target !== 'object') return null;
        const blocks = target.blocks;
        taken.push(blocks && typeof blocks === 'object' ? blocks : {});
        target.blocks = {};
    }
    return taken;
}

const installedTargetsMatch = (targets, sourceTargets) => {
    if (!Array.isArray(sourceTargets) || targets.length !== sourceTargets.length) return false;
    return targets.every((target, index) => {
        const source = sourceTargets[index];
        if (!target || !source || target.isStage !== Boolean(source.isStage)) return false;
        const name = typeof target.getName === 'function' ? target.getName() : target.sprite?.name;
        return name === source.name;
    });
};

/** Attach the serialized graphs to the installed targets, in original target-pane order. */
export function installLazyBlocks(vm, taken, extensionURLs, sourceTargets = null) {
    if (!taken) return true;
    const targets = vm.runtime.targets.filter(target => target.isOriginal);
    if (!installedTargetsMatch(targets, sourceTargets)) return false;
    targets.forEach((target, index) => {
        Object.defineProperty(target, '_rwLazyBlocks', {
            value: taken[index],
            writable: true,
            configurable: true,
        });
    });
    Object.defineProperty(vm, '_rwLazyBlockExtensions', {
        value: {
            urls: extensionURLs && typeof extensionURLs === 'object' ? {...extensionURLs} : {},
        },
        writable: true,
        configurable: true,
    });
    return true;
}

/**
 * Synchronously recreate scratch-vm's block objects. Custom extension loading is asynchronous
 * and is returned separately; serialization and workspace emission only need the blocks.
 */
export function hydrateLazyVmBlocksNow(vm) {
    const targets = vm?.runtime?.targets?.filter(target => target._rwLazyBlocks) || [];
    if (targets.length === 0) return null;
    const extensionIDs = new Set();
    const runtime = vm.runtime;
    const emitProjectChanged = runtime.emitProjectChanged;
    // createBlock reports every restored record as an edit. Restoring what the file already
    // contained is not an edit, and must not invalidate a compiled player session either.
    runtime.emitProjectChanged = () => {};
    try {
        for (const target of targets) {
            const serialized = target._rwLazyBlocks;
            deserializeBlocks(serialized);
            for (const blockId in serialized) {
                if (!hasOwn(serialized, blockId)) continue;
                const block = serialized[blockId];
                target.blocks.createBlock(block);
                const extensionID = getExtensionIdForOpcode(block.opcode);
                if (extensionID) extensionIDs.add(extensionID);
            }
            fixSporkCompatibility(serialized);
            delete target._rwLazyBlocks;
        }
    } finally {
        runtime.emitProjectChanged = emitProjectChanged;
    }

    const urls = new Map(Object.entries(vm._rwLazyBlockExtensions?.urls || {}));
    delete vm._rwLazyBlockExtensions;
    if (extensionIDs.size === 0) return null;
    return vm._loadExtensions([...extensionIDs], urls).catch(error => {
        console.warn('[FastWarp] Deferred extension load failed', error);
    });
}

/** Hydrate blocks and wait for any extensions scratch-vm needs in order to execute them. */
export async function hydrateLazyVmBlocks(vm) {
    const extensions = hydrateLazyVmBlocksNow(vm);
    if (extensions) await extensions;
}

const LAZY_LIST_MIN_ITEMS = 1000;

/**
 * Replace large hidden list contents with empty arrays before sb3.deserialize. The values are
 * not retained here: the engine reads them from the original project bytes, and scratch-vm gets
 * them back from the engine or by reading those bytes again only when editing/fallback needs them.
 */
export function takeLazyLists(json, scannedLists = null) {
    if (hasUnsafeVariableIds(json)) return null;
    const visible = new Set();
    for (const monitor of json?.monitors || []) {
        if (monitor?.opcode === 'data_listcontents' && monitor.visible) visible.add(monitor.id);
    }
    const taken = [];
    if (scannedLists) {
        // A byte scan already emptied these arrays before JSON.parse. Keep only their identity
        // here; the values remain solely in the original bytes until scratch-vm needs them.
        for (const item of scannedLists) {
            const list = json?.targets?.[item.targetIndex]?.lists?.[item.id];
            if (!Array.isArray(list?.[1]) || list[1].length !== 0 || visible.has(item.id)) continue;
            taken.push({targetIndex: item.targetIndex, id: item.id});
        }
        return taken.length ? taken : null;
    }
    (json?.targets || []).forEach((target, targetIndex) => {
        for (const [id, list] of Object.entries(target?.lists || {})) {
            const items = Array.isArray(list) ? list[1] : null;
            if (!Array.isArray(items) || items.length < LAZY_LIST_MIN_ITEMS || visible.has(id)) continue;
            list[1] = [];
            taken.push({targetIndex, id});
        }
    });
    return taken.length ? taken : null;
}

/** Remember which installed variable objects have deferred list contents. */
export function installLazyLists(vm, taken, readOriginalBytes, readOriginalBytesSync = null, sourceTargets = null) {
    if (!taken || typeof readOriginalBytes !== 'function') return true;
    const targets = vm.runtime.targets.filter(target => target.isOriginal);
    if (!installedTargetsMatch(targets, sourceTargets)) return false;
    const entries = [];
    for (const item of taken) {
        const target = targets[item.targetIndex];
        const variable = target?.variables?.[item.id];
        if (!target || !variable) return false;
        entries.push({target, id: item.id, targetIndex: item.targetIndex, variable});
    }
    Object.defineProperty(vm, '_rwLazyLists', {
        value: {entries, readOriginalBytes, readOriginalBytesSync, promise: null},
        writable: true,
        configurable: true,
    });
    return true;
}

/** The engine has written current list contents back; no original-value hydration is pending. */
export function markLazyListsMaterialized(vm) {
    if (vm?._rwLazyLists) delete vm._rwLazyLists;
}

function hydrateLazyVmListsFromBytes(vm, pending, bytes) {
    if (!bytes) throw new Error('Original project bytes are unavailable');
    const json = parseProjectJsonBytes(bytes);
    for (const entry of pending.entries) {
        if (!vm.runtime.targets.includes(entry.target)) continue;
        const items = json.targets?.[entry.targetIndex]?.lists?.[entry.id]?.[1];
        if (!Array.isArray(items)) throw new Error(`Original list ${entry.id} is unavailable`);
        entry.variable.value = items;
        entry.variable._monitorUpToDate = false;
    }
}

/**
 * Synchronously materialize deferred list contents for scratch-vm's synchronous serializer.
 * An active engine session is authoritative and is pulled first; before it starts, the exact
 * original bytes still describe every deferred list. Rare compressed archives are inflated here
 * only because a synchronous caller left no later point at which correctness could be preserved.
 */
export function hydrateLazyVmListsNow(vm) {
    const pending = vm?._rwLazyLists;
    if (!pending) return;
    if (typeof vm.blood?.session === 'function' && vm.blood.session()) {
        vm.blood.pull(true);
        if (!vm._rwLazyLists) return;
    }
    if (typeof pending.readOriginalBytesSync !== 'function') throw new Error('Original project bytes are unavailable');
    hydrateLazyVmListsFromBytes(vm, pending, pending.readOriginalBytesSync());
    if (vm._rwLazyLists === pending) delete vm._rwLazyLists;
}

/**
 * Materialize deferred list contents. While the engine owns or has compiled the project, the
 * current values come from its memory. Otherwise the untouched original project bytes are read
 * again; this second parse is deferred until scratch-vm genuinely needs the values.
 */
export async function hydrateLazyVmLists(vm, {useEngine = true} = {}) {
    const pending = vm?._rwLazyLists;
    if (!pending) return;
    if (!pending.promise) {
        pending.promise = (async () => {
            let populated = false;
            if (useEngine && typeof vm.blood?.populateLists === 'function') {
                populated = await vm.blood.populateLists();
            }
            if (!populated && vm._rwLazyLists === pending) hydrateLazyVmListsFromBytes(vm, pending, await pending.readOriginalBytes());
            if (vm._rwLazyLists === pending) delete vm._rwLazyLists;
        })().catch(error => {
            if (vm._rwLazyLists === pending) pending.promise = null;
            throw error;
        });
    }
    await pending.promise;
}

/** Iterate serialized-or-hydrated block records, for compile-time feature checks. */
export function eachProjectBlock(vm, callback) {
    for (const target of vm.runtime.targets) {
        if (!target.isOriginal) continue;
        const blocks = target._rwLazyBlocks || target.blocks?._blocks || {};
        for (const block of Object.values(blocks)) callback(block);
    }
}
