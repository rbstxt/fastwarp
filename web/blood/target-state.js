// SPDX-License-Identifier: GPL-3.0-only
//
// Copies the state of scratch-vm's original targets into a freshly compiled engine runtime.
// A precompiled artifact carries the initial state frozen at packaging time; anything that
// happened to the project since loading (cloud values, custom scripts, a detach and restart,
// or edits) must be written over it before the green flag runs.

export const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
export const ROTATION_STYLES = ['all around', 'left-right', "don't rotate"];

// scratch-vm replaces XML-unsafe characters in variable ids while loading a project.
export const safeId = id => id.replace(/[<>&'"]/g, c => ({'<': 'lt', '>': 'gt', '&': 'amp', "'": 'apos', '"': 'quot'}[c]));

export const findScratchVariable = (target, id) => target?.variables?.[id] || target?.variables?.[safeId(id)];

export function copyTargetState (target, twin) {
    const rt = twin.runtime.rt;
    const {values} = twin;
    const seen = new Set();
    for (const variable of twin.info.variables ?? []) {
        const mine = findScratchVariable(target, variable.id);
        if (!mine) throw new Error(`variable "${variable.name}" is missing from the project`);
        seen.add(mine);
        twin.writeVariable(variable, mine.value);
    }
    for (const list of twin.info.lists ?? []) {
        const mine = findScratchVariable(target, list.id);
        if (!mine) throw new Error(`list "${list.name}" is missing from the project`);
        if (!Array.isArray(mine.value)) throw new Error(`list "${list.name}" is not an array`);
        seen.add(mine);
        rt.rt_list_clear(list.addr >>> 0);
        for (const item of mine.value) rt.rt_list_push(list.addr >>> 0, values.jsToBits(item));
    }
    values.refresh();
    for (const variable of Object.values(target.variables || {})) {
        if (!variable || variable.type === 'broadcast_msg') continue;
        if (!seen.has(variable)) throw new Error(`variable "${variable.name}" is not part of the compiled project`);
    }
    twin.setLookState({
        x: target.x,
        y: target.y,
        direction: target.direction,
        size: target.size,
        volume: target.volume,
        costumeIndex: target.currentCostume,
        visible: target.visible,
        draggable: target.draggable,
        rotationStyle: Math.max(0, ROTATION_STYLES.indexOf(target.rotationStyle)),
        effects: EFFECTS.map(name => target.effects?.[name] ?? 0),
    });
}

export function copyRuntimeState (runtime, twin, pairs) {
    const byTarget = new Map();
    for (const pair of pairs) byTarget.set(pair.target, pair.twin);
    // Layer order is the execution/draw order of the originals.
    const desired = [];
    for (const target of runtime.executableTargets) {
        const twinTarget = byTarget.get(target);
        if (twinTarget) desired.push(twinTarget);
    }
    if (desired.length !== twin.executableTargets.length) {
        throw new Error('the project targets changed');
    }
    for (let i = 0; i < desired.length; i++) {
        if (twin.executableTargets[i] !== desired[i]) twin.setExecutablePosition(desired[i], i);
    }
    const stage = runtime.getTargetForStage();
    if (stage && byTarget.has(stage)) {
        const infoStage = (twin.info.targets || []).find(target => target.isStage) || (twin.info.targets || [])[0];
        const tempo = +stage.tempo;
        if (Number.isFinite(tempo)) {
            if (twin.extensions) twin.extensions.tempo = tempo;
            if (infoStage && Object.prototype.hasOwnProperty.call(infoStage, 'tempo')) infoStage.tempo = stage.tempo;
        }
        const has = key => infoStage && Object.prototype.hasOwnProperty.call(infoStage, key);
        if (has('videoTransparency')) infoStage.videoTransparency = stage.videoTransparency;
        if (has('videoState')) infoStage.videoState = stage.videoState;
        const video = twin.videoSensing;
        if (video) {
            const transparency = twin.values.scratchNumber(stage.videoTransparency);
            if (video.transparency !== transparency) {
                video.setVideoTransparency(twin.values.jsToBits(stage.videoTransparency));
            }
            if (typeof stage.videoState === 'string' && video.videoState !== stage.videoState) {
                video.videoState = stage.videoState;
            }
        }
    }
    twin.pictureChanged = true;
}

// A fingerprint of everything in scratch-vm that the precompiled artifact was built from.
// Values and look state are deliberately left out: those are copied in by copyTargetState.
export function projectSignature (runtime) {
    const parts = [];
    for (const target of runtime.targets) {
        if (!target.isOriginal) continue;
        const costumes = target.getCostumes ? target.getCostumes() : target.costumes;
        const sounds = target.getSounds ? target.getSounds() : target.sounds;
        parts.push({
            stage: target.isStage,
            name: target.getName ? target.getName() : target.sprite?.name,
            blocks: target.blocks?._blocks ?? null,
            costumes: (costumes || []).map(costume => [
                costume.name, costume.assetId, costume.dataFormat, costume.md5,
                costume.bitmapResolution, costume.rotationCenterX, costume.rotationCenterY,
            ]),
            sounds: (sounds || []).map(sound => [
                sound.name, sound.assetId, sound.dataFormat, sound.md5, sound.rate, sound.sampleCount,
            ]),
            variables: Object.values(target.variables || {}).map(variable => [
                variable.id, variable.name, variable.type, Boolean(variable.isCloud),
            ]),
        });
    }
    const text = JSON.stringify(parts);
    let forward = 2166136261 >>> 0;
    for (let i = 0; i < text.length; i++) forward = Math.imul(forward ^ text.charCodeAt(i), 16777619) >>> 0;
    let backward = 5381 >>> 0;
    for (let i = text.length - 1; i >= 0; i--) backward = (Math.imul(backward, 33) ^ text.charCodeAt(i)) >>> 0;
    return `${text.length}:${forward}:${backward}`;
}
