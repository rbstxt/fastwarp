// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Compiles an sb3's project.json while it is being packaged. The exported project then starts
// without embedding or running the 1.4 MB compiler wasm. Projects that cannot be compiled keep
// the ordinary scratch-vm path: compilation would have failed at runtime too.

import {compileProjectArtifacts} from '../../../engine/web/host/loader.js';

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
        };
    } catch (error) {
        console.warn('[FastWarp] packaged project precompile failed; scratch-vm will run it', error);
        return null;
    }
};
