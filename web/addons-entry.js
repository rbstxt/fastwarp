import init, {
    a11y_activate,
    a11y_dismiss,
    a11y_key,
    a11y_slider,
    has_locale_pack,
    install_addon_locale,
    install_locale_pack,
    restart_addons,
    start_addons,
} from './pkg/rw_addons_page.js';
import {installA11yMirror} from './a11y-mirror.js';
import wasmUrl from './pkg/rw_addons_page_bg.wasm';
import wasmGzUrl from './pkg/rw_addons_page_bg.wasm.gz';
import {probeEnvironment, showBrowserModal, showCrashMessage} from './env-support.js';
import {registerServiceWorker, scheduleServiceWorkerWarm} from './service-worker.js';
import {installDragReleaseGuards, installKeyboardGuards} from './ui-input-guards.js';
import {loadWasmStreaming, mark, measure} from './wasm-startup.js';
import css from './style.css?raw';

// The static HTML skeleton covers the empty canvas until egui's first pass is ready to
// present. `AddonsPageApp` calls this at the end of that pass, so the browser swaps the
// skeleton for the real settings page in one frame without a blank flash.
const hideSkeleton = () => {
    document.getElementById('rustwarp-addons-skeleton')?.remove();
};
window.__rustwarpAddonsFirstPass = () => {
    hideSkeleton();
    mark('addons-first-frame');
};
// If startup stalls or fails before the first pass, do not leave the skeleton up forever.
setTimeout(hideSkeleton, 15000);

const showError = error => {
    hideSkeleton();
    showCrashMessage(error?.stack || error?.message || String(error));
};
window.rustwarpShowCrash = (...args) => {
    hideSkeleton();
    return showCrashMessage(...args);
};

async function main() {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = css;
    document.head.append(stylesheet);
    document.title = 'Addon Settings - FastWarp';

    const env = probeEnvironment();
    if (!env.ok) {
        hideSkeleton();
        showBrowserModal(env);
        return;
    }

    const wasmReady = loadWasmStreaming(init, wasmUrl, wasmGzUrl);
    registerServiceWorker();

    const canvas = document.getElementById('rustwarp-canvas');
    installKeyboardGuards(canvas, true);
    installDragReleaseGuards(canvas);
    installA11yMirror({
        activate: a11y_activate,
        key: a11y_key,
        slider: a11y_slider,
        dismiss: a11y_dismiss,
    });
    canvas.addEventListener('webglcontextlost', event => event.preventDefault());
    let restarting = false;
    canvas.addEventListener('webglcontextrestored', async () => {
        if (restarting) return;
        restarting = true;
        try {
            await restart_addons(canvas.id);
        } catch (error) {
            showError(error);
        } finally {
            restarting = false;
        }
    });

    await wasmReady;
    mark('addons-locale-pack-start');
    await window.rustwarpExternalAssets?.ensureInitialLocaleLoaded?.({
        has_locale_pack,
        install_addon_locale,
        install_locale_pack,
    });
    mark('addons-locale-pack-ready');
    measure('addons-locale-pack', 'addons-locale-pack-start', 'addons-locale-pack-ready');
    mark('addons-ui-start');
    await start_addons(canvas.id);
    mark('addons-ui-ready');
    measure('addons-ui-init', 'addons-ui-start', 'addons-ui-ready');
    scheduleServiceWorkerWarm();
}

main().catch(showError);
