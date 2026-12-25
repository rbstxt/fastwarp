import {createRenderer as createAfter} from '/web/render/index.js';
import {createRenderer as createBefore} from '/web/render/index-before.js';

const WIDTH = 480;
const HEIGHT = 360;
const FLOATS_PER_LINE = 10;
const LINE_BYTES = 40;
const MAX_LINES = 100000;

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
    const record = {glMs: 0, uploadMs: 0, uploadGlMs: 0, diffMs: 0, glCalls: 0, bufferData: 0, bufferSubData: 0, attribPointers: 0};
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
    const mirrorUpload = renderer._uploadLineMirror;
    if (mirrorUpload) {
        renderer._uploadLineMirror = function (...args) {
            const start = performance.now();
            try {
                return mirrorUpload.apply(this, args);
            } finally {
                record.uploadMs += performance.now() - start;
            }
        };
    }
    return {renderer, record};
};

const wrapRuntime = (rt, record, diff = true) => {
    const wrapped = Object.create(rt);
    Object.defineProperty(wrapped, 'rt_pen_diff_lines', {value: diff ? (...args) => {
        const start = performance.now();
        try {
            return rt.rt_pen_diff_lines(...args);
        } finally {
            record.diffMs += performance.now() - start;
        }
    } : null});
    return wrapped;
};

const reset = record => {
    record.glMs = 0;
    record.uploadMs = 0;
    record.uploadGlMs = 0;
    record.diffMs = 0;
    record.glCalls = 0;
    record.bufferData = 0;
    record.bufferSubData = 0;
    record.attribPointers = 0;
};

const color = (i, many) => {
    if (!many) return [[1, 0.1, 0.1, 1], [0.1, 0.8, 0.2, 1], [0.1, 0.25, 1, 1], [1, 0.75, 0.05, 1]][i % 4];
    const r = ((i * 37) % 251) / 250;
    const g = ((i * 91 + 43) % 241) / 240;
    const b = ((i * 53 + 97) % 239) / 238;
    const a = 0.72 + (i % 7) * 0.04;
    return [r, g, b, a];
};

const fillLines = (memory, linesPtr, count, manyColours, onscreen, frame = 0, change = 'part') => {
    const f32 = new Float32Array(memory.buffer);
    const movingFirst = Math.floor(count * 0.45);
    const movingEnd = Math.ceil(count * 0.55);
    for (let i = 0; i < count; i++) {
        const moving = change === 'all' || (i >= movingFirst && i < movingEnd);
        const shift = moving ? frame * 0.125 : 0;
        let x0 = -230 + ((i * 47) % 460) + shift;
        let y0 = -170 + ((i * 83) % 340) + shift * 0.25;
        const angle = (i * 2.399963229728653 + 0.17) % (Math.PI * 2);
        const length = 12 + (i % 29) * 3.7;
        const diameter = [1, 2, 3, 4.5, 7, 12][i % 6];
        if (!onscreen) {
            x0 = 1000 + (i % 100) * 0.01 + shift;
            y0 = 1000 + (i % 80) * 0.01 + shift * 0.25;
        }
        const x1 = x0 + Math.abs(Math.cos(angle)) * length;
        const y1 = y0 + Math.sin(angle) * length;
        const dx = x1 - x0;
        const dy = y1 - y0;
        const fi = (linesPtr >> 2) + i * FLOATS_PER_LINE;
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
};

const writeCommand = (memory, cmdPtr, runsPtr, stampsPtr, linesPtr, count) => {
    const u32 = new Uint32Array(memory.buffer);
    const i32 = new Int32Array(memory.buffer);
    const ri = runsPtr >> 2;
    u32[ri] = 0;
    u32[ri + 1] = 0;
    u32[ri + 2] = count;
    const ci = cmdPtr >> 2;
    u32[ci] = linesPtr;
    u32[ci + 1] = count;
    u32[ci + 2] = Math.max(count, 1);
    u32[ci + 3] = stampsPtr;
    u32[ci + 4] = 0;
    u32[ci + 5] = 1;
    u32[ci + 6] = runsPtr;
    u32[ci + 7] = 1;
    u32[ci + 8] = 1;
    i32[ci + 9] = 1;
    i32[ci + 10] = -1;
    u32[ci + 14] = 0;
};

const writeDrawn = (memory, cmdPtr, runsPtr, stampsPtr, linesPtr, count) => {
    const u32 = new Uint32Array(memory.buffer);
    const di = (cmdPtr + 64) >> 2;
    u32[di] = linesPtr;
    u32[di + 1] = count;
    u32[di + 2] = Math.max(count, 1);
    u32[di + 3] = stampsPtr;
    u32[di + 4] = 0;
    u32[di + 5] = 1;
    u32[di + 6] = runsPtr;
    u32[di + 7] = 1;
    u32[di + 8] = 1;
    u32[di + 9] = 1;
    u32[di + 10] = 0;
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
        diffMedian: round(median(pick('diffMs'))),
        syncMedian: round(median(pick('syncMs'))),
        lines: rows[0]?.lines ?? 0,
        drawCalls: round(sum(rows.map(row => row.drawCalls)) / rows.length),
        glCalls: round(sum(rows.map(row => row.glCalls)) / rows.length),
        bufferData: round(sum(rows.map(row => row.bufferData)) / rows.length),
        bufferSubData: round(sum(rows.map(row => row.bufferSubData)) / rows.length),
        attribPointers: round(sum(rows.map(row => row.attribPointers)) / rows.length)
    };
};

const measureOne = ({renderer, record}, memory, cmdPtr) => {
    reset(record);
    const start = performance.now();
    renderer.drawFrame(memory, cmdPtr, []);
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
        diffMs: record.diffMs,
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

const loadRuntime = async () => {
    const bytes = await (await fetch('/tests/render/rt-lines.wasm')).arrayBuffer();
    const instance = await WebAssembly.instantiate(bytes, {});
    const rt = instance.instance ? instance.instance.exports : instance.exports;
    rt.rt_init();
    const linesA = rt.rt_alloc(MAX_LINES * LINE_BYTES) >>> 0;
    const linesB = rt.rt_alloc(MAX_LINES * LINE_BYTES) >>> 0;
    const runs = rt.rt_alloc(16) >>> 0;
    const stamps = rt.rt_alloc(16) >>> 0;
    return {rt, linesA, linesB, runs, stamps, cmd: rt.rt_cmd() >>> 0};
};

window.lineBench = {
    async run ({frames = {1000: 160, 10000: 80, 100000: 30}} = {}) {
        const before = instrument(createBefore(document.createElement('canvas'), {width: WIDTH, height: HEIGHT}));
        const after = instrument(createAfter(document.createElement('canvas'), {width: WIDTH, height: HEIGHT}));
        const rt0 = await loadRuntime();
        before.renderer.bindRuntime(wrapRuntime(rt0.rt, before.record));
        after.renderer.bindRuntime(wrapRuntime(rt0.rt, after.record, false));
        const results = [];
        for (const change of ['part', 'all']) {
            for (const count of [1000, 10000, 100000]) {
                const reps = frames[count] ?? 20;
                for (const manyColours of [false, true]) {
                    let current = rt0.linesA;
                    let other = rt0.linesB;
                    let frame = 0;
                    writeDrawn(rt0.rt.memory, rt0.cmd, rt0.runs, rt0.stamps, other, count);
                    const prepare = onscreen => {
                        fillLines(rt0.rt.memory, current, count, manyColours, onscreen, frame++, change);
                        writeCommand(rt0.rt.memory, rt0.cmd, rt0.runs, rt0.stamps, current, count);
                    };
                    const finish = () => {
                        writeDrawn(rt0.rt.memory, rt0.cmd, rt0.runs, rt0.stamps, current, count);
                        const swap = current;
                        current = other;
                        other = swap;
                    };
                    prepare(false);
                    measureOne(before, rt0.rt.memory, rt0.cmd);
                    measureOne(after, rt0.rt.memory, rt0.cmd);
                    finish();
                    const rows = {before: [], after: []};
                    for (let i = 0; i < reps; i++) {
                        prepare(false);
                        rows.before.push(measureOne(before, rt0.rt.memory, rt0.cmd));
                        rows.after.push(measureOne(after, rt0.rt.memory, rt0.cmd));
                        finish();
                    }
                    results.push({
                        count,
                        change,
                        colours: manyColours ? 'many' : 'few',
                        before: summarize(rows.before),
                        after: summarize(rows.after)
                    });
                }
            }
        }
        const pixels = [];
        let current = rt0.linesA;
        let other = rt0.linesB;
        for (const manyColours of [false, true]) {
            fillLines(rt0.rt.memory, current, 1000, manyColours, true, 7, 'part');
            writeCommand(rt0.rt.memory, rt0.cmd, rt0.runs, rt0.stamps, current, 1000);
            for (const item of [before, after]) {
                item.renderer.drawFrame(rt0.rt.memory, rt0.cmd, []);
                item.renderer.finish();
            }
            writeDrawn(rt0.rt.memory, rt0.cmd, rt0.runs, rt0.stamps, current, 1000);
            const swap = current;
            current = other;
            other = swap;
            pixels.push({
                count: 1000,
                colours: manyColours ? 'many' : 'few',
                ...comparePixels(readPixels(before.renderer), readPixels(after.renderer))
            });
        }
        return {stage: [WIDTH, HEIGHT], softwareGL: true, results, pixels};
    }
};
