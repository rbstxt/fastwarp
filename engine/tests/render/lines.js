import {createRenderer as createAfter} from '/web/render/index.js';
import {createRenderer as createBefore} from '/web/render/index-before.js';

const WIDTH = 480;
const HEIGHT = 360;
const CMD = 1024;
const RUNS = 2048;
const LINES = 8192;
const FLOATS_PER_LINE = 10;

const glNames = Object.getOwnPropertyNames(WebGL2RenderingContext.prototype).filter(name => {
    const d = Object.getOwnPropertyDescriptor(WebGL2RenderingContext.prototype, name);
    return name !== 'constructor' && typeof d?.value === 'function';
});
const uploadCalls = new Set(['bufferData', 'bufferSubData']);

const instrumentGL = (renderer, record) => {
    const gl = renderer.gl;
    for (const name of glNames) {
        const original = gl[name].bind(gl);
        Object.defineProperty(gl, name, {
            configurable: true,
            writable: true,
            value: function (...args) {
                const start = performance.now();
                try {
                    return original(...args);
                } finally {
                    const took = performance.now() - start;
                    record.glMs += took;
                    record.glCalls++;
                    if (uploadCalls.has(name)) record.uploadGlMs += took;
                    if (name === 'bufferData') record.bufferData++;
                    else if (name === 'bufferSubData') record.bufferSubData++;
                    else if (name === 'vertexAttribPointer') record.attribPointers++;
                }
            }
        });
    }
};

const instrument = renderer => {
    const record = {glMs: 0, uploadMs: 0, uploadGlMs: 0, glCalls: 0, bufferData: 0, bufferSubData: 0, attribPointers: 0};
    instrumentGL(renderer, record);
    const upload = renderer._uploadLines;
    renderer._uploadLines = function (...args) {
        const start = performance.now();
        try {
            return upload.apply(this, args);
        } finally {
            record.uploadMs += performance.now() - start;
        }
    };
    return {renderer, record};
};

const reset = record => {
    record.glMs = 0;
    record.uploadMs = 0;
    record.uploadGlMs = 0;
    record.glCalls = 0;
    record.bufferData = 0;
    record.bufferSubData = 0;
    record.attribPointers = 0;
};

const makeMemory = count => {
    const bytes = LINES + count * FLOATS_PER_LINE * 4 + 4096;
    return new WebAssembly.Memory({initial: Math.ceil(bytes / 65536)});
};

const color = (i, many) => {
    if (!many) return [[1, 0.1, 0.1, 1], [0.1, 0.8, 0.2, 1], [0.1, 0.25, 1, 1], [1, 0.75, 0.05, 1]][i % 4];
    const r = ((i * 37) % 251) / 250;
    const g = ((i * 91 + 43) % 241) / 240;
    const b = ((i * 53 + 97) % 239) / 238;
    const a = 0.72 + (i % 7) * 0.04;
    return [r, g, b, a];
};

const fillLines = (memory, count, manyColours, onscreen) => {
    const u32 = new Uint32Array(memory.buffer);
    const i32 = new Int32Array(memory.buffer);
    const f32 = new Float32Array(memory.buffer);
    for (let i = 0; i < count; i++) {
        let x0 = -230 + ((i * 47) % 460);
        let y0 = -170 + ((i * 83) % 340);
        const angle = (i * 2.399963229728653 + 0.17) % (Math.PI * 2);
        const length = 12 + (i % 29) * 3.7;
        const diameter = [1, 2, 3, 4.5, 7, 12][i % 6];
        if (!onscreen) {
            x0 = 1000 + (i % 100) * 0.01;
            y0 = 1000 + (i % 80) * 0.01;
        }
        const x1 = x0 + Math.abs(Math.cos(angle)) * length;
        const y1 = y0 + Math.sin(angle) * length;
        const dx = x1 - x0;
        const dy = y1 - y0;
        const fi = (LINES >> 2) + i * FLOATS_PER_LINE;
        const [r, g, b, a] = color(i, manyColours);
        f32[fi] = r * a;
        f32[fi + 1] = g * a;
        f32[fi + 2] = b * a;
        f32[fi + 3] = a;
        f32[fi + 4] = diameter;
        f32[fi + 5] = Math.hypot(dx, dy);
        f32[fi + 6] = x0;
        f32[fi + 7] = -y0;
        f32[fi + 8] = dx;
        f32[fi + 9] = -dy;
    }
    const ri = RUNS >> 2;
    u32[ri] = 0;
    u32[ri + 1] = 0;
    u32[ri + 2] = count;
    const ci = CMD >> 2;
    u32[ci] = LINES;
    u32[ci + 1] = count;
    u32[ci + 2] = Math.max(count, 1);
    u32[ci + 3] = LINES + count * FLOATS_PER_LINE * 4;
    u32[ci + 4] = 0;
    u32[ci + 5] = 1;
    u32[ci + 6] = RUNS;
    u32[ci + 7] = 1;
    u32[ci + 8] = 1;
    i32[ci + 9] = 1;
    i32[ci + 10] = -1;
};

const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const sum = values => values.reduce((a, b) => a + b, 0);
const round = x => +x.toFixed(4);

const summarize = rows => {
    const pick = key => rows.map(row => row[key]);
    return {
        frames: rows.length,
        totalMedian: round(median(pick('totalMs'))),
        ownMedian: round(median(pick('ownMs'))),
        glMedian: round(median(pick('glMs'))),
        uploadMedian: round(median(pick('uploadMs'))),
        uploadOwnMedian: round(median(pick('uploadOwnMs'))),
        uploadGlMedian: round(median(pick('uploadGlMs'))),
        syncMedian: round(median(pick('syncMs'))),
        lines: rows[0]?.lines ?? 0,
        drawCalls: round(sum(rows.map(row => row.drawCalls)) / rows.length),
        glCalls: round(sum(rows.map(row => row.glCalls)) / rows.length),
        bufferData: round(sum(rows.map(row => row.bufferData)) / rows.length),
        bufferSubData: round(sum(rows.map(row => row.bufferSubData)) / rows.length),
        attribPointers: round(sum(rows.map(row => row.attribPointers)) / rows.length)
    };
};

const measureOne = ({renderer, record}, memory) => {
    reset(record);
    const start = performance.now();
    renderer.drawFrame(memory, CMD, []);
    const totalMs = performance.now() - start;
    const glMs = record.glMs;
    const uploadMs = record.uploadMs;
    const uploadGlMs = record.uploadGlMs;
    const syncStart = performance.now();
    renderer.finish();
    const syncMs = performance.now() - syncStart;
    return {
        totalMs,
        glMs,
        ownMs: totalMs - glMs,
        uploadMs,
        uploadGlMs,
        uploadOwnMs: uploadMs - uploadGlMs,
        syncMs,
        lines: renderer.drawStats.lines,
        drawCalls: renderer.drawStats.drawCalls,
        glCalls: record.glCalls,
        bufferData: record.bufferData,
        bufferSubData: record.bufferSubData,
        attribPointers: record.attribPointers
    };
};

const readPixels = renderer => {
    const gl = renderer.gl;
    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
    gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels;
};

const comparePixels = (a, b) => {
    let different = 0;
    let max = 0;
    for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (d) different++;
        if (d > max) max = d;
    }
    return {different, max};
};

window.lineBench = {
    async run ({frames = {1000: 200, 10000: 100, 100000: 40}} = {}) {
        const before = instrument(createBefore(document.createElement('canvas'), {width: WIDTH, height: HEIGHT}));
        const after = instrument(createAfter(document.createElement('canvas'), {width: WIDTH, height: HEIGHT}));
        const results = [];
        for (const count of [1000, 10000, 100000]) {
            const reps = frames[count] ?? 20;
            for (const manyColours of [false, true]) {
                const memory = makeMemory(count);
                fillLines(memory, count, manyColours, false);
                measureOne(before, memory);
                measureOne(after, memory);
                const rows = {before: [], after: []};
                for (let i = 0; i < reps * 2; i++) {
                    const which = i % 2 ? 'after' : 'before';
                    const row = measureOne(which === 'after' ? after : before, memory);
                    rows[which].push(row);
                }
                results.push({
                    count,
                    colours: manyColours ? 'many' : 'few',
                    before: summarize(rows.before),
                    after: summarize(rows.after)
                });
            }
        }
        const pixels = [];
        for (const manyColours of [false, true]) {
            const memory = makeMemory(1000);
            fillLines(memory, 1000, manyColours, true);
            for (const item of [before, after]) {
                item.renderer.drawFrame(memory, CMD, []);
                item.renderer.finish();
            }
            pixels.push({
                count: 1000,
                colours: manyColours ? 'many' : 'few',
                ...comparePixels(readPixels(before.renderer), readPixels(after.renderer))
            });
        }
        return {stage: [WIDTH, HEIGHT], softwareGL: true, results, pixels};
    }
};
