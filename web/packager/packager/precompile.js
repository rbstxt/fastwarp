// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Compiles an sb3's project.json while it is being packaged. The exported project then starts
// without embedding or running the 1.4 MB compiler wasm. Projects that cannot be compiled keep
// the ordinary scratch-vm path: compilation would have failed at runtime too.

import pako from 'pako';
import {compileProjectArtifacts} from '../../../engine/web/host/loader.js';

// The same rule as the embedding side: deflate only pays when it stays smaller after the
// 25% base85 expansion of the export's script text.
export const compressEmbeddedBinary = bytes => {
    const compressed = pako.deflate(bytes, {level: 9});
    return compressed.length * 5 + 256 < bytes.length * 4
        ? {data: compressed, inflatedLength: bytes.length}
        : {data: bytes, inflatedLength: 0};
};

// Initial variable and list values are baked into the compiled static image, so a precompiled
// export would otherwise carry them twice. The copy in project.json is the larger one: it is
// stored as JSON inside the archive and the whole archive is embedded again. Blank only the
// entries the image contains, so the scratch-vm fallback can restore every stripped value.
export const stripInitialValues = (projectBytes, infoText) => {
    let project, info;
    try {
        project = JSON.parse(new TextDecoder().decode(projectBytes));
        info = JSON.parse(infoText);
    } catch (_) {
        return null;
    }
    const targets = project && project.targets;
    const infoTargets = info && info.targets;
    if (!Array.isArray(targets) || !Array.isArray(infoTargets) || targets.length !== infoTargets.length) {
        return null;
    }
    let changed = false;
    for (let i = 0; i < targets.length; i++) {
        const target = targets[i], infoTarget = infoTargets[i];
        if (!target || !infoTarget || Boolean(target.isStage) !== Boolean(infoTarget.isStage)) return null;
        const variableIds = new Set((infoTarget.variables || []).map(variable => variable.id));
        const listIds = new Set((infoTarget.lists || []).map(list => list.id));
        for (const [id, variable] of Object.entries(target.variables || {})) {
            if (!variableIds.has(id) || !Array.isArray(variable) || variable.length < 2 || variable[1] === '') continue;
            variable[1] = '';
            changed = true;
        }
        for (const [id, list] of Object.entries(target.lists || {})) {
            if (!listIds.has(id) || !Array.isArray(list) || list.length < 2 || !Array.isArray(list[1]) || !list[1].length) continue;
            list[1] = [];
            changed = true;
        }
    }
    return changed ? JSON.stringify(project) : null;
};

const findProjectFile = zip => zip.file('project.json') || zip.file(/^([^/]*\/)?project\.json$/)[0];

export const precompileProject = async (project, {loadJSZip, fetchBinary}) => {
    if (!project || project.type !== 'sb3') return null;
    try {
        const JSZip = await loadJSZip();
        const zip = await JSZip.loadAsync(project.arrayBuffer);
        const file = findProjectFile(zip);
        if (!file) return null;
        const [projectBytes, rtBuffer, bwcBuffer] = await Promise.all([
            file.async('uint8array'),
            fetchBinary('rt.wasm'),
            fetchBinary('bwc.wasm'),
        ]);
        const compiled = await compileProjectArtifacts({
            projectBytes,
            rtBytes: rtBuffer,
            bwcBytes: bwcBuffer,
            // The machine that opens the export is not the machine that created it. Use only
            // baseline wasm so the artifact cannot depend on this browser's relaxed-SIMD support.
            featureFlags: 0,
        });
        const info = JSON.parse(compiled.output.info);
        if (info.unsupported && info.unsupported.length) return null;
        return {
            wasm: compiled.output.wasm,
            image: compiled.output.image,
            info: compiled.output.info,
            base: compiled.base,
            staticSize: compiled.staticSize,
            projectJson: stripInitialValues(projectBytes, compiled.output.info),
        };
    } catch (error) {
        console.warn('[FastWarp] packaged project precompile failed; scratch-vm will run it', error);
        return null;
    }
};
