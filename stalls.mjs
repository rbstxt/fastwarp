// The first seconds of a project at 60 fps in FastWarp and in the rival. One pixel is read back
// after every frame so the measured frame includes the GPU work queued for it. Frames over 30 ms
// are printed with the timed browser and renderer calls that happened inside them.
import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';

const id = process.argv[2], SECONDS = 5, ORDER = +process.argv[3] % 2 ? ['rival', 'fast'] : ['fast', 'rival'];
let browser;

// Processor time and memory of the whole browser (page, workers and the GPU process), so work moved
// out of the page still counts.
const usage = async () => {
    const cdp = await browser.newBrowserCDPSession(), {processInfo} = await cdp.send('SystemInfo.getProcessInfo');
    await cdp.detach();
    const kb = execFileSync('ps', ['-o', 'rss=', '-p', processInfo.map(p => p.id).join(',')], {encoding: 'utf8'}).trim().split(/\s+/);
    return {cpu: processInfo.reduce((a, p) => a + p.cpuTime, 0) * 1000, mb: Math.round(kb.reduce((a, k) => a + +k, 0) / 1024)};
};
const med = l => l.length ? [...l].sort((a, b) => a - b)[l.length >> 1] : NaN;
const mean = l => l.length ? l.reduce((a, b) => a + b, 0) / l.length : NaN;

const spy = () => {
    if (window.__stallSpy) return;
    window.__stallSpy = true;
    window.__frameOps = null;
    window.__frameEvents = null;
    window.__opPrefix = '';

    const merge = (out, extra) => {
        if (!extra) return;
        for (const [key, value] of Object.entries(extra)) {
            if (typeof value === 'number') out[key] = (out[key] || 0) + value;
            else out[key] = value;
        }
    };
    const record = (name, ms, extra) => {
        const ops = window.__frameOps;
        if (ops) {
            const op = ops[name] ||= {ms: 0, n: 0, max: 0};
            op.ms += ms;
            op.n++;
            if (ms > op.max) op.max = ms;
            merge(op, extra);
        }
        if (window.__frameEvents && ms >= 2) {
            window.__frameEvents.push([name, +ms.toFixed(2), extra || undefined]);
        }
    };
    window.__beginOps = () => {
        window.__frameOps = {};
        window.__frameEvents = [];
    };
    window.__finishOps = () => {
        const inOps = window.__frameOps || {}, ops = {};
        for (const [name, op] of Object.entries(inOps)) {
            const out = {};
            for (const [key, value] of Object.entries(op)) out[key] = typeof value === 'number' ? +value.toFixed(2) : value;
            ops[name] = out;
        }
        const events = (window.__frameEvents || []).slice(0, 30);
        window.__frameOps = null;
        window.__frameEvents = null;
        return {ops, events};
    };
    window.__discardOps = () => {
        window.__frameOps = null;
        window.__frameEvents = null;
    };

    const wrap = (object, name, info) => {
        const original = object && object[name];
        if (typeof original !== 'function' || original.__stallWrapped) return;
        const replacement = function (...args) {
            const start = performance.now();
            try {
                return original.apply(this, args);
            } finally {
                const label = window.__opPrefix ? `${name}:${window.__opPrefix}` : name;
                record(label, performance.now() - start, info && info(args, this));
            }
        };
        replacement.__stallWrapped = true;
        Object.defineProperty(object, name, {value: replacement, configurable: true, writable: true});
    };

    const sourceSize = source => {
        if (!source) return {w: 0, h: 0, px: 0};
        const w = source.width || source.naturalWidth || source.videoWidth || 0;
        const h = source.height || source.naturalHeight || source.videoHeight || 0;
        return {w, h, px: Math.round(w * h)};
    };
    const texImageInfo = args => {
        if (args.length >= 9 && typeof args[3] === 'number') return {w: args[3], h: args[4], px: Math.round(args[3] * args[4])};
        return sourceSize(args[args.length - 1]);
    };
    const texSubImageInfo = args => {
        if (args.length >= 9 && typeof args[4] === 'number') return {w: args[4], h: args[5], px: Math.round(args[4] * args[5])};
        return sourceSize(args[args.length - 1]);
    };
    const drawInfo = (name, args) => ({items: /Instanced/.test(name) ? args[args.length - 1] : 1});
    const bufferInfo = args => ({bytes: typeof args[1] === 'number' ? args[1] : (args[1]?.byteLength || 0)});
    const readInfo = args => ({px: Math.round((args[2] || 0) * (args[3] || 0))});

    const glProtos = [
        typeof WebGL2RenderingContext === 'function' && WebGL2RenderingContext.prototype,
        typeof WebGLRenderingContext === 'function' && WebGLRenderingContext.prototype
    ].filter(Boolean);
    for (const proto of glProtos) {
        wrap(proto, 'texImage2D', texImageInfo);
        wrap(proto, 'texSubImage2D', texSubImageInfo);
        wrap(proto, 'texImage3D', texImageInfo);
        wrap(proto, 'texSubImage3D', texSubImageInfo);
        wrap(proto, 'generateMipmap');
        wrap(proto, 'readPixels', readInfo);
        wrap(proto, 'getBufferSubData', readInfo);
        wrap(proto, 'compileShader');
        wrap(proto, 'linkProgram');
        wrap(proto, 'useProgram');
        wrap(proto, 'bindFramebuffer');
        wrap(proto, 'blitFramebuffer', args => ({px: Math.round(Math.abs((args[2] - args[0]) * (args[3] - args[1])))}));
        wrap(proto, 'bufferData', bufferInfo);
        wrap(proto, 'bufferSubData', args => ({bytes: args[2]?.byteLength || 0}));
        wrap(proto, 'drawArrays', args => drawInfo('drawArrays', args));
        wrap(proto, 'drawElements', args => drawInfo('drawElements', args));
        wrap(proto, 'drawArraysInstanced', args => drawInfo('drawArraysInstanced', args));
        wrap(proto, 'drawElementsInstanced', args => drawInfo('drawElementsInstanced', args));
        wrap(proto, 'getQueryParameter');
        wrap(proto, 'renderbufferStorage', args => ({px: Math.round((args[2] || 0) * (args[3] || 0))}));
        wrap(proto, 'bindRenderbuffer');
        wrap(proto, 'checkFramebufferStatus');
        wrap(proto, 'createQuery');
        wrap(proto, 'beginQuery');
        wrap(proto, 'endQuery');
        wrap(proto, 'fenceSync');
        wrap(proto, 'clientWaitSync');
        wrap(proto, 'flush');
        wrap(proto, 'finish');
        // Everything else too: the first use of a texture, a uniform or an attachment can hide
        // the driver work that the list above does not name. These get no detail, only the time.
        for (const key of Object.getOwnPropertyNames(proto)) {
            if (key !== 'canvas' && key !== 'drawingBufferWidth' && key !== 'drawingBufferHeight') wrap(proto, key);
        }
        wrap(proto, 'clear');
    }

    const canvasProtos = [
        typeof CanvasRenderingContext2D === 'function' && CanvasRenderingContext2D.prototype,
        typeof OffscreenCanvasRenderingContext2D === 'function' && OffscreenCanvasRenderingContext2D.prototype
    ].filter(Boolean);
    const drawImageInfo = args => {
        if (args.length >= 9) return {px: Math.round(Math.abs(args[7] * args[8]))};
        if (args.length >= 5) return {px: Math.round(Math.abs(args[3] * args[4]))};
        return sourceSize(args[0]);
    };
    for (const proto of canvasProtos) {
        wrap(proto, 'drawImage', drawImageInfo);
        wrap(proto, 'getImageData', args => ({px: Math.round((args[2] || 0) * (args[3] || 0))}));
        wrap(proto, 'putImageData', args => ({px: Math.round((args[0]?.width || 0) * (args[0]?.height || 0))}));
    }

    // Time selected engine methods once the page tells us where their instances are. These labels can
    // overlap the lower-level browser calls above; that is intentional, like a small inverted profile.
    window.__wrapOwn = (object, name, info) => {
        try {
            const original = object && object[name];
            if (typeof original !== 'function' || original.__stallWrapped) return;
            const replacement = function (...args) {
                const start = performance.now();
                try {
                    return original.apply(this, args);
                } finally {
                    record(`fn:${name}`, performance.now() - start, info && info(args, object));
                }
            };
            replacement.__stallWrapped = true;
            object[name] = replacement;
        } catch (_) {
            // A browser or wasm export can be read-only; the lower-level spy still covers its work.
        }
    };
};

const open = async url => {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    await page.addInitScript(spy);
    page.on('pageerror', e => console.log('page error', String(e).slice(0, 160)));
    await page.goto(url, {waitUntil: 'load', timeout: 60000});
    return page;
};

const engines = {
    fast: async () => {
        const page = await open(`http://localhost:8124/${id}?fps=60${+process.env.OPWARM ? '&opwarm=1' : ''}`);
        if (+process.env.QUERYTEST) await page.evaluate(() => { window.__noquery = true; }).catch(() => {});
        await page.waitForFunction(() => document.body.innerText.includes('Project loaded'), null, {timeout: 60000, polling: 200});
        await page.evaluate(() => {
            const px = new Uint8Array(4), step = vm.runtime._step;
            let script = 0;
            const installMethodSpies = session => {
                if (!session || session.__stallMethods) return;
                session.__stallMethods = true;
                const renderer = session.twin.renderer;
                for (const name of [
                    'drawFrame', 'missingImages', 'flushPen', '_consumePen', '_uploadLines',
                    '_flushInstances', '_drawPenLayer', '_isFullSolid', '_visibleParts', '_drawBubbles', '_drawStamps'
                ]) window.__wrapOwn(renderer, name);
                window.__wrapOwn(renderer, '_drawLines', args => ({lines: args[0] || 0}));
                window.__wrapOwn(renderer, '_uploadLines', args => {
                    const [v, ptr, count] = args;
                    if (!v || !v.buffer || !count) return {lines: count || 0};
                    const f32 = new Float32Array(v.buffer, ptr, count * 10), samples = Math.min(count, 500), stride = Math.max(1, Math.floor(count / samples));
                    let zero = 0, length = 0, longest = 0, thick = 0, thickest = 0, seen = 0;
                    for (let i = 0; i < count; i += stride) {
                        const at = i * 10, width = f32[at + 4], len = f32[at + 5];
                        seen++;
                        if (len < 0.01) zero++;
                        length += len; thick += width;
                        if (len > longest) longest = len;
                        if (width > thickest) thickest = width;
                    }
                    return {lines: count, zero: Math.round(zero * count / seen), avgLen: +(length / seen).toFixed(1), maxLen: +longest.toFixed(1), avgWide: +(thick / seen).toFixed(1), maxWide: +thickest.toFixed(1)};
                });
                const costumes = renderer.costumes;
                for (const name of [
                    'variantFor', '_store', '_rasterizeSvgMIP', '_visibleRegion', '_outline', 'silhouetteFor',
                    'outlineScale', 'prepareOutline', 'prepareNext', 'open', 'openSome', '_evict'
                ]) window.__wrapOwn(costumes, name);
                if (costumes.atlas) window.__wrapOwn(costumes.atlas, 'insert');
                if (vm.runtime.rt) window.__wrapOwn(vm.runtime.rt, 'rt_gc_maybe');
                const scheduler = session.twin.scheduler;
                if (!scheduler.__stallScript) {
                    scheduler.__stallScript = true;
                    const run = scheduler.stepThreads;
                    scheduler.stepThreads = function (...args) {
                        const start = performance.now();
                        try {
                            return run.apply(this, args);
                        } finally {
                            script = performance.now() - start;
                        }
                    };
                }
            };
            window.go = () => {
                window.frameRows = [];
                window.t0 = performance.now();
                try {
                    const gl0 = vm.blood.session()?.twin.renderer.gl;
                    if (gl0) {
                        const ext = gl0.getExtension('WEBGL_debug_renderer_info');
                        window.glInfo = ext ? gl0.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl0.getParameter(gl0.RENDERER);
                    }
                } catch (e) {}
                vm.greenFlag();
            };
            if (+new URLSearchParams(location.search).get('noquery') || window.__noquery) {
                const renderer0 = vm.blood.session()?.twin.renderer;
                if (renderer0) {
                    renderer0._penAgain = () => 0;
                    renderer0._penSettle = () => {};
                    renderer0._isFullSolid = () => false;
                    window.__noqueryPatched = true;
                }
            }
            try {
                const session = vm.blood.session();
                window.initState = {
                    atInstallStale: session && session.twin.renderer.stale,
                    atInstallFrame: session && session.frame,
                    atInstallHeld: !!(vm.runtime && vm.runtime.held)
                };
            } catch (e) { window.initState = {error: String(e)}; }
            vm.runtime._step = function () {
                const session = vm.blood.session(), before = session?.frame;
                installMethodSpies(session);
                script = 0;
                window.__beginOps();
                const started = performance.now();
                const result = step.apply(this, arguments);
                if (session && session.frame > before) {
                    const gl = session.twin.renderer.gl;
                    window.__opPrefix = 'gpu-wait';
                    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                    window.__opPrefix = '';
                    const total = performance.now() - started;
                    const timed = window.__finishOps();
                    const rows = window.frameRows || (window.preRows ||= []);
                    rows.push({
                        at: +(started - t0).toFixed(1),
                        script: +script.toFixed(2),
                        total: +total.toFixed(2),
                        ops: timed.ops,
                        events: timed.events,
                        draw: {...session.twin.renderer.drawStats},
                        heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : undefined
                    });
                    window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
                } else window.__discardOps();
                return result;
            };
        });
        await page.waitForTimeout(3000);
        return page;
    },
    rival: async () => {
        const page = await open(`http://localhost:8137/web/?fps=60#${id}`);
        await page.waitForFunction(() => !document.getElementById('start').hidden, null, {timeout: 60000, polling: 200});
        await page.waitForTimeout(3000);
        await page.evaluate(() => {
            const {player, canvas} = __cur(), px = new Uint8Array(4), step = player.step.bind(player), draw = player.draw.bind(player);
            canvas.width = player.width;
            canvas.height = player.height;
            window.t0 = performance.now();
            player.renderer.invalidate();
            player.draw();
            const gl = player.renderer.gl;
            let started = 0, scriptDone = 0;
            player.step = () => {
                started = performance.now();
                step();
                scriptDone = performance.now();
            };
            player.draw = () => {
                window.__beginOps();
                const result = draw();
                window.__opPrefix = 'gpu-wait';
                gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                window.__opPrefix = '';
                const timed = window.__finishOps();
                if (window.frameRows) frameRows.push({
                    at: +(started - t0).toFixed(1),
                    script: +(scriptDone - started).toFixed(2),
                    total: +(performance.now() - started).toFixed(2),
                    ops: timed.ops,
                    events: timed.events
                });
                window.size = [gl.drawingBufferWidth, gl.drawingBufferHeight];
                return result;
            };
            window.go = () => {
                window.frameRows = [];
                window.t0 = performance.now();
                document.getElementById('start').hidden = true;
                player.greenFlag();
            };
            try {
                const ext = gl.getExtension('WEBGL_debug_renderer_info');
                window.glInfo = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
            } catch (e) {}
        });
        return page;
    }
};


// What the paravirtual device itself costs: big texture uploads, small ones, and a first readback.
const micro = async page => {
    return await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 8;
        const gl = canvas.getContext('webgl2');
        if (!gl) return {error: 'no webgl2'};
        const px = new Uint8Array(4), out = {};
        const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const time = (label, fn) => {
            fn();
            const a = performance.now();
            sync();
            out[label] = +(performance.now() - a).toFixed(1);
        };
        // Upload N MB as one texture, then wait for the device. Repeated twice: cold and warm.
        const big = new Uint8Array(1536 * 1536 * 4);
        for (const round of ['cold', 'warm']) {
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1536, 1536, 0, gl.RGBA, gl.UNSIGNED_BYTE, big);
            time('upload9mb-' + round, () => {});
            gl.deleteTexture(tex);
        }
        // The same bytes in frame-sized pieces, the way atlases grow.
        {
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1536, 1536, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            const piece = new Uint8Array(512 * 512 * 4);
            time('upload9mb-in-1mb-pieces', () => {
                for (let i = 0; i < 9; i++) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, (i % 3) * 512, 512, 512, gl.RGBA, gl.UNSIGNED_BYTE, piece);
            });
            gl.deleteTexture(tex);
        }
        // A 3 MB buffer upload, like a frame of pen lines.
        const lines = new Uint8Array(3 * 1024 * 1024), buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, lines.byteLength, gl.STREAM_DRAW);
        time('buffer3mb', () => gl.bufferSubData(gl.ARRAY_BUFFER, 0, lines));
        gl.deleteBuffer(buf);
        // An empty frame's sync, for scale.
        time('idle-sync', () => {});
        time('idle-sync2', () => {});
        // Instanced drawing, the shape of a pen-line heavy frame: 75k instances of a small quad
        // through a trivial shader into a 480x360 offscreen target.
        {
            const fb = gl.createFramebuffer(), rb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 480, 360);
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
            const vs = gl.createShader(gl.VERTEX_SHADER);
            gl.shaderSource(vs, '#version 300 es\nlayout(location=0) in vec2 p; layout(location=1) in vec4 xy; void main(){vec2 o=xy.xy*0.001; gl_Position=vec4(p*0.01+o-1.0,0.0,1.0);}');
            gl.compileShader(vs);
            const fs = gl.createShader(gl.FRAGMENT_SHADER);
            gl.shaderSource(fs, '#version 300 es\nprecision mediump float; out vec4 c; void main(){c=vec4(1.0,0.0,0.0,0.5);}');
            gl.compileShader(fs);
            const pr = gl.createProgram();
            gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr); gl.useProgram(pr);
            const quad = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0, 1,0, 0,1, 1,1]), gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
            const inst = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, inst);
            gl.bufferData(gl.ARRAY_BUFFER, 75600 * 16, gl.STREAM_DRAW);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(75600 * 16));
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, 0);
            gl.vertexAttribDivisor(1, 1);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            time('draw75k-first', () => gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 75600));
            time('draw75k-again', () => gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 75600));
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        // A fence and a wait on it, which FastWarp does every frame and the rival never does.
        time('fence-wait', () => {
            const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            gl.clientWaitSync(fence, 0, 1000000000);
            gl.deleteSync(fence);
        });
        // An occlusion query cycle with its result read, the shape of the pen settling and
        // full-solid tests.
        {
            const q = gl.createQuery();
            gl.beginQuery(gl.ANY_SAMPLES_PASS, q);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.endQuery(gl.ANY_SAMPLES_PASS);
            time('query-result', () => { gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); gl.getQueryParameter(q, gl.QUERY_RESULT); });
            gl.deleteQuery(q);
        }
        // Beyond the timings: exercise the operation families the engine itself uses, so lazy
        // internal work they trigger is done before the measurement rather than inside a frame.
        if (new URLSearchParams(location.search).get('opwarm')) {
            const tex2 = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex2);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            const src = document.createElement('canvas');
            src.width = src.height = 64;
            src.getContext('2d').fillRect(0, 0, 64, 64);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, src);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64 * 64 * 4));
            gl.generateMipmap(gl.TEXTURE_2D);
            const fb2 = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb2);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex2, 0);
            const tex3 = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex3);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 64, 64);
            const big = new Uint8Array(64 * 64 * 4);
            gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, big);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.flush();
            out.opwarm = 1;
        }
        return out;
    });
};
for (const name of ORDER) {
    try {
        browser = await chromium.launch({channel: 'chrome', args: ['--ignore-gpu-blocklist', '--use-angle=metal']});
        const began = performance.now(), page = await engines[name](), load = Math.round(performance.now() - began - 3000);
        console.log('MICRO', JSON.stringify({id, name, ...(await micro(page))}));
        for (let run = 1; run <= 2; run++) {
            const before = await usage();
            if (+process.env.PREWAIT) await page.waitForTimeout(+process.env.PREWAIT);
            await page.evaluate(() => go());
            await page.waitForTimeout(SECONDS * 1000);
            const {frames, size, glInfo} = await page.evaluate(() => ({frames: (window.frameRows || []).slice(), size: window.size, glInfo: window.glInfo}));
            const after = await usage();
            const total = frames.map(f => f.total), script = frames.map(f => f.script), sorted = [...total].sort((a, b) => a - b);
            const late = total.filter(t => t > 1000 / 60).length;
            const pre = await page.evaluate(() => {
                const rows = (window.preRows || []).slice(); window.preRows = [];
                const agg = {};
                for (const row of rows) for (const [k, v] of Object.entries(row.ops || {})) {
                    const a = agg[k] ||= {ms: 0, n: 0, px: 0, bytes: 0, items: 0};
                    a.ms += v.ms; a.n += v.n; a.px += v.px || 0; a.bytes += v.bytes || 0; a.items += v.items || 0;
                }
                const worst = rows.reduce((a, r) => Math.max(a, r.total), 0);
                const out = {};
                for (const [k, v] of Object.entries(agg)) if (v.ms > 20 || v.px > 100000 || v.bytes > 500000) out[k] = {ms: +v.ms.toFixed(1), n: v.n, px: v.px || undefined, bytes: v.bytes || undefined, items: v.items || undefined};
                return {frames: rows.length, worst: +worst.toFixed(1), ops: out};
            });
            if (run === 1) {
                const init = await page.evaluate(() => window.initState).catch(() => null);
                if (init) console.log('INIT', JSON.stringify({id, name, ...init}));
            }
                        console.log('PRE', JSON.stringify({id, name, run, ...pre}));
            console.log('ROW', JSON.stringify({
                id, name, run, mode: name === 'fast' && +process.env.QUERYTEST ? 'noquery' : undefined, size: size?.join('x'), gl: glInfo, load,
                first: frames.length ? +(frames[0].at + frames[0].total).toFixed(1) : null,
                frames: frames.length,
                script: +mean(script).toFixed(3),
                total: +mean(total).toFixed(3),
                median: +med(total).toFixed(3),
                p95: +sorted[Math.floor(sorted.length * .95)]?.toFixed(2),
                worst: total.length ? +Math.max(...total).toFixed(1) : null,
                late,
                cpu: Math.round(after.cpu - before.cpu),
                mb: after.mb
            }));
            frames.forEach((frame, index) => {
                if (frame.total > 30) console.log('STALL', JSON.stringify({id, name, run, frame: index, at: frame.at, script: frame.script, total: frame.total, ops: frame.ops, events: frame.events, draw: frame.draw, heap: frame.heap}));
            });
            // What the stage shows, as 12 by 9 mean colours: enough to tell whether both play the same thing.
            const shot = await (await page.evaluateHandle(engineName => {
                const canvases = [...document.querySelectorAll('canvas')];
                return engineName === 'rival' ? canvases[0] : vm.blood.session().twin.renderer.gl.canvas;
            }, name)).asElement().screenshot({timeout: 20000}).catch(() => null);
            if (shot) console.log('LOOK', JSON.stringify({id, name, run, look: await page.evaluate(async url => {
                const image = new Image();
                image.src = url;
                await image.decode();
                const context = new OffscreenCanvas(12, 9).getContext('2d');
                context.imageSmoothingQuality = 'high';
                context.drawImage(image, 0, 0, 12, 9);
                return [...context.getImageData(0, 0, 12, 9).data].filter((_, k) => k % 4 < 3).join(' ');
            }, 'data:image/png;base64,' + shot.toString('base64'))}));
        }
    } catch (e) {
        const pre = await page.evaluate(() => {
                const rows = (window.preRows || []).slice();
                const agg = {};
                for (const row of rows) for (const [k, v] of Object.entries(row.ops || {})) {
                    const a = agg[k] ||= {ms: 0, n: 0, px: 0, bytes: 0, items: 0};
                    a.ms += v.ms; a.n += v.n; a.px += v.px || 0; a.bytes += v.bytes || 0; a.items += v.items || 0;
                }
                const worst = rows.reduce((a, r) => Math.max(a, r.total), 0);
                const out = {};
                for (const [k, v] of Object.entries(agg)) if (v.ms > 20 || v.px > 100000 || v.bytes > 500000) out[k] = {ms: +v.ms.toFixed(1), n: v.n, px: v.px || undefined, bytes: v.bytes || undefined, items: v.items || undefined};
                return {frames: rows.length, worst: +worst.toFixed(1), ops: out};
            });
            if (run === 1) {
                const init = await page.evaluate(() => window.initState).catch(() => null);
                if (init) console.log('INIT', JSON.stringify({id, name, ...init}));
            }
                        console.log('PRE', JSON.stringify({id, name, run, ...pre}));
            console.log('ROW', JSON.stringify({id, name, error: String(e).slice(0, 300)}));
    }
    await browser?.close();
}
process.exit(0);
