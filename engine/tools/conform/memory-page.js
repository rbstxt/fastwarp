// In-page half of tools/conform/memory.mjs: drives a recorded play on the player pages of both
// engines and reports what each holds (decoded pictures, silhouettes, textures, sounds, wasm).
// Numbers only; nothing of a project leaves the machine.
//
// usage (from memory.mjs): loaded as a script on web/index.html and tools/ref/index.html.
(() => {
  const realNow = performance.now.bind(performance);
  const DRAG_HOLD_MS = 400, DRAG_DISTANCE = 3;

  const silBytes = sil => {
    if (!sil) return 0;
    let n = 0;
    const color = sil._colorData;
    if (color) n += color.byteLength || color.length || 0;
    for (const o of [...(sil._outlines || []), ...(sil._colored || [])]) {
      if (!o) continue;
      n += o.words ? o.words.byteLength : 0;
      if (o.exact && o.exact.words) n += o.exact.words.byteLength;
    }
    return n;
  };

  // ---- FastWarp's player page (web/index.html, not headless) --------------------------------

  const driveBW = recording => {
    const player = ref.player, runtime = player.runtime, input = runtime.input;
    const mouse = {press: null, target: null, start: null, sprite: null};
    const pointer = (x, y) => input.mouseCanvas(x + runtime.stageWidth / 2, runtime.stageHeight / 2 - y);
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
      Object.assign(mouse, {target, start: {x, y}, sprite: {x: target.x, y: target.y}});
    };
    const click = (x, y, down) => {
      if (!inStage(x, y)) return;
      const target = pick(x, y);
      if (!target) return;
      if (down ? !target.draggable : target.draggable) runtime.startHats('click', null, target);
    };
    const apply = event => {
      switch (event.type) {
        case 'greenFlag': return runtime.greenFlag();
        case 'stop': return runtime.stopAll();
        case 'turbo': return;
        case 'key': return input.key(event.key, event.down);
        case 'wheel': return input.wheel(event.dy);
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
              mouse.press = {x: event.x, y: event.y, frame: state.frame};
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
    const state = {on: false, frame: 0, next: 0, recording, apply};
    state.mouseHold = () => {
      const holdFrames = Math.ceil(DRAG_HOLD_MS / (1000 / (recording.framerate || 30)));
      if (mouse.press && mouse.target === null && state.frame - mouse.press.frame >= holdFrames) {
        startDrag(mouse.press.x, mouse.press.y);
        mouse.press = null;
      }
    };
    pointer(0, 0);
    const recFps = recording.framerate || 30;
    const origStep = runtime.step.bind(runtime);
    runtime.step = function (...args) {
      if (state.on) {
        // Inputs happen at the times they were recorded, whatever rate the player runs at.
        const time = (realNow() - state.t0) * recFps / 1000;
        while (state.next < recording.inputs.length && recording.inputs[state.next].frame <= time) {
          const ev = recording.inputs[state.next++];
          if (!(state.next === 1 && ev.type === 'greenFlag')) apply(ev);
        }
        state.mouseHold();
        state.frame++;
      }
      return origStep(...args);
    };
    window.__memBW = state;
    return true;
  };

  const snapshotBW = gl => {
    const runtime = ref.player.runtime, renderer = runtime.renderer, store = renderer.costumes;
    let pictures = 0, pictureBytes = 0, silhouetteBytes = 0, textBytes = 0;
    for (const c of store.costumes) {
      if (!c) continue;
      if (c.type === 'svg' && c.sourceSize) textBytes += c.sourceSize * 2;
      const s = c.source;
      if (c.imageLoaded && s) {
        const w = s.naturalWidth || s.videoWidth || s.width || 0;
        const h = s.naturalHeight || s.videoHeight || s.height || 0;
        if (w && h) { pictures++; pictureBytes += w * h * 4; }
      }
      silhouetteBytes += silBytes(c.silhouette);
      if (c.early && c.early.silhouette) silhouetteBytes += silBytes(c.early.silhouette);
    }
    let sounds = 0, soundBytes = 0;
    const seen = new Set();
    const audio = ref.player.audio;
    if (audio) {
      for (const sound of audio.sounds.values()) {
        const b = sound && sound.buffer;
        if (b && typeof b.length === 'number' && typeof b.numberOfChannels === 'number' && !seen.has(b)) {
          seen.add(b); sounds++; soundBytes += b.length * b.numberOfChannels * 4;
        }
      }
    }
    const memory = runtime.rt && runtime.rt.memory;
    let wasmInfo = null;
    if (memory) {
      // The string chunks and counters of rt.blood, read straight from its control block (CTRL 1024).
      const dv = new DataView(memory.buffer), CTRL = 1024;
      const u32 = off => dv.getUint32(CTRL + off, true);
      const u64 = off => Number(dv.getBigUint64(CTRL + off, true));
      const walk = head => {
        let count = 0, bytes = 0;
        const sizes = [], seen = new Set();
        while (head && !seen.has(head) && count < 1e6) {
          seen.add(head);
          const size = dv.getUint32(head + 4, true);
          bytes += size;
          sizes.push(size);
          count++;
          head = dv.getUint32(head, true);
        }
        sizes.sort((a, b) => b - a);
        return {count, bytes, sizes: sizes.slice(0, 12)};
      };
      const largeFree = () => {
        let h = u32(68), count = 0, bytes = 0;
        const sizes = [];
        while (h && count < 1e5) {
          const size = dv.getUint32(h + 12, true);
          bytes += size;
          sizes.push(size);
          count++;
          h = dv.getUint32(h + 8, true);
        }
        sizes.sort((a, b) => b - a);
        return {count, bytes, sizes: sizes.slice(0, 12)};
      };
      const lists = (() => {
        let node = u32(64), count = 0, capBytes = 0, lenBytes = 0;
        const caps = [];
        const seen = new Set();
        while (node && !seen.has(node) && count < 1e5) {
          seen.add(node);
          const l = dv.getUint32(node + 4, true);
          if (l) {
            const len = dv.getUint32(l + 4, true), cap = dv.getUint32(l + 8, true);
            count++;
            capBytes += cap * 8;
            lenBytes += len * 8;
            caps.push(cap);
          }
          node = dv.getUint32(node, true);
        }
        caps.sort((a, b) => b - a);
        return {count, capBytes, lenBytes, caps: caps.slice(0, 12)};
      })();
      wasmInfo = {
        chunks: walk(u32(72)), free: walk(u32(76)), largeFree: largeFree(), lists,
        allocated: u64(96), threshold: u64(104), bump: u32(16), end: u32(80),
        space: u32(12), pages: u32(84), large: u32(68), largeEnd: u32(116)
      };
    }
    return {
      wasmBytes: memory ? memory.buffer.byteLength : 0,
      wasmInfo,
      heapBytes: 0,
      pictures: {count: pictures, bytes: pictureBytes},
      silhouettes: silhouetteBytes,
      textBytes,
      encodedBytes: 0,
      textures: gl || null,
      sounds: {count: sounds, bytes: soundBytes},
      atlasBytes: store.bytes || 0,
      canvasInfo: {
        canvas: [renderer.canvas.width, renderer.canvas.height, renderer.canvas.clientWidth, renderer.canvas.clientHeight],
        viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
        stage: [runtime.stageWidth, runtime.stageHeight], pen: [renderer.penWidth, renderer.penHeight],
        hq: !!renderer.hq, quality: renderer.penQuality
      },
      scriptErrors: runtime.errors ? runtime.errors.length : 0,
      unsupported: runtime.info.unsupported ? runtime.info.unsupported.length : 0,
      lists: wasmInfo ? wasmInfo.lists : null,
      wasmPeaks: Object.assign({}, peaks),
      workBytes: (store.canvas ? store.canvas.width * store.canvas.height * 4 : 0) +
        (store.atlasCanvas ? store.atlasCanvas.width * store.atlasCanvas.height * 4 : 0) +
        (store.copyCanvas ? store.copyCanvas.width * store.copyCanvas.height * 4 : 0) +
        (store.keyhole ? store.keyhole.canvas.width * store.keyhole.canvas.height * 4 : 0),
      frames: window.__memBW ? window.__memBW.frame : 0
    };
  };

  // ---- TurboWarp's reference player (tools/ref/index.html) ----------------------------------

  const driveTW = recording => {
    const vm = ref.vm, runtime = vm.runtime, renderer = runtime.renderer;
    const client = (x, y) => ({x: x + runtime.stageWidth / 2, y: runtime.stageHeight / 2 - y});
    const mouse = {press: null, dragId: null, start: null, sprite: null};
    const startDrag = (x, y) => {
      const c = client(x, y);
      const drawable = renderer.pick(c.x, c.y);
      if (drawable === -1 || drawable === false) return;
      const targetId = vm.getTargetIdForDrawableId(drawable);
      const target = targetId && runtime.getTargetById(targetId);
      if (!target || !target.draggable) return;
      target.goToFront();
      Object.assign(mouse, {dragId: targetId, start: {x, y}, sprite: {x: target.x, y: target.y}});
      vm.startDrag(targetId);
    };
    const apply = input => {
      switch (input.type) {
        case 'greenFlag': return vm.greenFlag();
        case 'stop': return vm.stopAll();
        case 'turbo': return;
        case 'key':
          return vm.postIOData('keyboard', {key: input.key, keyCode: input.keyCode, isDown: input.down});
        case 'wheel': return vm.postIOData('mouseWheel', {deltaX: input.dx, deltaY: input.dy});
        case 'answer': return runtime.emit('ANSWER', input.text);
        case 'variable': {
          const target = input.target === null
            ? runtime.getTargetForStage()
            : runtime.getSpriteTargetByName(input.target);
          if (target && target.variables[input.id]) vm.setVariableValue(target.id, input.id, input.value);
          return;
        }
        case 'mouse': {
          const data = {...client(input.x, input.y), canvasWidth: runtime.stageWidth, canvasHeight: runtime.stageHeight};
          if (!('down' in input)) {
            if (mouse.press && mouse.dragId === null) {
              if (Math.hypot(input.x - mouse.press.x, input.y - mouse.press.y) > DRAG_DISTANCE) {
                startDrag(input.x, input.y);
                mouse.press = null;
              }
            } else if (mouse.dragId !== null) {
              vm.postSpriteInfo({x: input.x - mouse.start.x + mouse.sprite.x, y: input.y - mouse.start.y + mouse.sprite.y, force: true});
            }
            return vm.postIOData('mouse', data);
          }
          data.isDown = input.down;
          data.button = input.button;
          if (input.down) {
            if (input.button === 0 || input.button === undefined) mouse.press = {x: input.x, y: input.y, frame: state.frame};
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
    const interval = 1000 / (recording.framerate || 30);
    const state = {on: false, frame: 0, next: 0, timer: 0, recording, apply};
    state.mouseHold = () => {
      const holdFrames = Math.ceil(DRAG_HOLD_MS / interval);
      if (mouse.press && mouse.dragId === null && state.frame - mouse.press.frame >= holdFrames) {
        startDrag(mouse.press.x, mouse.press.y);
        mouse.press = null;
      }
    };
    vm.postIOData('mouse', {...client(0, 0), canvasWidth: runtime.stageWidth, canvasHeight: runtime.stageHeight});
    const recFps = recording.framerate || 30;
    state.tick = () => {
      const started = realNow();
      const time = (started - state.t0) * recFps / 1000;
      while (state.next < recording.inputs.length && recording.inputs[state.next].frame <= time) {
        const ev = recording.inputs[state.next++];
        if (!(state.next === 1 && ev.type === 'greenFlag')) apply(ev);
      }
      state.mouseHold();
      runtime._step();
      state.frame++;
      // Like a player that waits for the GPU: never queue frames ahead of what is drawn.
      try { const gl = renderer.gl; if (gl) gl.finish(); } catch (_) { /* lost context */ }
      if (state.on) state.timer = setTimeout(state.tick, Math.max(0, 1000 / recFps - (realNow() - started)));
    };
    window.__memTW = state;
    return true;
  };

  const snapshotTW = gl => {
    const vm = ref.vm, runtime = vm.runtime, renderer = ref.render || runtime.renderer;
    let pictures = 0, pictureBytes = 0, silhouetteBytes = 0;
    for (const skin of renderer._allSkins || []) {
      if (!skin) continue;
      const img = skin._svgImage;
      if (img) {
        const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
        if (w && h) { pictures++; pictureBytes += w * h * 4; }
        const c = skin._canvas;
        if (c && c.width && c.height && skin._scaledMIPs && skin._scaledMIPs.length) pictureBytes += c.width * c.height * 4;
      } else if (skin._textureSize && skin._textureSize[0] && skin._textureSize[1]) {
        pictures++;
        pictureBytes += skin._textureSize[0] * skin._textureSize[1] * 4;
      }
      const sil = skin._silhouette;
      if (sil && sil._colorData) silhouetteBytes += sil._colorData.byteLength || sil._colorData.length || 0;
    }
    let sounds = 0, soundBytes = 0;
    const seen = new Set();
    const take = b => {
      if (!b || typeof b.length !== 'number' || typeof b.numberOfChannels !== 'number' || seen.has(b)) return;
      seen.add(b); sounds++; soundBytes += b.length * b.numberOfChannels * 4;
    };
    for (const t of runtime.targets) {
      const bank = t.sprite && t.sprite.soundBank;
      if (bank) for (const p of Object.values(bank.soundPlayers || {})) take(p && p.buffer);
    }
    if (runtime.audioEngine) for (const b of Object.values(runtime.audioEngine.audioBuffers || {})) take(b);
    let encodedBytes = 0;
    const sprites = new Set();
    for (const t of runtime.targets) {
      const sp = t.sprite;
      if (!sp || sprites.has(sp)) continue;
      sprites.add(sp);
      for (const c of sp.costumes || []) {
        const d = c.asset && c.asset.data;
        encodedBytes += typeof d === 'string' ? d.length * 2 : d && d.byteLength || 0;
      }
      for (const s of sp.sounds || []) {
        const d = s.asset && s.asset.data;
        encodedBytes += typeof d === 'string' ? d.length * 2 : d && d.byteLength || 0;
      }
    }
    let listCount = 0, listItems = 0;
    for (const t of runtime.targets) for (const v of Object.values(t.variables || {})) {
      if (v.type === 'list') { listCount++; listItems += v.value.length; }
    }
    return {
      wasmBytes: 0,
      canvasInfo: {
        canvas: [renderer.canvas.width, renderer.canvas.height, renderer.canvas.clientWidth, renderer.canvas.clientHeight],
        viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
        stage: [runtime.stageWidth, runtime.stageHeight]
      },
      heapBytes: 0,
      scriptErrors: (ref.errors || []).length,
      unsupported: 0,
      lists: {count: listCount, lenBytes: listItems * 8},
      pictures: {count: pictures, bytes: pictureBytes},
      silhouettes: silhouetteBytes,
      textBytes: 0,
      encodedBytes,
      textures: gl || null,
      sounds: {count: sounds, bytes: soundBytes},
      atlasBytes: 0,
      workBytes: 0,
      frames: window.__memTW ? window.__memTW.frame : 0
    };
  };

  const glSnapshot = () => {
    const st = window.__glMem;
    if (!st) return null;
    let bytes = 0;
    const sizes = new Map();
    for (const e of st.live.values()) {
      bytes += e.bytes;
      const key = `${e.w}x${e.h}`;
      sizes.set(key, (sizes.get(key) || 0) + 1);
    }
    const kinds = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `${k}:${n}`).join(' ');
    return {count: st.live.size, bytes, created: st.created, deleted: st.deleted, peak: st.peak, programs: st.programs, buffers: st.buffers, kinds};
  };

  // The longest the runtime's free chunk lists get while a project plays (read from its control block).
  const peaks = {freeChunks: 0, freeChunkBytes: 0, chunks: 0, chunkBytes: 0, largeFree: 0, largeFreeBytes: 0};
  const samplePeaks = () => {
    const runtime = ref.player && ref.player.runtime;
    const memory = runtime && runtime.rt && runtime.rt.memory;
    if (!memory) return;
    const dv = new DataView(memory.buffer), CTRL = 1024;
    const walk = (head, field, bytesField) => {
      let n = 0, b = 0;
      const seen = new Set();
      while (head && !seen.has(head) && n < 1e6) {
        seen.add(head);
        b += dv.getUint32(head + 4, true);
        n++;
        head = dv.getUint32(head, true);
      }
      if (n > peaks[field]) peaks[field] = n;
      if (b > peaks[bytesField]) peaks[bytesField] = b;
    };
    walk(dv.getUint32(CTRL + 72, true), 'chunks', 'chunkBytes');
    walk(dv.getUint32(CTRL + 76, true), 'freeChunks', 'freeChunkBytes');
    let h = dv.getUint32(CTRL + 68, true), count = 0, bytes = 0;
    const seen = new Set();
    while (h && !seen.has(h) && count < 1e5) {
      seen.add(h);
      bytes += dv.getUint32(h + 12, true);
      count++;
      h = dv.getUint32(h + 8, true);
    }
    if (count > peaks.largeFree) peaks.largeFree = count;
    if (bytes > peaks.largeFreeBytes) peaks.largeFreeBytes = bytes;
  };
  let sampler = 0;
  const startSampling = () => {
    if (!sampler) sampler = setInterval(samplePeaks, 100);
  };
  const stopSampling = () => {
    if (sampler) clearInterval(sampler);
    sampler = 0;
    samplePeaks();
  };

  window.MemoryBench = {
    async settleBW (timeoutMs = 30000) {
      const until = realNow() + timeoutMs;
      const renderer = ref.player && ref.player.renderer;
      if (!renderer) return false;
      while (realNow() < until) {
        const {costumes} = renderer;
        const audio = ref.player.audio;
        const decoding = audio && [...audio.sounds.values()].some(sound => sound.pending);
        if (!decoding && costumes && !costumes.closed.size && !costumes.unready.size) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return false;
    },
    async settleTW (timeoutMs = 30000) {
      const renderer = ref.render;
      const pending = skin => skin && skin._svgImage && !skin._svgImageLoaded && skin.size[0] > 0 && skin.size[1] > 0;
      for (const until = realNow() + timeoutMs; realNow() < until;) {
        const waiting = (renderer._allSkins || []).filter(pending);
        if (!waiting.length) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
        if (waiting.every(skin => skin._svgImage.complete && pending(skin))) return true;
      }
      return false;
    },
    driveBW,
    driveTW,
    startBW () {
      const s = window.__memBW;
      s.next = 0;
      s.frame = 0;
      s.t0 = realNow();
      s.on = true;
      startSampling();
    },
    stopBW () {
      const s = window.__memBW;
      if (!s) return 0;
      s.on = false;
      stopSampling();
      return s.frame;
    },
    startTW () {
      const s = window.__memTW;
      s.next = 0;
      s.frame = 0;
      s.t0 = realNow();
      s.on = true;
      startSampling();
      ref.vm.greenFlag();
      s.timer = setTimeout(s.tick, 0);
    },
    stopTW () {
      const s = window.__memTW;
      if (!s) return 0;
      s.on = false;
      clearTimeout(s.timer);
      s.timer = 0;
      stopSampling();
      return s.frame;
    },
    finish () {
      try {
        const canvas = document.querySelector('canvas');
        const gl = canvas && canvas.getContext('webgl2');
        if (gl) gl.finish();
      } catch (_) { /* a lost context has nothing to wait for */ }
    },
    snapshot (engine) {
      const gl = glSnapshot();
      return engine === 'bw' ? snapshotBW(gl) : snapshotTW(gl);
    }
  };
})();
