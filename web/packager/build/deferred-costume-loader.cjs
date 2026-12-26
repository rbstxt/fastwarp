// SPDX-License-Identifier: GPL-3.0-only
// Lets packaged scaffolding defer scratch-vm costume loading while the compiled engine prepares.
// The original loader is kept for the fallback and for anything that asks for skins later.
const DECLARATION = 'const loadCostume = function (md5ext, costume, runtime, optVersion) {';
const EXPORTS = 'module.exports = {\n    loadCostume,\n    loadCostumeFromAsset\n};';

module.exports = function deferredCostumeLoader(source) {
    source = String(source);
    if (!source.includes(DECLARATION) || !source.includes(EXPORTS)) {
        throw new Error('scratch-vm load-costume.js changed: cannot install the deferred costume loader');
    }
    const direct = source.replace(DECLARATION, 'const loadCostumeDirect = function (md5ext, costume, runtime, optVersion) {');
    return direct.replace(EXPORTS, `const loadCostume = function (md5ext, costume, runtime, optVersion) {
    if (runtime && runtime.deferCostumeLoading) {
        return runtime.deferCostumeLoading(md5ext, costume, runtime, optVersion, () => loadCostumeDirect(md5ext, costume, runtime, optVersion));
    }
    return loadCostumeDirect(md5ext, costume, runtime, optVersion);
};

${EXPORTS}`);
};
