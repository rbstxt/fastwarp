#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Writes the four self-made packaged-export benchmark projects as .sb3 files.
// usage: node tools/perf/packaged-fixtures.mjs OUTDIR
import {createHash} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';

const require = createRequire(new URL('../../web/package.json', import.meta.url));
const jszipModule = require('@turbowarp/jszip');
const JSZip = jszipModule.default || jszipModule;

const out = resolve(process.argv[2] || 'packaged-fixtures');
mkdirSync(out, {recursive: true});

const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const number = value => [1, [4, String(value)]];
const costume = (asset, name, cx, cy) => ({
    name, bitmapResolution: 1, dataFormat: 'svg', assetId: asset.id, md5ext: asset.name,
    rotationCenterX: cx, rotationCenterY: cy,
});
const sound = (asset, name, rate, samples) => ({
    name, assetId: asset.id, md5ext: asset.name, dataFormat: 'wav', format: '', rate, sampleCount: samples,
});

function svgAsset(name, body) {
    const text = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">${body}</svg>`;
    const bytes = Buffer.from(text);
    const id = md5(bytes);
    return {name: `${id}.svg`, id, bytes};
}

function wavAsset(index, seconds = 0.18) {
    const rate = 22050;
    const count = Math.floor(rate * seconds);
    const data = Buffer.alloc(44 + count * 2);
    data.write('RIFF', 0); data.writeUInt32LE(36 + count * 2, 4); data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
    data.write('data', 36); data.writeUInt32LE(count * 2, 40);
    const frequency = 220 + index * 31;
    for (let i = 0; i < count; i++) {
        const envelope = 1 - i / count;
        data.writeInt16LE(Math.round(Math.sin(i * frequency * Math.PI * 2 / rate) * 12000 * envelope), 44 + i * 2);
    }
    const id = md5(data);
    return {name: `${id}.wav`, id, bytes: data, rate, samples: count};
}

function baseProject({stageCostumes, spriteCostumes, sounds = [], blocks = {}, extensions = []}) {
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: stageCostumes, sounds: [], volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null},
            {isStage: false, name: 'Sprite1', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: spriteCostumes, sounds, volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'},
        ],
        monitors: [], extensions, meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp packaged benchmark'},
    };
}

async function writeProject(filename, project, assets) {
    const zip = new JSZip();
    zip.file('project.json', JSON.stringify(project));
    for (const asset of assets) zip.file(asset.name, asset.bytes);
    writeFileSync(join(out, filename), await zip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'}));
    console.log(filename);
}

const backdrop = svgAsset('backdrop', '<rect width="480" height="360" fill="white"/>');
const red = svgAsset('red', '<rect x="220" y="160" width="40" height="40" fill="#f00"/>');

{
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'move', topLevel: true, x: 20, y: 20}),
        move: block('motion_changexby', {parent: 'flag', inputs: {DX: number(10)}}),
    };
    await writeProject('small.sb3', baseProject({
        stageCostumes: [costume(backdrop, 'backdrop', 240, 180)],
        spriteCostumes: [costume(red, 'red', 20, 20)],
        blocks,
    }), [backdrop, red]);
}

{
    // A long pen drawing script: many real blocks and a project large enough that parsing and
    // compiling are visible, without needing any large asset.
    const blocks = {flag: block('event_whenflagclicked', {next: 'down', topLevel: true, x: 20, y: 20})};
    blocks.down = block('pen_penDown', {parent: 'flag', next: 'b0'});
    let previous = 'down';
    for (let i = 0; i < 180; i++) {
        const id = `b${i}`;
        const next = i === 179 ? null : `b${i + 1}`;
        blocks[id] = block(i % 2 ? 'motion_turnright' : 'motion_movesteps', {
            parent: previous, next,
            inputs: i % 2 ? {DEGREES: number(3)} : {STEPS: number(2)},
        });
        previous = id;
    }
    blocks[previous].next = 'up';
    blocks.up = block('pen_penUp', {parent: previous});
    await writeProject('pen-heavy.sb3', baseProject({
        stageCostumes: [costume(backdrop, 'backdrop', 240, 180)],
        spriteCostumes: [costume(red, 'red', 20, 20)],
        blocks,
    }), [backdrop, red]);
}

{
    // Many distinct vector costumes. The archive is picture-heavy both compressed and after
    // scratch-vm has decoded the asset list.
    const assets = [backdrop];
    const costumes = [];
    for (let i = 0; i < 56; i++) {
        let body = `<rect width="480" height="360" fill="hsl(${i * 6},70%,92%)"/>`;
        for (let j = 0; j < 140; j++) {
            body += `<circle cx="${(j * 37 + i * 11) % 480}" cy="${(j * 23 + i * 7) % 360}" r="${3 + (j % 9)}" fill="hsl(${(i * 31 + j * 17) % 360},75%,45%)" fill-opacity="0.72"/>`;
        }
        const asset = svgAsset(`picture${i}`, body);
        assets.push(asset);
        costumes.push(costume(asset, `picture${i}`, 240, 180));
    }
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'next', topLevel: true, x: 20, y: 20}),
        next: block('looks_nextcostume', {parent: 'flag'}),
    };
    await writeProject('picture-heavy.sb3', baseProject({
        stageCostumes: [costume(backdrop, 'backdrop', 240, 180)],
        spriteCostumes: costumes,
        blocks,
    }), assets);
}

{
    // Many small PCM sounds and a script that starts one. The bytes dominate the archive while
    // decode work remains representative of sound-heavy projects.
    const assets = [backdrop, red];
    const sounds = [];
    for (let i = 0; i < 30; i++) {
        const asset = wavAsset(i);
        assets.push(asset);
        sounds.push(sound(asset, `sound${i}`, asset.rate, asset.samples));
    }
    const soundName = sounds[0].name;
    const blocks = {
        flag: block('event_whenflagclicked', {next: 'play', topLevel: true, x: 20, y: 20}),
        play: block('sound_play', {parent: 'flag', inputs: {SOUND_MENU: [1, [10, soundName]]}}),
    };
    await writeProject('sound-heavy.sb3', baseProject({
        stageCostumes: [costume(backdrop, 'backdrop', 240, 180)],
        spriteCostumes: [costume(red, 'red', 20, 20)],
        sounds,
        blocks,
    }), assets);
}
