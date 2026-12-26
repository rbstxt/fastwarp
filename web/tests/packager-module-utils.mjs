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
    // Keep the repository's relative layout: packager/packager/precompile.js reaches
    // ..../engine in the real tree, and the same path must work in the copy.
    for (const entry of ['packager', 'common']) {
        fs.cpSync(path.join(webRoot, 'packager', entry), path.join(copyRoot, 'web', 'packager', entry), {recursive: true});
    }
    for (const entry of ['escape-inline.js', 'options-codec.js']) {
        fs.copyFileSync(path.join(webRoot, 'packager', entry), path.join(copyRoot, 'web', 'packager', entry));
    }
    fs.mkdirSync(path.join(copyRoot, 'web', 'packager', 'scaffolding'), {recursive: true});
    for (const file of ['packaged-values.js', 'deferred-costumes.js']) {
        fs.copyFileSync(path.join(webRoot, 'packager', 'scaffolding', file),
            path.join(copyRoot, 'web', 'packager', 'scaffolding', file));
    }
    fs.mkdirSync(path.join(copyRoot, 'web', 'blood'), {recursive: true});
    fs.copyFileSync(path.join(webRoot, 'blood', 'target-state.js'), path.join(copyRoot, 'web', 'blood', 'target-state.js'));
    fs.cpSync(path.join(webRoot, '..', 'engine', 'web'), path.join(copyRoot, 'engine', 'web'), {
        recursive: true,
        filter: source => !source.endsWith('music.pack'),
    });
    fs.writeFileSync(path.join(copyRoot, 'package.json'), '{"type":"module"}\n');
    return {
        root: copyRoot,
        import: specifier => {
            // Historical test specifiers treat web/packager/packager as the packager root.
            const mapped = specifier.startsWith('packager/')
                ? `packager/packager/${specifier.slice('packager/'.length)}`
                : `packager/${specifier}`;
            return import(pathToFileURL(path.join(copyRoot, 'web', mapped)).href);
        },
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

export const makeAdapter = scaffolding => {
    const adapter = {
        scaffoldingFetches: [],
        getCachedAsset: async () => null,
        cacheAsset: async () => {},
        fetchLocalScaffolding: async asset => {
            adapter.scaffoldingFetches.push(asset.localScaffolding);
            return scaffolding;
        },
        fetchPackagerBinary: async name => {
            if (name === 'rt.wasm' || name === 'bwc.wasm') {
                const bytes = fs.readFileSync(path.join(webRoot, '..', 'engine', 'dist', name));
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            }
            return new Uint8Array([1, 2, 3, 4]).buffer;
        },
        getAppIcon: async () => new ArrayBuffer(0),
        readAsURL: async value => String(value),
        fetchExtensionScript: async () => {
            throw new Error('not used in tests');
        },
    };
    return adapter;
};
