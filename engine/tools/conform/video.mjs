// Browser check for the video sensing extension (videoSensing_*) using Chromium's
// fake camera. Run after `npm ci` in tools/ref (CI browser job).
import assert from 'node:assert/strict';
import { chromium, chromeExe, software } from './common.mjs';
import { serve } from '../ref/server.mjs';
import { crc32 } from 'node:zlib';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function zip(files) {
    const parts = [], central = []; let at = 0;
    for (const [name, raw] of Object.entries(files)) {
        const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const n = Buffer.from(name), head = Buffer.alloc(30), entry = Buffer.alloc(46);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt32LE(crc32(data), 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(n.length, 26);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt32LE(crc32(data), 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(at, 42);
        parts.push(head, n, data); central.push(entry, n); at += 30 + n.length + data.length;
    }
    const c = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(c.length, 12); end.writeUInt32LE(at, 16);
    return Buffer.concat([...parts, c, end]);
}

// Fixed moving-bar Y4M frames: left half bright, right half dark, and a bright bar moving right.
// The bar never touches x=30 or x=450, so horizontal mirroring has an unambiguous result.
function writeMovie(path) {
    const W = 480, H = 360;
    const chunks = [Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`)];
    for (let frame = 0; frame < 11; frame++) {
        chunks.push(Buffer.from('FRAME\n'));
        const y = Buffer.alloc(W * H);
        const bar = 60 + frame * 30;
        for (let row = 0; row < H; row++) {
            for (let x = 0; x < W; x++) {
                let value = x < W / 2 ? 235 : 16;
                if (x >= bar && x < bar + 45) value = 235;
                y[(row * W) + x] = value;
            }
        }
        const uv = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
        chunks.push(y, uv);
    }
    writeFileSync(path, Buffer.concat(chunks));
}

const BLUE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#0000ff"/></svg>';
const GREEN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#00ff00"/></svg>';
const BLUE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const GREEN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const stageCostume = {name: 'backdrop', assetId: BLUE_ID, md5ext: `${BLUE_ID}.svg`, dataFormat: 'svg', rotationCenterX: 240, rotationCenterY: 180, bitmapResolution: 1};
const spriteCostume = {name: 'square', assetId: GREEN_ID, md5ext: `${GREEN_ID}.svg`, dataFormat: 'svg', rotationCenterX: 40, rotationCenterY: 40, bitmapResolution: 1};

function makeVideoProject({videoState = 'on', videoTransparency = 50} = {}) {
    let serial = 0;
    const blocks = {};
    const add = (opcode, {inputs = {}, fields = {}, shadow = false, topLevel = false, x = 0, y = 0} = {}) => {
        const id = 'b' + (serial++);
        blocks[id] = {opcode, next: null, parent: null, inputs, fields, shadow, topLevel, ...(topLevel ? {x, y} : {})};
        return id;
    };
    const num = value => [1, [4, String(value)]];
    const connect = ids => {
        for (let i = 0; i < ids.length; i++) {
            if (i + 1 < ids.length) blocks[ids[i]].next = ids[i + 1];
            if (i > 0) blocks[ids[i]].parent = ids[i - 1];
        }
        return ids[0];
    };
    const menu = (parent, key, opcode, field, value) => {
        const id = add(opcode, {shadow: true, fields: {[field]: [value, null]}});
        blocks[id].parent = parent;
        blocks[parent].inputs[key] = [1, id];
        return id;
    };
    const setVar = (name, value) => {
        const id = add('data_setvariableto', {fields: {VARIABLE: [name, 'v_' + name]}});
        if (typeof value === 'string' && blocks[value]) {
            blocks[value].parent = id;
            blocks[id].inputs.VALUE = [2, value];
        } else {
            blocks[id].inputs.VALUE = value;
        }
        return id;
    };
    const changeVar = (name, value) => add('data_changevariableby', {inputs: {VALUE: num(value)}, fields: {VARIABLE: [name, 'v_' + name]}});
    const videoOn = (attribute, subject) => {
        const id = add('videoSensing_videoOn');
        menu(id, 'ATTRIBUTE', 'videoSensing_menu_ATTRIBUTE', 'ATTRIBUTE', attribute);
        menu(id, 'SUBJECT', 'videoSensing_menu_SUBJECT', 'SUBJECT', subject);
        return id;
    };
    const toggle = state => {
        const id = add('videoSensing_videoToggle');
        menu(id, 'VIDEO_STATE', 'videoSensing_menu_VIDEO_STATE', 'VIDEO_STATE', state);
        return id;
    };
    const transparency = value => add('videoSensing_setVideoTransparency', {inputs: {TRANSPARENCY: num(value)}});
    const pen = [
        add('pen_clear'),
        add('pen_setPenColorToColor', {inputs: {COLOR: [1, [9, '#ff0000']]}}),
        add('pen_setPenSizeTo', {inputs: {SIZE: num(40)}}),
        add('motion_gotoxy', {inputs: {X: num(-200), Y: num(60)}}),
        add('pen_penDown'),
        add('motion_gotoxy', {inputs: {X: num(200), Y: num(60)}}),
        add('pen_penUp'),
        add('motion_gotoxy', {inputs: {X: num(0), Y: num(0)}})
    ];
    const forever = add('control_forever');
    const loopBody = connect([
        setVar('motion', videoOn('motion', 'Stage')),
        setVar('direction', videoOn('direction', 'Stage')),
        setVar('spriteMotion', videoOn('motion', 'this sprite')),
        setVar('spriteDirection', videoOn('direction', 'this sprite')),
        changeVar('ticks', 1)
    ]);
    blocks[loopBody].parent = forever;
    blocks[forever].inputs.SUBSTACK = [2, loopBody];
    const flag = add('event_whenflagclicked', {topLevel: true, x: 40, y: 40});
    const flagBody = connect([...pen, transparency(0), forever]);
    blocks[flag].next = flagBody;
    blocks[flagBody].parent = flag;

    let keyY = 340;
    for (const [key, block] of [['o', toggle('on')], ['f', toggle('on-flipped')], ['x', toggle('off')], ['t', transparency(50)], ['u', transparency(100)]]) {
        const hat = add('event_whenkeypressed', {topLevel: true, x: 360, y: keyY, fields: {KEY_OPTION: [key, null]}});
        keyY += 80;
        blocks[hat].next = block;
        blocks[block].parent = hat;
    }
    const motionHat = add('videoSensing_whenMotionGreaterThan', {topLevel: true, x: 40, y: 520, inputs: {REFERENCE: num(-2)}});
    const hatBody = changeVar('hats', 1);
    blocks[motionHat].next = hatBody;
    blocks[hatBody].parent = motionHat;

    return {
        targets: [
            {
                isStage: true, name: 'Stage', variables: {
                    v_motion: ['motion', 0], v_direction: ['direction', 0],
                    v_spriteMotion: ['spriteMotion', 0], v_spriteDirection: ['spriteDirection', 0],
                    v_ticks: ['ticks', 0], v_hats: ['hats', 0]
                },
                lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0,
                costumes: [stageCostume], sounds: [], volume: 100, layerOrder: 0, tempo: 60,
                videoTransparency, videoState
            },
            {
                isStage: false, name: 'Sprite', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {},
                currentCostume: 0, costumes: [spriteCostume], sounds: [], volume: 100, layerOrder: 1,
                visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'
            }
        ],
        monitors: [], extensions: ['pen', 'videoSensing'], meta: {semver: '3.0.0', vm: '0.2.0', agent: 'video test'}
    };
}

function makePlainProject() {
    return {
        targets: [
            {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [stageCostume], sounds: [], volume: 100, layerOrder: 0, tempo: 60},
            {isStage: false, name: 'Sprite', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [spriteCostume], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'}
        ],
        monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: 'video test'}
    };
}

const sb3 = project => zip({
    'project.json': Buffer.from(JSON.stringify(project)),
    [`${BLUE_ID}.svg`]: BLUE_SVG,
    [`${GREEN_ID}.svg`]: GREEN_SVG
});

const movieDir = mkdtempSync(join(tmpdir(), 'bw-video-'));
const moviePath = join(movieDir, 'moving.y4m');
writeMovie(moviePath);
const server = await serve();
const browser = await chromium.launch({
    executablePath: chromeExe(),
    args: [
        '--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist',
        ...(!software ? ['--use-angle=metal', '--enable-gpu'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-video-capture=${moviePath}`
    ]
});
const errors = [];
try {
    const page = await browser.newPage({viewport: {width: 700, height: 600}});
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
    await page.addInitScript(() => {
        const state = window.__camera = {calls: 0, active: 0};
        const media = navigator.mediaDevices;
        if (!media || typeof media.getUserMedia !== 'function') return;
        const original = media.getUserMedia.bind(media);
        const wrapped = async constraints => {
            state.calls++;
            const stream = await original(constraints);
            for (const track of stream.getTracks()) {
                state.active++;
                track.__counted = true;
                const stop = track.stop.bind(track);
                track.stop = () => {
                    if (track.__counted) { track.__counted = false; state.active--; }
                    stop();
                };
                track.addEventListener('ended', () => {
                    if (track.__counted) { track.__counted = false; state.active--; }
                });
            }
            return stream;
        };
        Object.defineProperty(media, 'getUserMedia', {value: wrapped, configurable: true, writable: true});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/web/index.html?headless`);
    await page.waitForFunction(() => window.ref && window.ref.player);

    const load = async (project, name) => page.evaluate(async ({base64, name}) => {
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        const file = new File([bytes], name, {type: 'application/zip'});
        const result = await ref.player.loadFile(file);
        return {missing: result.missing.length, unsupported: result.info.unsupported || []};
    }, {base64: sb3(project).toString('base64'), name});
    const step = () => page.evaluate(() => ref.step(1, {gpu: true}));
    const camera = () => page.evaluate(() => ({...window.__camera}));
    const info = () => page.evaluate(() => {
        const rt = ref.player.runtime;
        const stage = rt.targets.find(target => target.isStage);
        const vars = {};
        if (stage) for (const variable of stage.info.variables || []) vars[variable.name] = stage.readVariable(variable);
        const video = rt.videoSensing;
        return {
            vars,
            video: video ? {
                frame: video.detector.frameNumber, amount: video.detector.motionAmount,
                direction: video.detector.motionDirection, transparency: video.transparency,
                state: video.videoState, mirror: video.mirror, enabled: video.enabled
            } : null
        };
    });
    const press = async key => {
        await page.evaluate(k => ref.key(k, true), key);
        await step();
        await page.evaluate(k => ref.key(k, false), key);
        // Let one more camera frame be sampled in the new mirror state.
        await page.waitForTimeout(60);
        await step();
    };
    const waitCamera = async (active, limit = 60) => {
        let value = await camera();
        for (let i = 0; i < limit && value.active !== active; i++) {
            await page.waitForTimeout(25);
            value = await camera();
        }
        return value;
    };
    const sample = async points => page.evaluate(async points => {
        const url = ref.shot();
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        context.drawImage(image, 0, 0);
        return points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
    }, points);
    const waitFrames = async ({amount = 0, active = 1, limit = 60} = {}) => {
        let last;
        for (let i = 0; i < limit; i++) {
            await page.waitForTimeout(50);
            await step();
            last = await info();
            const cam = await camera();
            if (last.video && last.video.frame >= 2 && last.vars.ticks > 0 && last.video.amount >= amount && cam.active === active) return {info: last, camera: cam};
        }
        return {info: last, camera: await camera()};
    };

    // A project without the extension never asks for the camera or loads its code.
    await load(makePlainProject(), 'plain.sb3');
    for (let i = 0; i < 4; i++) { await page.waitForTimeout(40); await step(); }
    assert.equal((await camera()).calls, 0, 'plain project requested the camera');
    assert.equal((await info()).video, null);
    const resources = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name));
    assert.ok(!resources.some(name => /video-(?:sensing|camera|motion)|render\/video/.test(name)), 'video modules were fetched for a plain project');

    // Camera project: compiled videoOn/toggle/transparency and the whenMotionGreaterThan hat.
    await load(makeVideoProject(), 'video.sb3');
    await page.evaluate(() => ref.flag());
    let result = await waitFrames({amount: 1});
    assert.equal(result.camera.calls, 1, 'camera should be requested once');
    assert.equal(result.camera.active, 1, 'camera track should be active');
    assert.ok(result.info.video && result.info.video.frame >= 2, 'two camera frames should be analyzed');
    assert.ok(result.info.video.amount > 0, `motion amount ${result.info.video.amount}`);
    assert.ok(result.info.video.direction !== -1, 'motion direction should be computed');
    assert.equal(result.info.video.state, 'on');
    assert.equal(result.info.video.mirror, true);
    assert.equal(result.info.video.transparency, 0, 'compiled setVideoTransparency ran');
    assert.ok(result.info.vars.motion > 0, `videoOn block set motion to ${result.info.vars.motion}`);
    assert.ok(Number.isFinite(result.info.vars.spriteMotion) && result.info.vars.spriteMotion >= 0, 'videoOn on this sprite');
    assert.ok(result.info.vars.ticks > 0, 'loop ran');
    assert.ok(result.info.vars.hats > 0, 'whenMotionGreaterThan hat fired');

    // Video pixels, mirroring, transparency and layer order: background < video < pen < sprite.
    const points = {left: [30, 180], right: [450, 180], sprite: [240, 180], pen: [390, 120], free: [90, 270]};
    const grab = async () => {
        const values = await sample(Object.values(points));
        return Object.fromEntries(Object.keys(points).map((key, index) => [key, values[index]]));
    };
    let pixels = await grab();
    assert.ok(pixels.sprite[1] > 200 && pixels.sprite[0] < 40 && pixels.sprite[2] < 40, `sprite above video ${pixels.sprite}`);
    assert.ok(pixels.pen[0] > 200 && pixels.pen[1] < 40 && pixels.pen[2] < 40, `pen above video ${pixels.pen}`);
    assert.ok(pixels.left[0] < 80 && pixels.left[1] < 80, `mirrored camera left should be dark ${pixels.left}`);
    assert.ok(pixels.right[0] > 150 && pixels.right[1] > 150, `mirrored camera right should be bright ${pixels.right}`);

    await press('f');
    pixels = await grab();
    assert.equal((await info()).video.mirror, false);
    assert.ok(pixels.left[0] > 150 && pixels.left[1] > 150, `flipped camera left should be bright ${pixels.left}`);
    assert.ok(pixels.right[0] < 80 && pixels.right[1] < 80, `flipped camera right should be dark ${pixels.right}`);

    await press('o');
    await press('t');
    pixels = await grab();
    assert.equal((await info()).video.transparency, 50);
    assert.ok(pixels.right[0] > 50 && pixels.right[0] < 190 && pixels.right[2] > 190, `half-transparent video over blue ${pixels.right}`);

    await press('u');
    pixels = await grab();
    assert.equal((await info()).video.transparency, 100);
    for (const key of ['left', 'right', 'free']) {
        assert.ok(pixels[key][0] < 25 && pixels[key][1] < 25 && pixels[key][2] > 220, `fully transparent video shows backdrop at ${key}: ${pixels[key]}`);
    }
    assert.ok(pixels.sprite[1] > 200 && pixels.pen[0] > 200, 'sprite and pen stay visible');

    await press('o');
    await press('x');
    pixels = await grab();
    assert.ok(pixels.right[0] < 25 && pixels.right[1] < 25 && pixels.right[2] > 220, `turn video off shows backdrop ${pixels.right}`);
    assert.equal((await camera()).active, 0, 'turn video off stops the camera track');

    // Stop stops the camera; green flag resumes it when the video is on.
    await press('o');
    await waitFrames({active: 1});
    await page.evaluate(() => ref.player.runtime.stopAll());
    await page.waitForTimeout(50);
    assert.equal((await camera()).active, 0, 'stop should stop the camera track');
    pixels = await grab();
    assert.ok(pixels.right[0] < 25 && pixels.right[1] < 25 && pixels.right[2] > 220, 'stopped camera returns to backdrop');
    await page.evaluate(() => ref.flag());
    result = await waitFrames({amount: 1});
    assert.equal(result.camera.active, 1, 'green flag resumes the camera');
    assert.ok(result.camera.calls >= 2, 'resume requested the camera again');

    // Turned off before green flag: no camera until a block turns it on.
    await press('x');
    assert.equal((await camera()).active, 0);
    await page.evaluate(() => ref.flag());
    await page.waitForTimeout(120);
    await step();
    assert.equal((await camera()).active, 0, 'green flag keeps video off');
    await press('o');
    await waitFrames({active: 1});
    assert.equal((await camera()).active, 1, 'turn video on starts the camera');

    // Loading another project and closing/disposing stop the camera too.
    const beforePlain = await camera();
    await load(makePlainProject(), 'plain.sb3');
    await page.waitForTimeout(80);
    assert.equal((await camera()).active, 0, 'loading another project stops the camera');
    assert.equal((await camera()).calls, beforePlain.calls, 'plain project must not ask for the camera');
    assert.equal((await info()).video, null);

    await load(makeVideoProject(), 'video.sb3');
    const again = await waitCamera(1);
    assert.equal(again.active, 1, 'loading a video project starts the camera');
    await page.evaluate(() => ref.player.close());
    await page.waitForTimeout(50);
    assert.equal((await camera()).active, 0, 'closing the player stops the camera');

    // Saved with videoState off: loading alone must not request the camera.
    const callsBeforeOff = (await camera()).calls;
    await load(makeVideoProject({videoState: 'off'}), 'video-off.sb3');
    await page.waitForTimeout(180);
    await step();
    assert.equal((await camera()).calls, callsBeforeOff, 'videoState off must not request the camera');
    assert.equal((await camera()).active, 0);
    await press('o');
    const resumed = await waitCamera(1);
    assert.equal(resumed.active, 1, 'turn video on starts the camera from off');
    await page.evaluate(() => ref.player.close());
    await page.waitForTimeout(50);
    assert.equal((await camera()).active, 0);

    assert.deepEqual(errors, []);
    console.log('video sensing browser checks passed');
} finally {
    await browser.close();
    server.close();
    rmSync(movieDir, {recursive: true, force: true});
}
