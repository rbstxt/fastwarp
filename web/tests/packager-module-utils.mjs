// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The source files are written as ES modules for webpack, while web/package.json deliberately
// stays CommonJS for its config files. Copy the small dependency-free part of the packager into
// a temporary directory whose package.json marks it as ESM. Keeping the copy below web/ lets the
// optional jszip integration test resolve web/node_modules in CI without needing npm locally.
export const makePackagerModuleCopy = async testContext => {
    const outRoot = path.join(webRoot, 'tests', 'out');
    fs.mkdirSync(outRoot, {recursive: true});
    const copyRoot = fs.mkdtempSync(path.join(outRoot, 'packager-modules-'));
    testContext.after(() => fs.rmSync(copyRoot, {recursive: true, force: true}));
    for (const entry of ['packager', 'common']) {
        fs.cpSync(path.join(webRoot, 'packager', entry), path.join(copyRoot, entry), {recursive: true});
    }
    for (const entry of ['escape-inline.js', 'options-codec.js']) {
        fs.copyFileSync(path.join(webRoot, 'packager', entry), path.join(copyRoot, entry));
    }
    fs.writeFileSync(path.join(copyRoot, 'package.json'), '{"type":"module"}\n');
    return {
        root: copyRoot,
        import: specifier => import(pathToFileURL(path.join(copyRoot, specifier)).href),
    };
};

export const hasJszip = () => {
    try {
        return fs.existsSync(path.join(webRoot, 'node_modules', '@turbowarp', 'jszip', 'package.json'));
    } catch (_) {
        return false;
    }
};

export const makeProject = () => ({
    arrayBuffer: new Uint8Array([1, 2, 3, 4, 5]).buffer,
    type: 'blob',
    analysis: {
        stageVariables: [],
        stageComments: [],
        usesMusic: true,
        usesSteamworks: false,
        extensions: [],
    },
});

export const makeAdapter = scaffolding => ({
    getCachedAsset: async () => null,
    cacheAsset: async () => {},
    fetchLocalScaffolding: async () => scaffolding,
    getAppIcon: async () => new ArrayBuffer(0),
    readAsURL: async value => String(value),
    fetchExtensionScript: async () => {
        throw new Error('not used in tests');
    },
});
