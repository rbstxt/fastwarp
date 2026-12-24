// Temporary host for the FastWarp Packager page.
// The real export/runtime host will replace this file; until then it follows the
// `window.fastwarpPackager` contract closely enough to load one fixed project and return a
// fixed package result so the Rust page can be exercised in CI screenshots.

const APP_NAME = 'FastWarp Packager';

function defaultOptions() {
    return {
        turbo: false,
        interpolation: false,
        framerate: 30,
        highQualityPen: false,
        maxClones: 300,
        fencing: true,
        miscLimits: true,
        stageWidth: 480,
        stageHeight: 360,
        resizeMode: 'preserve-ratio',
        autoplay: false,
        username: 'player####',
        closeWhenStopped: false,
        projectId: '60917032',
        custom: {css: '', js: ''},
        appearance: {background: '#000000', foreground: '#ffffff', accent: '#ff4c4c'},
        loadingScreen: {progressBar: true, text: '', imageMode: 'normal', image: null},
        controls: {
            greenFlag: {enabled: false},
            stopAll: {enabled: false},
            fullscreen: {enabled: false},
            pause: {enabled: false},
        },
        monitors: {editableLists: false, variableColor: '#ff8c1a', listColor: '#fc662c'},
        compiler: {enabled: true, warpTimer: false},
        packagedRuntime: true,
        target: 'html',
        app: {
            icon: null,
            packageName: 'example-project',
            windowTitle: 'Example Project',
            windowMode: 'window',
            version: '1.0.0',
            escapeBehavior: 'unfullscreen-only',
            windowControls: 'default',
            backgroundThrottling: false,
        },
        chunks: {gamepad: false, pointerlock: false},
        cloudVariables: {
            mode: 'ws',
            cloudHost: 'wss://clouddata.turbowarp.org',
            custom: {'☁ score': 'ws'},
            specialCloudBehaviors: false,
            unsafeCloudBehaviors: false,
        },
        cursor: {type: 'auto', custom: null, center: {x: 0, y: 0}},
        steamworks: {appId: '480', onError: 'warning'},
        bakeExtensions: true,
        maxTextureDimension: 2048,
    };
}

const FIXED_PROJECT = {
    projectId: '60917032',
    uniqueId: '#60917032',
    title: 'Example Project',
    cloudVariables: ['☁ score'],
    storedConfig: false,
    usesSteamworks: false,
};

export function connectPackager({event}) {
    let token = 0;
    const emit = data => {
        try {
            event(JSON.stringify(data));
        } catch (error) {
            console.error('[FastWarp Packager] event failed', error);
        }
    };
    const later = (ms, fn) => {
        const mine = ++token;
        setTimeout(() => {
            if (mine === token) fn();
        }, ms);
    };
    const defaults = defaultOptions();
    const options = defaultOptions();
    const api = {
        load(kind, value) {
            const text = value == null ? '' : String(value);
            if (kind === 'id' && !/\d/.test(text)) {
                later(0, () => emit({type: 'error', message: 'Invalid project ID'}));
                return;
            }
            if (kind === 'url' && !/^https?:\/\//i.test(text)) {
                later(0, () => emit({type: 'error', message: 'Invalid URL'}));
                return;
            }
            const mine = ++token;
            emit({type: 'project-cleared'});
            emit({type: 'progress', visible: true, value: 0.35, text: 'Loading project data'});
            setTimeout(() => {
                if (mine !== token) return;
                emit({type: 'progress', visible: false, value: 0, text: ''});
                emit({
                    type: 'project',
                    ...FIXED_PROJECT,
                    title: kind === 'url' || kind === 'file' ? 'Example Project' : FIXED_PROJECT.title,
                    defaults,
                    options,
                });
            }, 40);
        },
        pickProject() {
            api.load('id', '60917032');
        },
        cancel() {
            token++;
            emit({type: 'progress', visible: false, value: 0, text: ''});
        },
        pack(_optionsJson) {
            emit({type: 'result-cleared'});
            emit({type: 'progress', visible: true, value: 0.5, text: 'Packaging project'});
            const mine = ++token;
            setTimeout(() => {
                if (mine !== token) return;
                emit({type: 'progress', visible: false, value: 0, text: ''});
                emit({type: 'result', filename: 'Example Project.html', size: 1234567});
            }, 60);
        },
        preview(_optionsJson) {
            emit({type: 'result-cleared'});
            const mine = ++token;
            setTimeout(() => {
                if (mine !== token) return;
                emit({type: 'result', filename: 'Example Project.html', size: 1234567});
            }, 30);
        },
        pickImage(slot) {
            emit({type: 'image', slot, name: null, width: 0, height: 0, png: ''});
        },
        clearImage(slot) {
            emit({type: 'image', slot, name: null, width: 0, height: 0, png: ''});
        },
        exportSettings(_optionsJson) {
            // Replaced by the real host.
        },
        importSettings() {
            // Replaced by the real host.
        },
        saveOptions(_optionsJson) {
            // Replaced by the real host.
        },
        downloadAgain() {
            // Replaced by the real host.
        },
        openUrl(url) {
            if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
                window.open(url, '_blank', 'noopener,noreferrer');
            }
        },
        confirm(message) {
            return window.confirm(String(message ?? ''));
        },
    };
    window.fastwarpPackager = api;
    document.title = APP_NAME;
    return api;
}

export default connectPackager;
