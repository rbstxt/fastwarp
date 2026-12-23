// SPDX-License-Identifier: GPL-3.0-only
// Synthetic project generator for tools/perf/project-load.mjs. Everything is built in memory at
// run time: 291 costumes (mostly SVG), 32 WAV sounds and 20,000 block records; nothing is written
// to disk or committed.
import {createHash} from "node:crypto";
import {deflateRawSync} from "node:zlib";
import {crc32} from "../e2e/fixtures.mjs";

const SPRITES = 24;
const COSTUMES_PER_SPRITE = 12;
const BACKDROPS = 3;
const PNGS_PER_EVEN_SPRITE = 4;
const SOUNDS_ON_STAGE = 4;
const HEAVY_STACKS = 100;
const HEAVY_STACK_LENGTH = 200;

function assetName(buffer, format) {
    const assetId = createHash('md5').update(buffer).digest('hex');
    return {assetId, md5ext: `${assetId}.${format}`, format};
}

function svgAsset(index) {
    const width = 48 + (index % 7) * 12;
    const height = 44 + (index % 5) * 10;
    const hue = (index * 37) % 360;
    const shapes = [];
    // Enough shapes that parsing and serializing the drawing is real work, like Scratch art.
    for (let i = 0; i < 24; i++) {
        const x = (index * 13 + i * 17) % Math.max(1, width - 12);
        const y = (index * 7 + i * 11) % Math.max(1, height - 12);
        const w = 4 + ((index + i) % 9);
        const h = 4 + ((index * 3 + i) % 9);
        const fill = `hsl(${(hue + i * 11) % 360},65%,55%)`;
        if (i % 3 === 0) {
            shapes.push(`<circle cx="${x + w / 2}" cy="${y + h / 2}" r="${Math.max(1, w / 2)}" fill="${fill}"/>`);
        } else if (i % 3 === 1) {
            shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5" fill="${fill}"/>`);
        } else {
            shapes.push(`<path d="M${x} ${y} q${w / 2} ${-h} ${w} 0 t${-w} ${h} z" fill="${fill}" stroke="#222" stroke-width="0.5"/>`);
        }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${width}" height="${height}" ` +
        `viewBox="0 0 ${width} ${height}"><g>${shapes.join('')}</g></svg>`;
    return {buffer: Buffer.from(svg, 'utf8'), width, height};
}

function pngAsset(PNGCtor, index) {
    const width = 64 + (index % 3) * 16;
    const height = 64 + (index % 2) * 16;
    const png = new PNGCtor({width, height});
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const at = (y * width + x) * 4;
            const band = ((x + index * 17) % 32) < 8 ? 210 : 70;
            png.data[at] = (index * 53 + x * 3) & 0xff;
            png.data[at + 1] = (index * 29 + y * 3) & 0xff;
            png.data[at + 2] = band;
            png.data[at + 3] = 255;
        }
    }
    return {buffer: PNGCtor.sync.write(png, {colorType: 6}), width, height};
}

function wavAsset(index) {
    const rate = index % 3 === 0 ? 44100 : 22050;
    const duration = 0.25 + (index % 5) * 0.125;
    const sampleCount = Math.round(rate * duration);
    const bytes = Buffer.alloc(44 + sampleCount * 2);
    const freq = 180 + (index * 37) % 620;
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(36 + sampleCount * 2, 4);
    bytes.write('WAVE', 8, 'ascii');
    bytes.write('fmt ', 12, 'ascii');
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20); // PCM
    bytes.writeUInt16LE(1, 22); // mono
    bytes.writeUInt32LE(rate, 24);
    bytes.writeUInt32LE(rate * 2, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36, 'ascii');
    bytes.writeUInt32LE(sampleCount * 2, 40);
    for (let i = 0; i < sampleCount; i++) {
        const envelope = Math.min(1, i / 200) * Math.max(0, 1 - i / sampleCount);
        const value = Math.round(Math.sin((i / rate) * freq * Math.PI * 2) * 12000 * envelope);
        bytes.writeInt16LE(value, 44 + i * 2);
    }
    return {buffer: bytes, rate, sampleCount};
}

/** ZIP archive with deflated entries, like a real .sb3 saved by scratch-vm/JSZip. */
export function makeDeflatedZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const {name, data} of entries) {
        const nameBytes = Buffer.from(name, 'utf8');
        const crc = crc32(data);
        const compressed = deflateRawSync(data, {level: 6});
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(8, 8); // deflate
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        locals.push(local, nameBytes, compressed);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBytes);

        offset += local.length + nameBytes.length + compressed.length;
    }
    const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, ...centrals, end]);
}

export function buildSyntheticProject(PNG) {
    const assets = new Map(); // md5ext -> Buffer
    const addAsset = (buffer, format) => {
        const {assetId, md5ext} = assetName(buffer, format);
        if (!assets.has(md5ext)) assets.set(md5ext, buffer);
        return {assetId, md5ext};
    };

    let svgCount = 0;
    let pngCount = 0;
    const makeCostume = (name, usePng, index) => {
        if (usePng) {
            const {buffer, width, height} = pngAsset(PNG, index);
            pngCount++;
            const {assetId, md5ext} = addAsset(buffer, 'png');
            return {
                assetId, md5ext, name, dataFormat: 'png', format: '',
                bitmapResolution: 2, rotationCenterX: width, rotationCenterY: height,
            };
        }
        const {buffer, width, height} = svgAsset(index);
        svgCount++;
        const {assetId, md5ext} = addAsset(buffer, 'svg');
        return {
            assetId, md5ext, name, dataFormat: 'svg',
            bitmapResolution: 1, rotationCenterX: width / 2, rotationCenterY: height / 2,
        };
    };
    const makeSound = (name, index) => {
        const {buffer, rate, sampleCount} = wavAsset(index);
        const {assetId, md5ext} = addAsset(buffer, 'wav');
        return {assetId, md5ext, name, dataFormat: 'wav', format: '', rate, sampleCount};
    };

    let assetIndex = 0;
    const backdrops = [];
    for (let i = 0; i < BACKDROPS; i++) backdrops.push(makeCostume(`Backdrop ${i + 1}`, false, assetIndex++));
    const stageSounds = [];
    for (let i = 0; i < SOUNDS_ON_STAGE; i++) stageSounds.push(makeSound(`Stage Sound ${i + 1}`, assetIndex++));

    // Stage: one global tick script so the green flag has visible progress to report.
    const stageBlocks = {
        'stage-flag': {
            opcode: 'event_whenflagclicked', next: 'stage-forever', parent: null,
            inputs: {}, fields: {}, shadow: false, topLevel: true, x: 40, y: 40,
        },
        'stage-forever': {
            opcode: 'control_forever', next: null, parent: 'stage-flag',
            inputs: {SUBSTACK: [2, 'stage-tick']}, fields: {}, shadow: false, topLevel: false,
        },
        'stage-tick': {
            opcode: 'data_changevariableby', next: null, parent: 'stage-forever',
            inputs: {VALUE: [1, [4, '1']]}, fields: {VARIABLE: ['ticks', 'ticks']},
            shadow: false, topLevel: false,
        },
    };
    const stage = {
        isStage: true, name: 'Stage',
        variables: {ticks: ['ticks', 0], spin: ['spin', 0]},
        lists: {}, broadcasts: {},
        blocks: stageBlocks, comments: {},
        currentCostume: 1, costumes: backdrops, sounds: stageSounds,
        volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on',
        textToSpeechLanguage: null,
    };

    const targets = [stage];
    const stacksPerSprite = Math.ceil(HEAVY_STACKS / (SPRITES - 1));
    let stackId = 0;
    let jsonBlocks = Object.keys(stageBlocks).length;
    for (let j = 0; j < SPRITES; j++) {
        const costumes = [];
        for (let c = 0; c < COSTUMES_PER_SPRITE; c++) {
            const usePng = j % 2 === 0 && c >= COSTUMES_PER_SPRITE - PNGS_PER_EVEN_SPRITE;
            costumes.push(makeCostume(`Costume ${c + 1}`, usePng, assetIndex++));
        }
        const sounds = [makeSound(`Sound 1`, assetIndex++)];
        if (j < 4) sounds.push(makeSound(`Sound 2`, assetIndex++));
        const blocks = {};
        if (j === 0) {
            // Visible sprite that starts moving on the green flag.
            Object.assign(blocks, {
                'run-flag': {
                    opcode: 'event_whenflagclicked', next: 'run-forever', parent: null,
                    inputs: {}, fields: {}, shadow: false, topLevel: true, x: 40, y: 40,
                },
                'run-forever': {
                    opcode: 'control_forever', next: null, parent: 'run-flag',
                    inputs: {SUBSTACK: [2, 'run-move']}, fields: {}, shadow: false, topLevel: false,
                },
                'run-move': {
                    opcode: 'motion_changexby', next: 'run-bounce', parent: 'run-forever',
                    inputs: {STEPS: [1, [4, '5']]}, fields: {}, shadow: false, topLevel: false,
                },
                'run-bounce': {
                    opcode: 'motion_ifonedgebounce', next: 'run-spin', parent: 'run-move',
                    inputs: {}, fields: {}, shadow: false, topLevel: false,
                },
                'run-spin': {
                    opcode: 'data_changevariableby', next: null, parent: 'run-bounce',
                    inputs: {VALUE: [1, [4, '1']]}, fields: {VARIABLE: ['spin', 'spin']},
                    shadow: false, topLevel: false,
                },
            });
            jsonBlocks += 5;
        } else {
            // Heavy, click-only stacks: present in project.json, the workspace and the compiled
            // program, but never executed by the green flag.
            for (let s = 0; s < stacksPerSprite && stackId < HEAVY_STACKS; s++, stackId++) {
                const prefix = `hv${stackId}`;
                const hatId = `${prefix}_hat`;
                blocks[hatId] = {
                    opcode: 'event_whenthisspriteclicked', next: `${prefix}_0`, parent: null,
                    inputs: {}, fields: {}, shadow: false, topLevel: true,
                    x: 40 + (s % 3) * 220, y: 40 + s * 60,
                };
                for (let k = 0; k < HEAVY_STACK_LENGTH - 1; k++) {
                    const id = `${prefix}_${k}`;
                    const prev = k === 0 ? hatId : `${prefix}_${k - 1}`;
                    const next = k < HEAVY_STACK_LENGTH - 2 ? `${prefix}_${k + 1}` : null;
                    if (k % 10 === 9) {
                        blocks[id] = {
                            opcode: 'data_changevariableby', next, parent: prev,
                            inputs: {VALUE: [1, [4, '1']]}, fields: {VARIABLE: ['spin', 'spin']},
                            shadow: false, topLevel: false,
                        };
                    } else {
                        blocks[id] = {
                            opcode: k % 2 ? 'looks_nextcostume' : 'looks_show', next, parent: prev,
                            inputs: {}, fields: {}, shadow: false, topLevel: false,
                        };
                    }
                }
                jsonBlocks += HEAVY_STACK_LENGTH;
            }
        }
        const visible = [0, 3, 7, 11, 15, 19].includes(j);
        targets.push({
            isStage: false,
            name: j === 0 ? 'Runner' : `Sprite ${String(j + 1).padStart(2, '0')}`,
            variables: {}, lists: {}, broadcasts: {},
            blocks, comments: {},
            currentCostume: (j * 5) % COSTUMES_PER_SPRITE,
            costumes, sounds,
            volume: 100, layerOrder: j + 1,
            visible, x: -120 + (j % 6) * 45, y: -60 + (j % 4) * 40, size: 100, direction: 90,
            draggable: false, rotationStyle: 'all around',
        });
    }

    const project = {
        targets,
        monitors: [],
        extensions: [],
        meta: {semver: '3.0.0', vm: '0.2.0', agent: 'FastWarp project load benchmark'},
    };
    const json = Buffer.from(JSON.stringify(project), 'utf8');
    const entries = [{name: 'project.json', data: json}];
    for (const [name, data] of assets) entries.push({name, data});
    const sb3 = makeDeflatedZip(entries);
    let assetBytes = 0;
    for (const data of assets.values()) assetBytes += data.length;
    return {
        json,
        sb3,
        assets,
        info: {
            targets: targets.length,
            sprites: SPRITES,
            jsonBlocks,
            costumes: svgCount + pngCount,
            svgCostumes: svgCount,
            pngCostumes: pngCount,
            sounds: targets.reduce((sum, target) => sum + target.sounds.length, 0),
            assets: assets.size,
            assetBytes,
            jsonBytes: json.length,
            sb3Bytes: sb3.length,
        },
    };
}
