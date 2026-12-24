import init, {
    a11y_activate,
    a11y_dismiss,
    a11y_key,
    a11y_slider,
    install_packager_locale,
    packager_debug_state,
    packager_event,
    restart_packager,
    start_packager,
} from './pkg/rw_packager_page.js';
import {installA11yMirror} from './a11y-mirror.js';
import wasmUrl from './pkg/rw_packager_page_bg.wasm';
import wasmGzUrl from './pkg/rw_packager_page_bg.wasm.gz';
import {probeEnvironment, showBrowserModal, showCrashMessage} from './env-support.js';
import {registerServiceWorker, scheduleServiceWorkerWarm} from './service-worker.js';
import {installDragReleaseGuards, installKeyboardGuards} from './ui-input-guards.js';
import {loadWasmStreaming, mark, measure} from './wasm-startup.js';

// The static HTML skeleton covers the empty canvas until egui's first pass is presented.
const hideSkeleton = () => {
    document.getElementById('rustwarp-packager-skeleton')?.remove();
};
window.__rustwarpPackagerFirstPass = () => {
    hideSkeleton();
    mark('packager-first-frame');
};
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
    document.title = 'FastWarp Packager';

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
            await restart_packager(canvas.id);
        } catch (error) {
            showError(error);
        } finally {
            restarting = false;
        }
    });

    await wasmReady;
    mark('packager-ui-start');
    // The host side owns the export machinery; the entry hands it the event sink.
    const {connectPackager} = await import('./packager/host.js');
    window.__packagerEvents = [];
    connectPackager({
        event: json => {
            window.__packagerEvents.push(json.slice(0, 160));
            return packager_event(json);
        },
    });
    // Kept for the locale packs the page requests on demand from /static/i18n/packager/.
    window.fastwarpInstallPackagerLocale = install_packager_locale;
    window.fastwarpPackagerDebug = () => packager_debug_state();
    await start_packager(canvas.id);
    window.__fastwarpPackagerReady = true;
    mark('packager-ui-ready');
    measure('packager-ui-init', 'packager-ui-start', 'packager-ui-ready');
    scheduleServiceWorkerWarm();
}

main().catch(showError);
