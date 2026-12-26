// SPDX-License-Identifier: GPL-3.0-only
// Used for the no-music scaffolding build: audio sample modules become empty URLs.
module.exports = function noopLoader() {
    this.cacheable();
    return 'module.exports = "";';
};
