// Writes the tiny projects of the packager tests into web/dist, where the test server serves them.
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const jszipModule = createRequire(import.meta.url)('@turbowarp/jszip');
export const JSZip = jszipModule.default || jszipModule;

const RED = '22222222222222222222222222222222';
const WHITE = '11111111111111111111111111111111';
const GREEN = '33333333333333333333333333333333';
const BLUE = '44444444444444444444444444444444';
const square = colour => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${colour}"/></svg>`;
const redSvg = square('#f00');
const greenSvg = square('#0f0');
const blueSvg = square('#00f');
const whiteSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="white"/></svg>';
const block = (opcode, more = {}) => ({opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more});
const costume = (id, name, cx, cy) => ({name, bitmapResolution: 1, dataFormat: 'svg', assetId: id, md5ext: `${id}.svg`, rotationCenterX: cx, rotationCenterY: cy});

export const fixtureProject = {
    targets: [
        {
            isStage: true, name: 'Stage',
            variables: {score: ['score', 7], label: ['label', 'hello'], flag: ['flag', false], blank: ['blank', '']},
            lists: {items: ['items', ['alpha', 'beta']], empty: ['empty', []]},
            broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0,
            costumes: [costume(WHITE, 'white', 240, 180)], sounds: [],
            volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on',
        },
        {
            isStage: false, name: 'Red', variables: {hp: ['hp', 3]}, lists: {path: ['path', ['up']]},
            broadcasts: {}, blocks: {
                flag: block('event_whenflagclicked', {next: 'go', topLevel: true, x: 0, y: 0}),
                go: block('motion_gotoxy', {parent: 'flag', next: 'move', inputs: {X: [1, [4, '0']], Y: [1, [4, '0']]}, fields: {}}),
                move: block('motion_changexby', {parent: 'go', inputs: {DX: [1, [4, '20']]}, fields: {}}),
            }, comments: {}, currentCostume: 0,
            costumes: [costume(RED, 'red', 20, 20), costume(GREEN, 'green', 20, 20)], sounds: [],
            volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around',
        },
        {
            isStage: false, name: 'Blue', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
            currentCostume: 0, costumes: [costume(BLUE, 'blue', 20, 20)], sounds: [],
            volume: 80, layerOrder: 2, visible: false, x: 50, y: -50, size: 100, direction: 90, draggable: false, rotationStyle: 'all around',
        },
    ],
    monitors: [],
    extensions: [],
    meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
};

const write = async (name, project, assets) => {
    const zip = new JSZip();
    zip.file('project.json', JSON.stringify(project));
    for (const [file, bytes] of Object.entries(assets)) zip.file(file, bytes);
    fs.writeFileSync(path.resolve(`web/dist/${name}.sb3`), await zip.generateAsync({type: 'uint8array', compression: 'DEFLATE'}));
};

export const projectName = 'packager-test-project';
export const cloudProjectName = 'packager-cloud-project';
await write(projectName, fixtureProject, {
    [`${RED}.svg`]: redSvg,
    [`${GREEN}.svg`]: greenSvg,
    [`${BLUE}.svg`]: blueSvg,
    [`${WHITE}.svg`]: whiteSvg,
});
const cloudProject = {
    targets: [
        {
            isStage: true, name: 'Stage', variables: {cloud: ['cloud', 5, true]}, lists: {}, broadcasts: {},
            blocks: {}, comments: {}, currentCostume: 0, costumes: [costume(WHITE, 'white', 240, 180)], sounds: [],
            volume: 100, layerOrder: 0, tempo: 60,
        },
        {
            isStage: false, name: 'Red', variables: {}, lists: {}, broadcasts: {}, blocks: {
                flag: block('event_whenflagclicked', {next: 'move', topLevel: true, x: 0, y: 0}),
                move: block('motion_changexby', {parent: 'flag', inputs: {DX: [1, [4, '20']]}, fields: {}}),
            }, comments: {}, currentCostume: 0, costumes: [costume(RED, 'red', 20, 20)], sounds: [],
            volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around',
        },
    ],
    monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''},
};
await write(cloudProjectName, cloudProject, {
    [`${RED}.svg`]: redSvg,
    [`${WHITE}.svg`]: whiteSvg,
});
