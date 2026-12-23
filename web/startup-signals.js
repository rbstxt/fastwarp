// SPDX-License-Identifier: GPL-3.0-only
//
// One-shot startup signals for optional work that must not compete with the page's own startup
// (`?perf=1` marks do not exist without `?perf`): `markUiWasmReady` fires once the UI's
// WebAssembly has been downloaded, compiled and instantiated, and `markFirstFrame` once the first
// egui frame has been presented. `whenUiWasmReady` / `whenFirstFrame` run immediately when the
// signal already fired and wait for it otherwise.

const fired = {wasm: false, frame: false};
const waiting = {wasm: [], frame: []};

const notify = key => {
    if (fired[key]) return;
    fired[key] = true;
    for (const run of waiting[key].splice(0)) {
        try {
            run();
        } catch {
            // A listener must not keep the other listeners from running.
        }
    }
};

export const markUiWasmReady = () => notify('wasm');
export const markFirstFrame = () => notify('frame');

export const whenUiWasmReady = run => {
    if (fired.wasm) run();
    else waiting.wasm.push(run);
};

export const whenFirstFrame = run => {
    if (fired.frame) run();
    else waiting.frame.push(run);
};
