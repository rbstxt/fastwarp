#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Re-zips projects unpacked by engine/tools/conform/fetch-replay.mjs for packager input.
// The bytes stay in the job's temporary directory; only measurements are ever written out.
// usage: node tools/perf/packaged-repack.mjs CORPUS_ROOT OUTDIR id...
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';

const require = createRequire(new URL('../../web/package.json', import.meta.url));
const jszipModule = require('@turbowarp/jszip');
const JSZip = jszipModule.default || jszipModule;

const [corpusRoot, outDirectory, ...ids] = process.argv.slice(2);
if (!corpusRoot || !outDirectory || !ids.length) throw new Error('usage: packaged-repack.mjs CORPUS_ROOT OUTDIR id...');
mkdirSync(resolve(outDirectory), {recursive: true});

for (const id of ids) {
    const directory = join(corpusRoot, id);
    const projectPath = join(directory, 'project.json');
    const assetsPath = join(directory, 'assets');
    if (!existsSync(projectPath)) throw new Error(`${id}: missing project.json`);
    const zip = new JSZip();
    zip.file('project.json', readFileSync(projectPath));
    if (existsSync(assetsPath)) {
        for (const name of readdirSync(assetsPath)) zip.file(name, readFileSync(join(assetsPath, name)));
    }
    const output = join(outDirectory, `${id}.sb3`);
    writeFileSync(output, await zip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'}));
    console.log(output);
}
