import {encodeWorkspaceBinary, frameWorkspaceBinary} from './workspace-binary.js';
import {ProjectRejected} from './project-guard.js';
import {perfMark, perfSpan} from './perf-marks.js';

const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;

/**
 * How much of the workspace frame cache a VM Blockly event invalidates.
 * Returns `null` when blocks of every target may change (variable events, flyout/monitor
 * listeners, cross-sprite drops) and `'editing'` for ordinary edits to the editing target.
 */
export function blockEventInvalidationScope(event, listener = event?.listener ?? 'workspace') {
    const type = event?.type;
    if (listener !== 'workspace' ||
        type === 'var_create' || type === 'var_rename' || type === 'var_delete' ||
        (type === 'endDrag' && event?.isOutside)) {
        return null;
    }
    return 'editing';
}

function costumeInfo(costume) {
    return {
        name: costume.name,
        asset_id: costume.assetId ?? '',
        data_format: costume.dataFormat ?? '',
        bitmap_resolution: finite(costume.bitmapResolution, 1),
        rotation_center_x: finite(costume.rotationCenterX, 0),
        rotation_center_y: finite(costume.rotationCenterY, 0),
        size: costume.size?.length === 2 && costume.size.every(Number.isFinite) ? Array.from(costume.size) : null,
    };
}

function soundInfo(sound) {
    return {
        name: sound.name,
        asset_id: sound.assetId ?? '',
        sound_id: sound.soundId ?? '',
        data_format: sound.dataFormat ?? '',
        rate: finite(sound.rate, 0),
        sample_count: finite(sound.sampleCount, 0),
    };
}

function targetInfo(target) {
    const vars = target.variables ? Object.values(target.variables) : [];
    return {
        id: target.id,
        name: target.name,
        is_stage: target.isStage,
        x: finite(target.x, 0),
        y: finite(target.y, 0),
        size: finite(target.size, 100),
        direction: finite(target.direction, 90),
        visible: target.visible ?? true,
        draggable: target.draggable ?? false,
        rotation_style: target.rotationStyle ?? 'all around',
        current_costume: target.currentCostume,
        costumes: target.costumes.map(costumeInfo),
        sounds: target.sounds.map(soundInfo),
        variables: vars.map(v => ({
            id: String(v.id ?? ''),
            name: String(v.name ?? ''),
            kind: String(v.type ?? ''),
            is_cloud: Boolean(v.isCloud),
        })),
    };
}

function normalizeMenuOptions(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (typeof item === 'string' || typeof item === 'number') {
            const s = String(item);
            out.push([s, s]);
        } else if (Array.isArray(item) && item.length >= 2) {
            out.push([String(item[0] ?? ''), item[1] == null ? null : String(item[1])]);
        } else if (item && typeof item === 'object') {
            const text = String(item.text ?? item.value ?? '');
            const value = item.value == null ? text : String(item.value);
            out.push([text, value]);
        }
    }
    return out;
}

function prepareBlockJsonForTransport(blockJson, extensionMenuFns) {
    if (!blockJson || typeof blockJson !== 'object') return blockJson;
    let copy = null;
    for (const key of Object.keys(blockJson)) {
        if (!/^args\d+$/.test(key)) continue;
        const args = blockJson[key];
        if (!Array.isArray(args)) continue;
        let argsCopy = null;
        for (let j = 0; j < args.length; j++) {
            const arg = args[j];
            if (arg && typeof arg.options === 'function') {
                const fn = arg.options;
                const menuKey = `${blockJson.type}\0${arg.name}`;
                extensionMenuFns.set(menuKey, fn);
                let initial = [];
                try {
                    initial = normalizeMenuOptions(fn());
                } catch {
                    initial = [];
                }
                if (!copy) copy = {...blockJson};
                if (!argsCopy) {
                    argsCopy = args.slice();
                    copy[key] = argsCopy;
                }
                argsCopy[j] = {
                    ...arg,
                    options: initial,
                    dynamicMenu: menuKey,
                };
            }
        }
    }
    return copy ?? blockJson;
}

function prepareCategoryForTransport(category, extensionMenuFns) {
    if (!category || typeof category !== 'object') return category;
    const mapEntry = item => {
        if (!item || typeof item !== 'object' || !item.json) return item;
        const prepared = prepareBlockJsonForTransport(item.json, extensionMenuFns);
        return prepared === item.json ? item : {...item, json: prepared};
    };
    const next = {...category};
    if (Array.isArray(category.menus)) next.menus = category.menus.map(mapEntry);
    if (Array.isArray(category.blocks)) next.blocks = category.blocks.map(mapEntry);
    next.customFieldTypes = Object.fromEntries(
        Object.entries(category.customFieldTypes ?? {}).map(([name, field]) => [
            name, {...field, scratchBlocksDefinition: mapEntry(field.scratchBlocksDefinition)}
        ])
    );
    return next;
}

export function connectEvents(vm, stage, emit, reportError, emitBinary, mode = null) {
    const runtime = vm.runtime;
    const canEmit = () => mode?.canEmit?.() ?? true;
    const canPrompt = () => mode?.canPrompt?.() ?? true;
    // Workspace trees are only materialized for the editor. In the player / fullscreen / embed,
    // TurboWarp never builds a block workspace, and neither do we: encoding 1,413 records that
    // expand to ~1M blocks is the entire #700594743 freeze (web/project-guard.js).
    const inEditorMode = () => (typeof mode?.inEditor === 'function' ? Boolean(mode.inEditor()) : true);
    const onWorkspaceRejected = message => {
        if (typeof mode?.onWorkspaceRejected === 'function') mode.onWorkspaceRejected(message);
        else reportError(new ProjectRejected(message), 'workspaceUpdate');
    };
    let cachedBlocksJson = null;
    let blocksJsonGeneration = 0;
    let lastSentBlocksJsonGeneration = -1;
    let toolboxGeneration = 0;
    let toolboxXmlKey = null;
    let toolboxXml = '';
    const encodedWorkspaceCache = new Map();
    const extensionMenuFns = new Map();
    const invalidateBlocksJsonCache = () => {
        cachedBlocksJson = null;
        blocksJsonGeneration++;
        toolboxGeneration++;
        toolboxXmlKey = null;
        toolboxXml = '';
    };
    const evaluateExtensionMenu = (opcode, fieldName) => {
        const fn = extensionMenuFns.get(`${opcode}\0${fieldName}`);
        if (typeof fn !== 'function') return null;
        try {
            return normalizeMenuOptions(fn()).filter(pair => pair[1] !== null);
        } catch {
            return [];
        }
    };
    const getBlocksJson = () => {
        if (cachedBlocksJson === null) {
            // scratch-vm runtime.js:getBlocksJSON returns only ordinary blocks.
            // scratch-gui containers/blocks.jsx:handleExtensionAdded also defines
            // the reporter menus and custom field shadows for every category.
            const shadowDefinitions = runtime._blockInfo.flatMap(category => [
                ...category.menus.map(menu => menu.json),
                ...Object.values(category.customFieldTypes).map(field => field.scratchBlocksDefinition.json),
            ]);
            const raw = [...runtime.getBlocksJSON(), ...shadowDefinitions].map(entry => {
                if (typeof entry === 'string') return entry;
                return prepareBlockJsonForTransport(entry, extensionMenuFns);
            });
            cachedBlocksJson = JSON.stringify(raw);
        }
        return cachedBlocksJson;
    };
    const toolboxXmlFor = target => {
        const kind = target ? (target.isStage ? 'stage' : 'sprite') : 'all';
        const key = `${kind}:${toolboxGeneration}`;
        if (toolboxXmlKey === key) return toolboxXml;
        toolboxXml = runtime.getBlocksXML(target).map(category => category.xml).join('');
        toolboxXmlKey = key;
        return toolboxXml;
    };
    const updateToolbox = (target = vm.editingTarget) => {
        if (!canEmit()) return;
        // The player / fullscreen / embed documents never show a block workspace, so they never
        // need the toolbox XML or the block definitions (a large JSON table the Rust side would
        // otherwise parse and keep). Entering the editor emits the workspace and toolbox again.
        if (!inEditorMode()) return;
        // A load calls emitWorkspaceUpdate() during deserialization and then updateToolbox()
        // again after PROJECT_LOADED; only the post-load call is needed by the editor.
        if (typeof mode?.isLoading === 'function' && mode.isLoading()) return;
        const generation = blocksJsonGeneration;
        const sendBlocksJson = generation !== lastSentBlocksJsonGeneration;
        if (sendBlocksJson) lastSentBlocksJsonGeneration = generation;
        emit('toolboxUpdate', {
            target: target?.id ?? null,
            xml: toolboxXmlFor(target),
            // Unchanged definitions are omitted so the bridge does not re-serialize and
            // re-parse the whole block grammar on every sprite switch. PROJECT_LOADED
            // lowers lastSentBlocksJsonGeneration so the next update sends the full table.
            blocks_json: sendBlocksJson ? getBlocksJson() : '',
        });
    };

    let lastStructure = null;
    let lastDynamic = null;
    let lastTargetsEmitAt = 0;
    let pendingTargetsPayload = null;
    let targetsFlushTimer = null;

    const isOriginalTarget = target =>
        !Object.prototype.hasOwnProperty.call(target, 'isOriginal') || target.isOriginal;
    const targetName = target =>
        typeof target.getName === 'function' ? target.getName() : target.name;
    const targetCostumes = target =>
        typeof target.getCostumes === 'function' ? target.getCostumes() : target.costumes;
    const targetSounds = target =>
        typeof target.getSounds === 'function' ? target.getSounds() : target.sounds;

    // Compare against snapshots of the live targets instead of forcing scratch-vm's lazy
    // `targetList` getter (which calls `toJSON()` for every target) on every targetsUpdate.
    const structureMatches = (snapshot, editingTarget) => {
        if (!snapshot || snapshot.editing !== editingTarget) return false;
        const targets = runtime.targets;
        let index = 0;
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!isOriginalTarget(t)) continue;
            const saved = snapshot.targets[index++];
            if (!saved || saved.id !== t.id || saved.name !== targetName(t)) return false;
            const costumes = targetCostumes(t);
            if (saved.costumes.length !== costumes.length) return false;
            for (let j = 0; j < costumes.length; j++) {
                const c = costumes[j];
                const sc = saved.costumes[j];
                if (sc.assetId !== (c.assetId ?? '') || sc.name !== c.name) return false;
            }
            const sounds = targetSounds(t);
            if (saved.sounds.length !== sounds.length) return false;
            for (let j = 0; j < sounds.length; j++) {
                const s = sounds[j];
                const ss = saved.sounds[j];
                if (ss.soundId !== (s.soundId ?? '') ||
                    ss.assetId !== (s.assetId ?? '') ||
                    ss.name !== s.name) {
                    return false;
                }
            }
            const variables = t.variables;
            if ((saved.variables === null) !== !variables) return false;
            if (variables) {
                let count = 0;
                for (const id in variables) {
                    if (!Object.prototype.hasOwnProperty.call(variables, id)) continue;
                    count++;
                    const v = variables[id];
                    const sv = saved.variables.get(id);
                    if (!sv ||
                        sv.name !== v.name ||
                        sv.type !== (v.type ?? '') ||
                        sv.isCloud !== Boolean(v.isCloud)) {
                        return false;
                    }
                }
                if (count !== saved.variables.size) return false;
            }
        }
        return index === snapshot.targets.length;
    };

    const takeStructureSnapshot = editingTarget => {
        const targets = runtime.targets;
        const saved = [];
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!isOriginalTarget(t)) continue;
            const costumes = targetCostumes(t);
            const savedCostumes = new Array(costumes.length);
            for (let j = 0; j < costumes.length; j++) {
                const c = costumes[j];
                savedCostumes[j] = {assetId: c.assetId ?? '', name: c.name};
            }
            const sounds = targetSounds(t);
            const savedSounds = new Array(sounds.length);
            for (let j = 0; j < sounds.length; j++) {
                const s = sounds[j];
                savedSounds[j] = {
                    soundId: s.soundId ?? '',
                    assetId: s.assetId ?? '',
                    name: s.name,
                };
            }
            let savedVariables = null;
            if (t.variables) {
                savedVariables = new Map();
                for (const id in t.variables) {
                    if (!Object.prototype.hasOwnProperty.call(t.variables, id)) continue;
                    const v = t.variables[id];
                    savedVariables.set(id, {
                        name: v.name,
                        type: v.type ?? '',
                        isCloud: Boolean(v.isCloud),
                    });
                }
            }
            saved.push({
                id: t.id,
                name: targetName(t),
                costumes: savedCostumes,
                sounds: savedSounds,
                variables: savedVariables,
            });
        }
        return {editing: editingTarget, targets: saved};
    };

    const dynamicMatches = (snapshot, editingTarget) => {
        if (!snapshot || snapshot.editing !== editingTarget) return false;
        const targets = runtime.targets;
        let index = 0;
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!isOriginalTarget(t)) continue;
            const saved = snapshot.targets[index++];
            if (!saved || saved.id !== t.id || saved.currentCostume !== t.currentCostume) return false;
            if (t.id === editingTarget &&
                (saved.size !== Math.round(t.size || 100) ||
                    saved.visible !== Boolean(t.visible))) {
                return false;
            }
        }
        return index === snapshot.targets.length;
    };

    const takeDynamicSnapshot = editingTarget => {
        const targets = runtime.targets;
        const saved = [];
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!isOriginalTarget(t)) continue;
            saved.push({
                id: t.id,
                currentCostume: t.currentCostume,
                size: t.id === editingTarget ? Math.round(t.size || 100) : 0,
                visible: t.id === editingTarget ? Boolean(t.visible) : false,
            });
        }
        return {editing: editingTarget, targets: saved};
    };

    // scratch-vm engine/runtime.js:2596-2598 coalesces sprite changes per VM step.
    // Keep the sprite info current without shipping the full target list every step.
    const editingPosition = () => {
        const target = vm.editingTarget;
        return target && !target.isStage ? {
            target: target.id,
            x: finite(target.x, 0),
            y: finite(target.y, 0),
            direction: finite(target.direction, 90),
        } : null;
    };
    let lastPosition = null;
    let lastPositionGeneration;

    const flushPendingTargets = () => {
        if (targetsFlushTimer !== null) {
            clearTimeout(targetsFlushTimer);
            targetsFlushTimer = null;
        }
        if (!pendingTargetsPayload) return;
        const {targetEvent, editingTarget, generation} = pendingTargetsPayload;
        pendingTargetsPayload = null;
        if (!canEmit() || generation !== mode?.vmGeneration?.()) return;
        lastTargetsEmitAt = performance.now();
        // Resolve scratch-vm's lazy targetList getter only now, when the snapshot is sent.
        const targetsStart = perfMark('targets-encode-start');
        const targets = targetEvent.targetList.map(targetInfo);
        perfSpan('targets-encode', targetsStart);
        // A deferred metadata snapshot can predate an already delivered position.
        const position = editingPosition();
        if (position && position.target === editingTarget) {
            const target = targets.find(t => t.id === editingTarget);
            if (target) {
                target.x = position.x;
                target.y = position.y;
                target.direction = position.direction;
            }
        }
        emit('targetsUpdate', {targets, editing_target: editingTarget});
    };

    vm.on('targetsUpdate', targetEvent => {
        if (!canEmit()) return;
        const editingTarget = targetEvent.editingTarget;
        const position = editingPosition();
        const generation = mode?.vmGeneration?.();
        if (position && (generation !== lastPositionGeneration || !lastPosition ||
            position.target !== lastPosition.target || position.x !== lastPosition.x ||
            position.y !== lastPosition.y || position.direction !== lastPosition.direction)) {
            emit('editingTargetPosition', position);
        }
        lastPosition = position;
        lastPositionGeneration = generation;

        const structuralChange = !structureMatches(lastStructure, editingTarget);
        const dynamicChange = !structuralChange && !dynamicMatches(lastDynamic, editingTarget);
        if (!structuralChange && !dynamicChange) {
            return;
        }
        if (structuralChange) lastStructure = takeStructureSnapshot(editingTarget);
        lastDynamic = takeDynamicSnapshot(editingTarget);
        const running = runtime.threads.length > 0 || Boolean(vm.blood?.running);
        const now = performance.now();
        const minInterval = running ? 250 : 0;
        pendingTargetsPayload = {targetEvent, editingTarget, generation};
        if (!running || structuralChange || now - lastTargetsEmitAt >= minInterval) {
            flushPendingTargets();
        } else {
            if (targetsFlushTimer === null) {
                targetsFlushTimer = setTimeout(flushPendingTargets, Math.max(16, minInterval - (now - lastTargetsEmitAt)));
            }
        }
    });

    // Fast binary workspace bridge: bypasses multi-megabyte XML string generation &
    // JSON escaping unless external listeners are explicitly attached to `workspaceUpdate`.
    const origEmitWorkspaceUpdate = vm.emitWorkspaceUpdate.bind(vm);
    // Set once a malicious/invalid graph was reported, so the workspace is not retried on every
    // VM event (the guard would reject it again, and the error dialog must stay a single event).
    // Cleared only when a new project starts loading (`beginProjectLoad`), before scratch-vm's
    // first `emitWorkspaceUpdate` (`installTargets`, virtual-machine.js). `BLOCKS_NEED_UPDATE`
    // also fires for sensing-dropdown edits inside one project (blocks.js `requestBlocksUpdate`),
    // and `PROJECT_LOADED` fires for the load that just installed, so neither may clear a
    // rejection raised during that same load.
    let workspaceRejected = false;
    vm.emitWorkspaceUpdate = function fastEmitWorkspaceUpdate() {
        if (!canEmit()) return;
        const inEditor = inEditorMode();
        const stageTarget = runtime.getTargetForStage();
        if (inEditor && stageTarget?.variables) {
            const unused = new Set();
            for (const varId in stageTarget.variables) {
                if (stageTarget.variables[varId]?.type === 'broadcast_msg') {
                    unused.add(varId);
                }
            }
            if (unused.size > 0) {
                const targets = runtime.targets;
                for (let i = 0; i < targets.length && unused.size > 0; i++) {
                    const blocks = targets[i].blocks._blocks;
                    for (const blockId in blocks) {
                        const field = blocks[blockId].fields?.BROADCAST_OPTION;
                        if (field) {
                            unused.delete(field.id);
                            if (unused.size === 0) break;
                        }
                    }
                }
                if (unused.size > 0) {
                    encodedWorkspaceCache.clear();
                    for (const id of unused) {
                        delete stageTarget.variables[id];
                    }
                }
            }
        }
        if (vm.editingTarget) {
            // Player / fullscreen / embed: no workspace at all, matching TurboWarp's player, which
            // opens #700594743 in seconds precisely because it never builds one.
            if (inEditor && emitBinary && !workspaceRejected) {
                const targetId = vm.editingTarget.id;
                let frame = encodedWorkspaceCache.get(targetId);
                if (!frame) {
                    try {
                        const encodeStart = perfMark('workspace-encode-start');
                        const blob = encodeWorkspaceBinary(vm);
                        perfSpan('workspace-encode', encodeStart);
                        if (blob) {
                            frame = frameWorkspaceBinary(targetId, blob);
                            encodedWorkspaceCache.set(targetId, frame);
                        }
                    } catch (error) {
                        if (!(error instanceof ProjectRejected)) throw error;
                        // Stay latched for later workspace events in this project, including
                        // `BLOCKS_NEED_UPDATE` and `PROJECT_LOADED`. A new load clears it
                        // first (`beginProjectLoad`).
                        workspaceRejected = true;
                        onWorkspaceRejected(error.message);
                    }
                }
                if (frame) {
                    emitBinary(frame);
                }
            }
            updateToolbox();
        }
        // External `workspaceUpdate` listeners get scratch-vm's recursive `toXML`, which is the
        // pathological path this guard exists to avoid: only the editor attaches them, and never
        // once the graph was rejected.
        if (inEditor && !workspaceRejected && vm.listenerCount('workspaceUpdate') > 0) {
            origEmitWorkspaceUpdate();
        }
    };
    const resetWorkspaceRejection = () => {
        workspaceRejected = false;
        encodedWorkspaceCache.clear();
    };
    // `deserializeProject` calls this as its first act, before `clear` / `installTargets`,
    // so the latch is down before scratch-vm emits the new project's first workspace update.
    // A reload of the same project is a new load and clears it too.
    // `PROJECT_CHANGED` is not that signal: edits inside one project emit it too.
    const beginProjectLoad = () => {
        resetWorkspaceRejection();
    };
    // scratch-vm's `sb3.deserialize` awaits `checkPlatformCompatibility` before it parses a
    // single target, and that gate exposes a resolve callback only
    // (reference/scratch-vm src/serialization/sb3.js:1493-1516). `loadProject` waits for the
    // deserialize on the single load queue (web/host.js `enqueue`), so settling the gate for a
    // superseded load keeps a project the next generation already replaced parsing on the
    // shared VM: with a large SB3 that hits the prompt followed by Back, the frame loop stays
    // stopped until the stale parse returns. Ask here instead, before scratch-vm's gate, and
    // answer that same gate synchronously (`approvedPlatform`) once the user agreed. A
    // cancelled ask rejects `loadProject` before any deserialization starts.
    let nextPlatformId = 0;
    // The `meta.platform` object whose gate the user answered for the deserialize in flight.
    let approvedPlatform = null;
    // id -> {resolve, reject} for the ask above, or {callback} for scratch-vm's own gate.
    const platformPrompts = new Map();
    const platformName = platform => typeof platform?.name === 'string' ? platform.name : null;
    class SupersededLoad extends Error {
        constructor() {
            super('Project load superseded');
            this.name = 'SupersededLoad';
        }
    }
    const promptUnknownPlatform = (platform, entry) => {
        const id = ++nextPlatformId;
        platformPrompts.set(id, entry);
        emit('unknownPlatformPrompt', {
            id,
            name: platformName(platform),
            url: typeof platform?.url === 'string' ? platform.url : null,
        });
    };
    const requestPlatformApproval = platform => new Promise((resolve, reject) => {
        if (!canPrompt()) {
            reject(new SupersededLoad());
            return;
        }
        promptUnknownPlatform(platform, {resolve, reject});
    });
    if (typeof vm.deserializeProject === 'function') {
        const origDeserializeProject = vm.deserializeProject.bind(vm);
        vm.deserializeProject = function deserializeProject(projectJSON, zip) {
            beginProjectLoad();
            // Same condition as scratch-vm's `checkPlatformCompatibility`.
            const platform = projectJSON?.meta?.platform;
            if (!platform || platform.name === runtime.platform?.name) {
                return origDeserializeProject(projectJSON, zip);
            }
            return requestPlatformApproval(platform).then(() => {
                approvedPlatform = platform;
                return origDeserializeProject(projectJSON, zip).finally(() => {
                    if (approvedPlatform === platform) approvedPlatform = null;
                });
            });
        };
    }

    vm.on('PROJECT_CHANGED', () => {
        // During a Blockly edit `dispatchBlock` has already invalidated only the target whose
        // workspace can change. Any other source (asset rename touching blocks of several
        // targets, VM internals) drops every cached frame conservatively. Leave the latch so a
        // rejected graph is not re-checked on every change.
        if (!(typeof mode?.isBlockDispatch === 'function' && mode.isBlockDispatch())) {
            encodedWorkspaceCache.clear();
        }
        emit('projectChanged');
    });
    let lastAssetProgressAt = 0;
    runtime.on('ASSET_PROGRESS', (finished, total) => {
        if (!canEmit()) return;
        const now = performance.now();
        if (finished >= total || now - lastAssetProgressAt >= 66) {
            lastAssetProgressAt = now;
            emit('assetProgress', {loaded: Number(finished) || 0, total: Number(total) || 0});
        }
    });

    runtime.on('PLATFORM_MISMATCH', (platform, callback) => {
        // The escalation of the ask above: scratch-vm reruns the same check with the same
        // `meta.platform` object, answered synchronously so its gate never pends.
        if (approvedPlatform !== null && platform === approvedPlatform) {
            approvedPlatform = null;
            if (typeof callback === 'function') callback();
            return;
        }
        if (!canPrompt()) {
            if (typeof callback === 'function') callback();
            return;
        }
        promptUnknownPlatform(platform, typeof callback === 'function' ? {callback} : {});
    });
    const respondUnknownPlatform = id => {
        const entry = platformPrompts.get(id);
        platformPrompts.delete(id);
        if (!entry) return;
        if (typeof entry.resolve === 'function') entry.resolve();
        else if (typeof entry.callback === 'function') entry.callback();
    };
    const closePlatformPrompts = () => {
        for (const [id, entry] of platformPrompts) {
            emit('unknownPlatformClose', {id});
            // A rejected ask makes `deserializeProject` fail before scratch-vm starts, which
            // lets the replacement load run instead of waiting behind the stale parse.
            if (typeof entry.reject === 'function') entry.reject(new SupersededLoad());
            else if (typeof entry.callback === 'function') entry.callback();
        }
        platformPrompts.clear();
    };

    runtime.on('RUNTIME_DISPOSED', () => {
        invalidateBlocksJsonCache();
        lastSentBlocksJsonGeneration = -1;
        workspaceRejected = false;
        encodedWorkspaceCache.clear();
        extensionMenuFns.clear();
        lastStructure = null;
        lastDynamic = null;
        lastMonitorVisibility = null;
        lastVisibleMonitorsKey = null;
        pendingTargetsPayload = null;
        if (targetsFlushTimer !== null) {
            clearTimeout(targetsFlushTimer);
            targetsFlushTimer = null;
        }
        closePlatformPrompts();
        emit('hasCloudVariablesChanged', {has_cloud_variables: false});
    });
    runtime.on('HAS_CLOUD_DATA_UPDATE', has => {
        emit('hasCloudVariablesChanged', {has_cloud_variables: Boolean(has)});
    });
    vm.on('PROJECT_RUN_START', () => emit('runningChanged', {running: true}));
    vm.on('PROJECT_RUN_STOP', () => {
        flushPendingTargets();
        emit('runningChanged', {running: false});
    });
    vm.on('TURBO_MODE_ON', () => emit('turboModeChanged', {enabled: true}));
    vm.on('TURBO_MODE_OFF', () => emit('turboModeChanged', {enabled: false}));
    vm.on('FRAMERATE_CHANGED', fps => emit('framerateChanged', {fps}));
    vm.on('INTERPOLATION_CHANGED', enabled => emit('interpolationChanged', {enabled}));
    vm.on('STAGE_SIZE_CHANGED', (width, height) => {
        if (!canEmit()) return;
        stage.resizeMonitors();
        emit('stageSizeChanged', {width, height});
    });
    vm.on('RUNTIME_OPTIONS_CHANGED', options => emit('runtimeOptionsChanged', {
        fencing: options.fencing,
        misc_limits: options.miscLimits,
        max_clones: Number.isFinite(options.maxClones) ? options.maxClones : null,
    }));
    vm.on('COMPILER_OPTIONS_CHANGED', options => emit('compilerOptionsChanged', {
        enabled: options.enabled,
        warp_timer: options.warpTimer,
    }));
    vm.renderer.on('UseHighQualityRenderChanged', enabled => emit('highQualityPenChanged', {enabled}));

    const updateExtension = type => category => {
        invalidateBlocksJsonCache();
        encodedWorkspaceCache.clear();
        const prepared = prepareCategoryForTransport(category, extensionMenuFns);
        emit(type, {id: category.id, category_json: JSON.stringify(prepared)});
        updateToolbox();
    };
    vm.on('EXTENSION_ADDED', updateExtension('extensionAdded'));
    vm.on('BLOCKSINFO_UPDATE', updateExtension('blocksInfoUpdate'));
    runtime.on('TOOLBOX_EXTENSIONS_NEED_UPDATE', () => {
        invalidateBlocksJsonCache();
        encodedWorkspaceCache.clear();
        updateToolbox();
    });
    let lastVisibleMonitorsKey = null;
    let lastMonitorVisibility = null;
    let monitorStructureVersion = 0;
    let monitorCacheState = null;
    let monitorCacheVersion = -1;
    let monitorCacheSize = -1;
    let monitorVisibleRecords = null;
    const wrappedMonitorStates = new WeakSet();
    const wrapMonitorState = state => {
        if (!state || wrappedMonitorStates.has(state)) return;
        wrappedMonitorStates.add(state);
        const set = state.set.bind(state);
        state.set = (id, delta) => {
            const before = state.map.get(id);
            const beforeVisible = before?.visible;
            const result = set(id, delta);
            const after = state.map.get(id);
            if (!before || !after || beforeVisible !== after.visible) monitorStructureVersion++;
            return result;
        };
        const remove = state.delete.bind(state);
        state.delete = id => {
            const size = state.map.size;
            const result = remove(id);
            if (state.map.size !== size) monitorStructureVersion++;
            return result;
        };
        const filter = state.filter.bind(state);
        state.filter = callback => {
            const size = state.map.size;
            const result = filter(callback);
            if (state.map.size !== size) monitorStructureVersion++;
            return result;
        };
    };
    runtime.on('PROJECT_LOADED', () => {
        invalidateBlocksJsonCache();
        lastSentBlocksJsonGeneration = -1;
        // Same load that `installTargets` may just have rejected. Drop the cached
        // frame only. Clearing the latch here would raise the dialog again.
        encodedWorkspaceCache.clear();
        lastStructure = null;
        lastDynamic = null;
        lastMonitorVisibility = null;
        lastVisibleMonitorsKey = null;
        monitorCacheState = null;
        monitorCacheVersion = -1;
        monitorCacheSize = -1;
        monitorVisibleRecords = null;
        flushPendingTargets();
        emit('hasCloudVariablesChanged', {has_cloud_variables: Boolean(runtime.hasCloudData?.())});
    });
    vm.on('MONITORS_UPDATE', monitorMap => {
        if (!canEmit()) return;
        const state = runtime._monitorState;
        const stateMap = state?.map instanceof Map ? state.map : null;
        let monitors = null;
        if (stateMap) {
            wrapMonitorState(state);
        } else {
            monitors = monitorMap.values();
        }
        const size = stateMap ? stateMap.size : monitors.length;
        const unchangedStructure = stateMap &&
            state === monitorCacheState &&
            monitorCacheVersion === monitorStructureVersion &&
            monitorCacheSize === size &&
            monitorVisibleRecords;
        if (unchangedStructure) {
            stage.updateMonitors(monitorVisibleRecords);
            return;
        }
        if (!monitors) monitors = Array.from(stateMap.values());
        const visible = [];
        for (let i = 0; i < monitors.length; i++) {
            if (monitors[i].visible) visible.push(monitors[i]);
        }
        if (stateMap) {
            monitorCacheState = state;
            monitorCacheVersion = monitorStructureVersion;
            monitorCacheSize = size;
            monitorVisibleRecords = visible;
        }
        stage.updateMonitors(visible);
        // Monitor visibility almost never changes; only sync blocks and emit when it does.
        const previous = lastMonitorVisibility;
        let visibilityChanged = previous === null || previous.size !== monitors.length;
        if (!visibilityChanged) {
            for (let i = 0; i < monitors.length; i++) {
                const monitor = monitors[i];
                const was = previous.get(monitor.id);
                if (was === undefined || was !== Boolean(monitor.visible)) {
                    visibilityChanged = true;
                    break;
                }
            }
        }
        if (!visibilityChanged) return;
        const next = new Map();
        for (let i = 0; i < monitors.length; i++) {
            const monitor = monitors[i];
            const visibleNow = Boolean(monitor.visible);
            next.set(monitor.id, visibleNow);
            // Keep runtime.monitorBlocks in sync when monitors are hidden/shown from the Stage.
            const block = runtime.monitorBlocks?.getBlock?.(monitor.id);
            if (block) {
                block.isMonitored = visibleNow;
            }
        }
        lastMonitorVisibility = next;
        // Rust (rw-blocks) only reads `id` and `visible` for flyout checkboxes; avoid
        // flooding JSON every VM tick when only monitor values change.
        const visibleIds = [];
        for (let i = 0; i < monitors.length; i++) {
            if (monitors[i].visible) visibleIds.push(monitors[i].id);
        }
        visibleIds.sort();
        const visibleKey = visibleIds.join('\0');
        if (visibleKey !== lastVisibleMonitorsKey) {
            lastVisibleMonitorsKey = visibleKey;
            const minimal = monitors.map(m => ({id: m.id, visible: Boolean(m.visible)}));
            emit('monitorsUpdate', {monitors_json: JSON.stringify(minimal)});
        }
    });

    for (const [name, type, active] of [
        ['SCRIPT_GLOW_ON', 'scriptGlow', true],
        ['SCRIPT_GLOW_OFF', 'scriptGlow', false],
        ['BLOCK_GLOW_ON', 'blockGlow', true],
        ['BLOCK_GLOW_OFF', 'blockGlow', false],
    ]) {
        vm.on(name, ({id}) => emit(type, {id, active}));
    }
    vm.on('VISUAL_REPORT', ({id, value}) => emit('visualReport', {id, value: String(value)}));
    vm.on('COMPILE_ERROR', (target, error) => {
        const msg = String(error);
        if (msg.includes('Script explicitly disables compilation')) return;
        emit('compileError', {sprite: target?.getName?.() ?? 'Stage', error: msg});
    });
    runtime.on('RUNTIME_STARTED', () => emit('clearCompileErrors'));
    for (const name of ['error', 'RUNTIME_ERROR']) {
        runtime.on(name, error => reportError(error, name));
    }
    const HARDWARE_EXTENSIONS = ['microbit', 'ev3', 'boost', 'wedo2', 'gdxfor'];
    const getConnectedHardwareExtensions = () =>
        HARDWARE_EXTENSIONS.filter(id => {
            try {
                return Boolean(vm.getPeripheralIsConnected(id));
            } catch {
                return false;
            }
        });
    vm.on('PERIPHERAL_LIST_UPDATE', list => {
        const peripherals = Object.values(list || {}).map(p => ({
            peripheral_id: String(p.peripheralId ?? ''),
            name: String(p.name ?? ''),
            rssi: Number.isFinite(p.rssi) ? Math.round(p.rssi) : -100,
        }));
        emit('peripheralListUpdate', {peripherals});
    });
    vm.on('PERIPHERAL_CONNECTED', () => {
        emit('peripheralConnected', {
            connected_extensions: getConnectedHardwareExtensions(),
        });
    });
    vm.on('PERIPHERAL_DISCONNECTED', () => {
        emit('peripheralDisconnected', {
            connected_extensions: getConnectedHardwareExtensions(),
        });
    });
    vm.on('PERIPHERAL_SCAN_TIMEOUT', () => emit('peripheralScanTimeout'));
    vm.on('PERIPHERAL_REQUEST_ERROR', err => emit('peripheralRequestError', {
        message: String(err?.message ?? err ?? ''),
    }));
    runtime.on('PERIPHERAL_CONNECTION_LOST_ERROR', data => {
        if (!canEmit()) return;
        const extensionId = data?.extensionId ?? '';
        if (extensionId) emit('peripheralConnectionLost', {extension_id: extensionId});
        else reportError(data?.message ?? data, 'PERIPHERAL_CONNECTION_LOST_ERROR');
    });

    return {
        updateToolbox,
        invalidateWorkspaceCache: targetId => {
            if (targetId == null) encodedWorkspaceCache.clear();
            else encodedWorkspaceCache.delete(targetId);
        },
        beginProjectLoad,
        respondUnknownPlatform,
        closePlatformPrompts,
        invalidateBlocksJson: invalidateBlocksJsonCache,
        evaluateExtensionMenu,
    };
}
