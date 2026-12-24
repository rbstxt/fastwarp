// Replays a recorded play of a project with a virtual clock, a seeded random generator and a fixed
// number of passes per frame (projects/REPLAY.md in scratch-bench).
//
// Portions are adapted from scratch-bench's runtimes/replay.js and runtimes/chromium/index.html
// (https://github.com/gradylink/scratch-bench, commit 2e07c81779cbc4d4af0880df99f39cae0358e2cb).
//
// MIT License
//
// Copyright (c) 2026 Grady Link
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without
// restriction, including without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
// Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
// BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
(() => {
  const RealDate = Date;
  const realNow = performance.now.bind(performance);
  let virtualNow = 0;

  // Date is a virtual clock that stands still within a frame.
  class VirtualDate extends RealDate {
    constructor (...args) {
      if (args.length === 0) super(virtualNow);
      else super(...args);
    }
    static now () { return virtualNow; }
  }

  // Math.random is sfc32, seeded the same way as scratch-bench's BenchReplay.
  let a, b, c, d;
  const random = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  const seed = s => {
    a = 0x9e3779b9; b = 0x243f6a88; c = 0xb7e15162; d = s >>> 0;
    for (let i = 0; i < 16; i++) random();
  };

  // Virtual timeouts (scratch-vm ends `say for secs` on one, which real time would time differently).
  const timers = new Map();
  let nextTimer = 1 << 30;
  let realTimers = null;

  const EPOCH = RealDate.UTC(2025, 0, 1, 12, 0, 0);
  const CHECKPOINTS = [1, 2, 3, 5, 8, 13, 20, 30, 50, 80, 120, 200, 300, 500, 800];
  const DRAG_HOLD_MS = 400;
  const DRAG_DISTANCE = 3;

  // State hash, projects/REPLAY.md "State". This is BenchReplay.stateHash from scratch-bench.
  const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
  const LONG_LIST = 10_000;
  const LIST_SAMPLES = 1000;
  const number = n => {
    if (!Number.isFinite(n)) return String(n);
    const r = Math.abs(n) < 1e15 ? Math.round(n * 1000) / 1000 : n;
    return Object.is(r, -0) ? '0' : String(r);
  };
  const value = v =>
    typeof v === 'number' ? number(v)
      : typeof v === 'string' ? (v !== '' && String(Number(v)) === v ? number(Number(v)) : v)
        : String(v);
  const items = list => {
    if (list.length <= LONG_LIST) return list.map(value);
    const step = list.length / LIST_SAMPLES;
    return Array.from({ length: LIST_SAMPLES }, (_, i) => value(list[Math.floor(i * step)]));
  };
  const byCodePoint = (x, y) => {
    const xi = x[Symbol.iterator](), yi = y[Symbol.iterator]();
    for (;;) {
      const a = xi.next(), b = yi.next();
      if (a.done || b.done) return a.done ? (b.done ? 0 : -1) : 1;
      const d = a.value.codePointAt(0) - b.value.codePointAt(0);
      if (d) return d;
    }
  };
  const utf8 = new TextEncoder();
  const fnv1aBytes = text => {
    let h = 0x811c9dc5;
    for (const byte of utf8.encode(text)) {
      h ^= byte;
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  const stateText = targets => {
    const sprites = targets.filter(t => !t.stage).sort((x, y) => x.layer - y.layer);
    const rank = new Map(sprites.map((t, i) => [t, i]));
    const record = t => {
      const named = (pairs, f) => (pairs ?? []).map(([k, v]) => f(k, v)).sort(byCodePoint);
      return [
        t.stage ? 'stage' : t.original ? 'sprite' : 'clone',
        t.name,
        ...(t.stage ? [] : [number(t.x), number(t.y), number(t.direction), number(t.size), String(t.visible),
          t.rotationStyle, String(t.draggable), String(rank.get(t))]),
        String(t.costume),
        ...EFFECTS.map(e => number(t.effects?.[e] ?? 0)),
        ...named(t.variables, (k, v) => `${k}=${value(v)}`),
        ...named(t.lists, (k, l) => `${k}#${l.length}#${items(l).join('\x1e')}`),
      ].join('\x1f');
    };
    const records = targets.map(record);
    const stage = records.filter(r => r.startsWith('stage\x1f'));
    return [...stage, ...records.filter(r => !r.startsWith('stage\x1f')).sort(byCodePoint)].join('\x1d');
  };
  const stateHash = targets => fnv1aBytes(stateText(targets));

  const channel = new MessageChannel();
  const queue = [];
  channel.port1.onmessage = () => queue.shift()();
  const yieldToEventLoop = () => new Promise(resolve => {
    queue.push(resolve);
    channel.port2.postMessage(null);
  });

  const ms = x => Math.round(x * 10) / 10;
  const line = (id, r) => {
    const marks = Object.entries(r.checkpoints).map(([f, t]) => `${f}:${ms(t)}:${r.states[f]}`).join(',');
    return `${id} | ${ms(r.scriptMs)} | ${ms(r.drawMs)} | ${ms(r.frameMs)} | ${r.frames}/${r.recorded} | ${r.drifted} | ${r.states[r.frames]} | ${marks}`;
  };

  // ---- TurboWarp / scratch-vm ---------------------------------------------------------------

  const twTargets = vm => vm.runtime.targets.map(t => {
    const variables = [], lists = [];
    for (const v of Object.values(t.variables)) {
      if (v.type === 'list') lists.push([v.name, v.value]);
      else if (v.type === '' || v.type === undefined) variables.push([v.name, v.value]);
    }
    return {
      stage: t.isStage,
      original: t.isOriginal,
      name: t.isStage ? 'Stage' : t.getName(),
      x: t.x, y: t.y, direction: t.direction, size: t.size,
      costume: t.currentCostume,
      visible: t.visible,
      rotationStyle: t.rotationStyle,
      draggable: t.draggable,
      layer: typeof t.getLayerOrder === 'function' ? t.getLayerOrder() : vm.runtime.targets.indexOf(t),
      effects: t.effects,
      variables,
      lists,
    };
  });

  // Every pass checks `turboMode || !redrawRequested` before running, so counting passes there
  // stops a frame after exactly as many passes as the recording made (scratch-bench's patch).
  const patchTWSequencer = (runtime, passesFor) => {
    const sequencer = runtime.sequencer;
    const stepThreads = sequencer.stepThreads;
    const stepThread = sequencer.stepThread;
    let inside = 0, stepping = false, passes = 0;
    const warpTimer = { start () {}, timeElapsed: () => NaN };
    sequencer.stepThread = function (thread) {
      thread.warpTimer = warpTimer;
      inside++;
      try { return stepThread.call(this, thread); } finally { inside--; }
    };
    sequencer.stepThreads = function (...args) {
      passes = 0;
      stepping = true;
      try { return stepThreads.apply(this, args); } finally { stepping = false; }
    };
    sequencer.timer = { start () {}, time: () => 0, timeElapsed: () => (inside > 0 ? Infinity : 0) };
    let turbo = runtime.turboMode;
    let redraw = runtime.redrawRequested;
    const between = () => stepping && inside === 0;
    Object.defineProperty(runtime, 'turboMode', {
      configurable: true,
      get () {
        if (!between()) return turbo;
        runtime.__replayPassSampler?.(passes);
        if (passes >= passesFor()) return false;
        passes++;
        return true;
      },
      set (on) { turbo = on; },
    });
    Object.defineProperty(runtime, 'redrawRequested', {
      configurable: true,
      get: () => between() || redraw,
      set (on) { redraw = on; },
    });
    return () => passes;
  };

  // SVG costumes finish loading after loadProject() resolves; their bounds are wrong until then.
  const waitForSkins = async renderer => {
    const pending = skin =>
      skin && skin._svgImage && !skin._svgImageLoaded && skin.size[0] > 0 && skin.size[1] > 0;
    for (const until = performance.now() + 60_000; performance.now() < until;) {
      const waiting = (renderer._allSkins || []).filter(pending);
      if (!waiting.length) return;
      await new Promise(resolve => setTimeout(resolve, 10));
      if (waiting.every(skin => skin._svgImage.complete && pending(skin))) return;
    }
  };

  const prepareTW = async (recording, { withDrawing = false } = {}) => {
    const vm = window.ref.vm;
    const runtime = vm.runtime;
    const renderer = runtime.renderer;
    document.querySelector('canvas').style.visibility = 'hidden';
    await waitForSkins(renderer);
    // Sound is off in a replay. With no sound bank, play sound until done returns at once.
    runtime.audioEngine = null;
    for (const t of runtime.targets) if (t.sprite) t.sprite.soundBank = null;

    const interval = 1000 / (recording.framerate || 30);
    runtime.currentStepTime = interval;
    vm.setTurboMode(true);
    runtime.precompile?.();
    const ctx = { kind: 'tw', vm, runtime, interval, drawInsideMs: 0, frame: 0 };
    ctx.passesOf = patchTWSequencer(runtime, () => recording.passes[ctx.frame] ?? 1);
    const draw = renderer.draw;
    if (withDrawing) {
      renderer.draw = function () {
        const t = performance.now();
        const r = draw.call(this);
        ctx.drawInsideMs += performance.now() - t;
        return r;
      };
    } else {
      renderer.draw = () => {};
    }
    ctx.drawTarget = () => { if (withDrawing) renderer.draw(); };
    const gl = renderer.gl, pixel = new Uint8Array(4);
    ctx.finishGpu = () => { if (withDrawing) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); };
    ctx.stateText = () => stateText(twTargets(vm));
    setupTWInput(ctx, recording);
    traceHats(ctx, runtime);
    return ctx;
  };

  // Every hat start of a kind a broadcast or input can cause, with the frame it happened in.
  // Comparing the two engines' traces shows the first frame their thread scheduling parts ways,
  // which a state hash only narrates from the outside.
  const traceHats = (ctx, runtime) => {
    const startHats = runtime.startHats;
    const compact = {
      event_whenflagclicked: 'flag', event_whenkeypressed: 'key',
      event_whenbroadcastreceived: 'broadcast', event_whenthisspriteclicked: 'click',
      event_whenstageclicked: 'click', event_whenbackdropswitchesto: 'backdrop',
      event_whenclonecreated: 'clone', control_start_as_clone: 'clone',
      event_whentouchingobject: 'touching', event_whengreaterthan: 'greater'
    };
    ctx.trace = [];
    runtime.startHats = function (hat, opt, target) {
      const name = compact[hat] || hat;
      if (name !== 'touching' && name !== 'greater') {
        const arg = typeof opt === 'string' ? opt : (opt && (opt.BROADCAST_OPTION ?? opt.KEY_OPTION)) || '';
        ctx.trace.push(name === 'broadcast' ? `${ctx.frame}:b:${arg}` : `${ctx.frame}:${name}`);
      }
      return startHats.apply(this, arguments);
    };
    // Pass-level execution order over the first frames, where a divergence is born.
    // Entries are frame.pass.target; the pass numbers are approximate but consistently so,
    // and what matters is which targets run in which order inside each frame.
    ctx.steps = [];
    const sequencer = runtime.sequencer || runtime.scheduler;
    if (sequencer && ctx.kind === 'tw') {
      const stepThread = sequencer.stepThread;
      sequencer.stepThread = function (thread) {
        if (ctx.frame < 4 && thread.target) ctx.steps.push(`${ctx.frame}.${ctx.passesOf()}.${thread.target.getName()}`);
        return stepThread.apply(this, arguments);
      };
    } else if (sequencer) {
      const stepThread = sequencer.stepThread;
      sequencer.stepThread = function (thread, until) {
        if (ctx.frame < 4 && thread.target) ctx.steps.push(`${ctx.frame}.${ctx.passesOf()}.${thread.target.name}`);
        return stepThread.apply(this, arguments);
      };
      // Why a broadcast-and-wait keeps waiting is decided inside runtime.handleBusy:
      // whether any started thread is still in the list, and whether all of them are
      // "waiting" (tick-style) or one is runnable. Recording the verdicts of the first
      // frames shows exactly which receiver state the two engines disagree about.
      ctx.busy = [];
      const handleBusy = runtime.handleBusy.bind(runtime);
      runtime.handleBusy = id => {
        const result = handleBusy(id);
        if (ctx.frame < 4) {
          const handle = runtime.handles.get ? runtime.handles.get(id | 0) : runtime.handles[id | 0];
          let detail = 'other';
          if (handle && handle.threads) {
            detail = handle.threads.map(t => {
              const inList = runtime.threads.indexOf(t) !== -1;
              return `${t.target ? t.target.name : '?'}:${inList ? t.status : 'gone'}`;
            }).join(',');
          }
          ctx.busy.push(`${ctx.frame}.${ctx.passesOf()} id${id}=${result} ${detail}`);
        }
        return result;
      };
      // The status each compiled thread returned, so a 1 (runnable) and a 2 (tick)
      // suspension of the same script are told apart.
      const stepStatuses = sequencer.stepThread;
      sequencer.stepThread = function (thread, until) {
        const before = thread.status;
        const r = stepStatuses.apply(this, arguments);
        if (ctx.frame < 4 && thread.target) {
          (ctx.results || (ctx.results = [])).push(`${ctx.frame}.${ctx.passesOf()}.${thread.target.name} s${before}->${thread.status}`);
        }
        return r;
      };
    }
  };

  const setupTWInput = (ctx, recording) => {
    const { vm, runtime } = ctx;
    const renderer = runtime.renderer;
    const client = (x, y) => ({ x: x + runtime.stageWidth / 2, y: runtime.stageHeight / 2 - y });
    const mouse = ctx.mouse = { press: null, dragId: null, start: null, sprite: null };
    const startDrag = (x, y) => {
      const c = client(x, y);
      const drawable = renderer.pick(c.x, c.y);
      if (drawable === -1 || drawable === false) return;
      const targetId = vm.getTargetIdForDrawableId(drawable);
      const target = targetId && runtime.getTargetById(targetId);
      if (!target || !target.draggable) return;
      target.goToFront();
      Object.assign(mouse, { dragId: targetId, start: { x, y }, sprite: { x: target.x, y: target.y } });
      vm.startDrag(targetId);
    };
    ctx.apply = input => {
      switch (input.type) {
        case 'greenFlag': return vm.greenFlag();
        case 'stop': return vm.stopAll();
        case 'turbo': return;
        case 'key':
          return vm.postIOData('keyboard', { key: input.key, keyCode: input.keyCode, isDown: input.down });
        case 'wheel': return vm.postIOData('mouseWheel', { deltaX: input.dx, deltaY: input.dy });
        case 'answer': return runtime.emit('ANSWER', input.text);
        case 'variable': {
          const target = input.target === null
            ? runtime.getTargetForStage()
            : runtime.getSpriteTargetByName(input.target);
          if (target?.variables[input.id]) vm.setVariableValue(target.id, input.id, input.value);
          return;
        }
        case 'mouse': {
          const data = { ...client(input.x, input.y), canvasWidth: runtime.stageWidth, canvasHeight: runtime.stageHeight };
          if (!('down' in input)) {
            if (mouse.press && mouse.dragId === null) {
              if (Math.hypot(input.x - mouse.press.x, input.y - mouse.press.y) > DRAG_DISTANCE) {
                startDrag(input.x, input.y);
                mouse.press = null;
              }
            } else if (mouse.dragId !== null) {
              vm.postSpriteInfo({
                x: input.x - mouse.start.x + mouse.sprite.x,
                y: input.y - mouse.start.y + mouse.sprite.y,
                force: true,
              });
            }
            return vm.postIOData('mouse', data);
          }
          data.isDown = input.down;
          data.button = input.button;
          if (input.down) {
            if (input.button === 0 || input.button === undefined) mouse.press = { x: input.x, y: input.y, frame: ctx.frame };
            return vm.postIOData('mouse', data);
          }
          mouse.press = null;
          data.wasDragged = mouse.dragId !== null;
          vm.postIOData('mouse', data);
          if (mouse.dragId !== null) {
            vm.stopDrag(mouse.dragId);
            mouse.dragId = null;
          }
          return;
        }
      }
    };
    ctx.mouseHold = () => {
      const holdFrames = Math.ceil(DRAG_HOLD_MS / ctx.interval);
      if (mouse.press && mouse.dragId === null && ctx.frame - mouse.press.frame >= holdFrames) {
        startDrag(mouse.press.x, mouse.press.y);
        mouse.press = null;
      }
    };
    // The pointer starts at the middle of the stage, not scratch-vm's top left corner.
    vm.postIOData('mouse', {
      ...client(0, 0), canvasWidth: runtime.stageWidth, canvasHeight: runtime.stageHeight,
    });
  };

  // ---- FastWarp's host runtime ---------------------------------------------------------------

  const ROTATION = ['all around', 'left-right', "don't rotate"];
  const bwTargets = runtime => runtime.targets.map(t => {
    const effects = {};
    for (let i = 0; i < EFFECTS.length; i++) effects[EFFECTS[i]] = t.f64(40 + i * 8);
    const variables = [], lists = [];
    for (const v of t.info.variables || []) variables.push([v.name, t.readVariable(v)]);
    for (const l of t.info.lists || []) lists.push([l.name, t.readListItems(l, 0, t.listLength(l))]);
    return {
      stage: t.isStage,
      original: t.isOriginal,
      name: t.isStage ? 'Stage' : t.name,
      x: t.x, y: t.y, direction: t.direction, size: t.size,
      costume: t.costumeIndex,
      visible: t.visible,
      rotationStyle: ROTATION[t.rotationStyle] ?? 'all around',
      draggable: t.draggable,
      layer: runtime.executableTargets.indexOf(t),
      effects,
      variables,
      lists,
    };
  });

  const prepareBW = (recording, { withDrawing = false } = {}) => {
    const runtime = window.ref.player.runtime;
    document.querySelector('canvas').style.visibility = 'hidden';
    // Sound is off in a replay.
    if (window.ref.player.audio) window.ref.player.audio.dispose?.();
    window.ref.player.audio = null;
    runtime.audio = null;
    runtime.monitors = null;
    runtime.onAsk = () => {};

    const interval = 1000 / (recording.framerate || 30);
    runtime.currentStepTime = interval;
    runtime.setTurboMode(true);

    const ctx = { kind: 'bw', runtime, interval, drawInsideMs: 0, frame: 0 };
    // Drawing is off unless asked for; with drawing, its time is kept apart from script time.
    const drawFrame = runtime.drawFrame;
    if (withDrawing) {
      runtime.drawFrame = function (...args) {
        const t = performance.now();
        const r = drawFrame.apply(this, args);
        ctx.drawInsideMs += performance.now() - t;
        return r;
      };
    } else {
      runtime.drawFrame = () => {};
    }
    ctx.drawTarget = () => { if (withDrawing) runtime.drawFrame(); };
    ctx.finishGpu = () => {
      if (withDrawing && runtime.renderer && runtime.renderer.finish) runtime.renderer.finish();
    };

    // The engine may end a frame once every thread only reports that another pass would repeat
    // the same wait. That is invisible in normal play, but the replay protocol counts those
    // passes as work, so make the bookkeeping status runnable here. WebAssembly exports are
    // frozen; the prototype chain keeps every other export untouched.
    if (runtime.projectExports && typeof runtime.projectExports.run === 'function') {
      const exports = runtime.projectExports;
      const run = exports.run;
      const exact = Object.create(exports);
      exact.run = function (...args) {
        const status = run.apply(exports, args);
        return status === 3 ? 1 : status;
      };
      runtime.projectExports = exact;
    }

    // syncVisualRedraw() runs once after each pass of Scheduler.stepThreads. The reference patch
    // counts passes where every pass checks the clock and stops the frame at the recorded count;
    // before the first pass and while one runs, no time has passed.
    const scheduler = runtime.scheduler;
    let passes = 0, stop = false, target = 1, inNeedsDraw = false;
    scheduler.timer = { start () {}, time: () => 0, timeElapsed: () => (stop ? Infinity : 0) };
    const sync = runtime.syncVisualRedraw;
    // needsDraw() also calls syncVisualRedraw() before the passes; only the scheduler's call marks a pass.
    const needsDraw = runtime.needsDraw;
    runtime.needsDraw = function () {
      inNeedsDraw = true;
      try { return needsDraw.call(runtime); } finally { inNeedsDraw = false; }
    };
    runtime.syncVisualRedraw = function () {
      if (!inNeedsDraw) {
        passes++;
        ctx.passSampler?.(passes);
        if (passes >= target) stop = true;
      }
      return sync.call(runtime);
    };
    ctx.beginFrame = targetPasses => { passes = 0; stop = false; target = targetPasses; };
    ctx.passesOf = () => passes;
    ctx.stateText = () => stateText(bwTargets(runtime));
    setupBWInput(ctx, recording);
    traceHats(ctx, runtime);
    return ctx;
  };

  // The recording's mouse handling against FastWarp's runtime. scratch-vm itself does not drag:
  // the player does (startDrag/stopDrag/postSpriteInfo) once the pointer has moved more than
  // DRAG_DISTANCE units or been held DRAG_HOLD_MS. FastWarp's Input drags at once, so this applies
  // the protocol and uses the runtime's own pick, layers, motion and hat starts.
  const setupBWInput = (ctx, recording) => {
    const runtime = ctx.runtime;
    const input = runtime.input;
    const mouse = ctx.mouse = { press: null, target: null, start: null, sprite: null };
    const pointer = (x, y) => {
      input.mouseCanvas(x + runtime.stageWidth / 2, runtime.stageHeight / 2 - y);
    };
    const inStage = (x, y) =>
      x > -runtime.stageWidth / 2 && x < runtime.stageWidth / 2 &&
      y > -runtime.stageHeight / 2 && y < runtime.stageHeight / 2;
    const pick = (x, y) => {
      pointer(x, y);
      const target = input.pick(x + runtime.stageWidth / 2, runtime.stageHeight / 2 - y);
      return target && !target.disposed ? target : null;
    };
    const startDrag = (x, y) => {
      const target = pick(x, y);
      if (!target || target.isStage || !target.draggable) return;
      runtime.layer(target, 0, 0);
      target.dragging = true;
      Object.assign(mouse, { target, start: { x, y }, sprite: { x: target.x, y: target.y } });
    };
    const click = (x, y, down) => {
      if (!inStage(x, y)) return;
      const target = pick(x, y);
      if (!target) return;
      if (down ? !target.draggable : target.draggable) runtime.startHats('click', null, target);
    };
    ctx.apply = event => {
      switch (event.type) {
        case 'greenFlag': return runtime.greenFlag();
        case 'stop': return runtime.stopAll();
        case 'turbo': return;
        case 'key': return input.key(event.key, event.down);
        case 'wheel': return;
        case 'answer': return runtime.submitAnswer(String(event.text));
        case 'variable': {
          const target = event.target === null
            ? runtime.getTargetForStage()
            : runtime.getSpriteTargetByName(event.target);
          const entry = target && (target.info.variables || []).find(v => v.id === event.id);
          if (entry) target.writeVariable(entry, event.value);
          return;
        }
        case 'mouse': {
          pointer(event.x, event.y);
          if (!('down' in event)) {
            if (mouse.press && mouse.target === null) {
              if (Math.hypot(event.x - mouse.press.x, event.y - mouse.press.y) > DRAG_DISTANCE) {
                startDrag(event.x, event.y);
                mouse.press = null;
              }
            } else if (mouse.target !== null) {
              const target = mouse.target;
              if (!target.disposed) {
                const x = event.x - mouse.start.x + mouse.sprite.x;
                const y = event.y - mouse.start.y + mouse.sprite.y;
                runtime.rt.rt_goto_forced(target.ptr, x, y);
              }
            }
            return;
          }
          const previous = input.isDown;
          input.isDown = !!event.down;
          runtime.values.writeI32(runtime.ioPtr + 16, input.isDown ? 1 : 0);
          if (previous === input.isDown) return;
          if (event.down) {
            if (event.button === 0 || event.button === undefined) {
              mouse.press = { x: event.x, y: event.y, frame: ctx.frame };
            }
            click(event.x, event.y, true);
          } else {
            mouse.press = null;
            const dragged = mouse.target !== null;
            if (!dragged) click(event.x, event.y, false);
            if (mouse.target !== null) {
              if (!mouse.target.disposed) mouse.target.dragging = false;
              mouse.target = null;
            }
          }
          return;
        }
      }
    };
    ctx.mouseHold = () => {
      const holdFrames = Math.ceil(DRAG_HOLD_MS / ctx.interval);
      if (mouse.press && mouse.target === null && ctx.frame - mouse.press.frame >= holdFrames) {
        startDrag(mouse.press.x, mouse.press.y);
        mouse.press = null;
      }
    };
    // The pointer starts at the middle of the stage; touching tests use the same pointer.
    pointer(0, 0);
  };

  // ---- frame loop -----------------------------------------------------------------------------

  const runTimers = () => {
    let ran = false;
    for (const [id, t] of [...timers]) {
      if (virtualNow - t.start < t.delay) continue;
      timers.delete(id);
      if (typeof t.fn === 'function') t.fn(...t.args);
      ran = true;
    }
    return ran;
  };
  const virtualTimers = on => {
    if (on && !realTimers) {
      realTimers = { setTimeout: window.setTimeout, clearTimeout: window.clearTimeout };
      window.setTimeout = (fn, delay = 0, ...args) => {
        const id = nextTimer++;
        timers.set(id, { fn, args, start: virtualNow, delay: Math.max(0, Number(delay) || 0) });
        return id;
      };
      window.clearTimeout = id => {
        if (!timers.delete(id)) realTimers.clearTimeout.call(window, id);
      };
    } else if (!on && realTimers) {
      Object.assign(window, realTimers);
      realTimers = null;
    }
  };

  window.Replay = {
    EPOCH, CHECKPOINTS, DRAG_HOLD_MS, DRAG_DISTANCE,
    install () {
      window.Date = VirtualDate;
      Math.random = random;
      seed(1);
      virtualNow = EPOCH;
    },
    seed,
    setTime: t => { virtualNow = t; },
    stateText, stateHash, fnv1aBytes, line, timers, virtualTimers, runTimers, yieldToEventLoop,
    async prepare (kind, recording, options = {}) {
      this.install();
      timers.clear();
      const ctx = kind === 'tw'
        ? await prepareTW(recording, options)
        : prepareBW(recording, options);
      window.__replayContext = ctx;
      return true;
    },
    async run (recording, { id = 'project', budgetMs = 6000, withDrawing = false, withStates = true, maxFrames = 0 } = {}) {
      const ctx = window.__replayContext;
      const kind = ctx.kind;
      ctx.frame = 0;
      ctx.drawInsideMs = 0;
      const checkpoints = {}, states = {}, stateTexts = {};
      const driftFrames = [];
      const refs = {};
      if (kind === 'tw') {
        for (const t of ctx.runtime.targets) {
          for (const v of Object.values(t.variables || {})) {
            if (v.name === 'frameskip thing') refs.fs = v;
            if (v.name === 'frames') refs.frames = v;
            if (v.name === 'frames2') refs.frames2 = v;
          }
        }
      } else {
        for (const t of ctx.runtime.targets) {
          for (const v of (t.info.variables || [])) {
            if (v.name === 'frameskip thing') refs.fs = [t, v];
            if (v.name === 'frames') refs.frames = [t, v];
            if (v.name === 'frames2') refs.frames2 = [t, v];
          }
        }
      }
      const readRef = r => !r ? null : (kind === 'tw' ? r.value : r[0].readVariable(r[1]));
      const interesting = () => {
        const out = { fs: readRef(refs.fs), frames: readRef(refs.frames), frames2: readRef(refs.frames2) };
        if (kind === 'tw') {
          out.timer = ctx.runtime.ioDevices.clock.projectTimer();
          out.timerStart = ctx.runtime.ioDevices.clock._projectTimer.startTime;
        } else {
          ctx.runtime.values.refresh();
          out.timer = ctx.runtime.values.dv.getFloat64(ctx.runtime.ioPtr + 24, true);
          out.timerStart = ctx.runtime.projectTimerStart;
        }
        out.now = ctx.runtime.currentMSecs;
        return out;
      };
      const passSamples = [], frameDiag = [];
      let lastSample = '';
      ctx.passSampler = pass => {
        if (ctx.frame < 150) return;
        const v = interesting();
        const row = [ctx.frame, pass, v.fs, v.frames, v.frames2, +v.timer.toFixed(9), v.timerStart, v.now];
        const key = [ctx.frame, v.fs, v.frames, v.frames2, +v.timer.toFixed(9), v.timerStart, v.now].join('\x1f');
        if (key !== lastSample) {
          lastSample = key;
          passSamples.push(row);
        }
      };
      if (kind === 'tw') ctx.runtime.__replayPassSampler = ctx.passSampler;
      let scriptMs = 0, drawMs = 0, frameMs = 0, checkMs = 0, drifted = 0, next = 0;
      const total = Math.min(recording.frames, recording.passes.length, maxFrames || Infinity);
      seed(1);
      if (kind === 'tw') virtualTimers(true);
      let frame = 0;
      console.log('[REPLAY] frames start');
      const start = realNow();
      while (frame < total && realNow() - start < budgetMs) {
        ctx.frame = frame;
        console.log(`[REPLAY] frame ${frame} ${scriptMs} ${drawMs} ${drifted}`);
        this.setTime(EPOCH + frame * ctx.interval);
        if (kind === 'tw') {
          ctx.runtime.currentMSecs = Date.now();
          if (runTimers()) await yieldToEventLoop();
        } else {
          ctx.runtime.currentMSecs = Date.now();
          ctx.beginFrame(recording.passes[frame] ?? 1);
        }
        const t = performance.now();
        const drawBefore = ctx.drawInsideMs;
        let appliedInputs = false;
        while (next < recording.inputs.length && recording.inputs[next].frame <= frame) {
          ctx.apply(recording.inputs[next++]);
          appliedInputs = true;
        }
        // In a real browser an input event lands between frames, so the microtasks it queues
        // (for example the promise resolution that wakes an ask-and-wait thread after ANSWER)
        // run before the next step. Applying inputs synchronously here needs the same flush or
        // the thread wakes one frame late.
        if (appliedInputs && kind === 'tw') await yieldToEventLoop();
        ctx.mouseHold();
        ctx.passSampler(0);
        if (kind === 'tw') ctx.runtime._step();
        else ctx.runtime.step();
        const stepped = performance.now();
        const drawInside = ctx.drawInsideMs - drawBefore;
        scriptMs += stepped - t - drawInside;
        if (withDrawing && ctx.drawInsideMs === drawBefore) ctx.drawTarget();
        const finishStart = performance.now();
        ctx.finishGpu();
        drawMs += (ctx.drawInsideMs - drawBefore) + (performance.now() - finishStart);
        const wantedPasses = recording.passes[frame] ?? 1;
        if (ctx.passesOf() !== wantedPasses) {
          drifted++;
          driftFrames.push([frame, ctx.passesOf(), wantedPasses]);
        }
        {
          const v = interesting();
          const statuses = ctx.runtime.threads.map(t => `${t.target ? (t.target.getName ? t.target.getName() : t.target.name) : '?'}:${t.status}`).join(',');
          frameDiag.push([frame, ctx.passesOf(), wantedPasses, v.fs, v.frames, v.frames2, +v.timer.toFixed(9), v.timerStart, v.now, statuses]);
        }
        frame++;
        await yieldToEventLoop();
        frameMs = realNow() - start - checkMs;
        if (CHECKPOINTS.includes(frame)) {
          const c = realNow();
          checkpoints[frame] = scriptMs;
          if (withStates) {
            const text = ctx.stateText();
            states[frame] = fnv1aBytes(text);
            stateTexts[frame] = text;
          }
          checkMs += realNow() - c;
          console.log(`[REPLAY] checkpoint ${frame} ${frameMs} ${scriptMs} ${drawMs} ${drifted} ${states[frame] ?? '-'}`);
          // The state text goes back with the result, not through the console: printing a large
          // state here would spend the replay's real-time budget on diagnostics.
        }
      }
      console.log('[REPLAY] frames end');
      if (kind === 'tw') virtualTimers(false);
      checkpoints[frame] = scriptMs;
      if (withStates && states[frame] === undefined) {
        const text = ctx.stateText();
        states[frame] = fnv1aBytes(text);
        stateTexts[frame] = text;
      }
      return {
        id, scriptMs, drawMs, frameMs, frames: frame, recorded: total, drifted, driftFrames,
        checkpoints, states, stateTexts, trace: ctx.trace, steps: ctx.steps,
        busy: ctx.busy, results: ctx.results, frameDiag, passSamples,
        line: line(id, { scriptMs, drawMs, frameMs, frames: frame, recorded: total, drifted, states, checkpoints }),
      };
    },
    getList (name) {
      const ctx = window.__replayContext, runtime = ctx.runtime;
      if (ctx.kind === 'tw') {
        for (const t of runtime.targets) for (const v of Object.values(t.variables)) {
          if (v.type === 'list' && v.name === name && (t.isStage || t.isOriginal)) return v.value;
        }
      } else {
        for (const t of runtime.targets) {
          const l = (t.info.lists || []).find(x => x.name === name && t.isOriginal);
          if (l) return t.readListItems(l, 0, t.listLength(l));
        }
      }
      return null;
    },
  };
})();
