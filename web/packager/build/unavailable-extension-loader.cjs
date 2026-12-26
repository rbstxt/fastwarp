// SPDX-License-Identifier: GPL-3.0-only
// Used for extensions that project analysis proves absent from the project that will use the
// min scaffolding. Keeping a throwing constructor preserves a clear failure if the analysis is
// ever bypassed, while the unreachable module body stays out of the export.
module.exports = function unavailableExtensionLoader() {
    this.cacheable();
    return `module.exports = function UnavailableExtension() {
        throw new Error('this extension is not used by the packaged project');
    };`;
};
