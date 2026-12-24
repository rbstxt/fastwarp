// SPDX-License-Identifier: GPL-3.0-only
//
// Regression tests for the startup loading policy:
// - web/index.html only preconnects to the hosts the current route fetches
//   (web/routing.js decides the route; the inline script mirrors it);
// - web/main.js may load the initial project while the Wasm is still loading,
//   except for the routes that change behaviour when that happens;
// - the content-hashed media webpack writes at the site root is cached as
//   immutable instead of inheriting the document's `no-cache`.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

import {resolveRoute} from '../routing.js';

const ROOT = new URL('../', import.meta.url);
const read = name => readFileSync(new URL(name, ROOT), 'utf8');

// wasm-startup.js reads location.search when it is evaluated; `?perf=1` is the
// only thing that needs browser APIs and is off for an empty search.
globalThis.location = {search: '', href: 'https://fastwarp.test/'};
const {canLoadProjectEarly, loadWasmStreaming} = await import('../wasm-startup.js');

function routeFor(pathname, search = '', hash = '') {
    const route = resolveRoute({pathname, search, hash, protocol: 'https:'});
    // Same shape as parseRouteFromLocation() in web/projects.js.
    return {
        embedded: route.embedded,
        playerOnly: route.playerOnly,
        fullscreen: route.fullscreen,
        projectId: route.projectId,
    };
}

test('early project loading is used for the English built-in project and remote routes', () => {
    const params = search => new URLSearchParams(search);
    const editor = routeFor('/editor');
    const home = routeFor('/');
    const remotePlayer = routeFor('/60917032');
    const remoteEditor = routeFor('/60917032/editor');
    const hashPlayer = routeFor('/', '', '#60917032');

    // English built-in project: starts before the Wasm is ready.
    assert.equal(canLoadProjectEarly(editor, params(''), 'en'), true);
    // Homepage/player documents also show the built-in project: no longer
    // serialized after `start()`.
    assert.equal(canLoadProjectEarly(home, params(''), 'en'), true);
    assert.equal(canLoadProjectEarly(routeFor('/player'), params(''), 'en'), true);

    // A localized built-in project is named through the locale that `start()`
    // initializes, so it keeps its original order after `start()`. A missing
    // external-assets script is not English either.
    assert.equal(canLoadProjectEarly(editor, params(''), 'ja'), false);
    assert.equal(canLoadProjectEarly(home, params(''), 'ja'), false);
    assert.equal(canLoadProjectEarly(editor, params(''), undefined), false);

    // Remote projects (fetched by early-preload.js) and project_url do not need
    // localization to deserialize; they start immediately in any locale.
    for (const locale of ['en', 'ja', undefined]) {
        assert.equal(canLoadProjectEarly(remotePlayer, params(''), locale), true);
        assert.equal(canLoadProjectEarly(remoteEditor, params(''), locale), true);
        assert.equal(canLoadProjectEarly(hashPlayer, params(''), locale), true);
        assert.equal(canLoadProjectEarly(editor, params('?project_url=https%3A%2F%2Fexample.test%2Fp.sb3'), locale), true);
    }

    // An empty project_url is treated as absent by early-preload.js and host.js.
    assert.equal(canLoadProjectEarly(editor, params('?project_url='), 'ja'), false);
    assert.equal(canLoadProjectEarly(editor, params('?project_url='), 'en'), true);
});

test('early project loading keeps the original order where installation has side effects', () => {
    const params = search => new URLSearchParams(search);
    // Embed documents can auto-start the project the moment it is installed.
    assert.equal(canLoadProjectEarly(routeFor('/embed'), params(''), 'en'), false);
    assert.equal(canLoadProjectEarly(routeFor('/60917032/embed'), params(''), 'en'), false);
    assert.equal(canLoadProjectEarly(routeFor('/', '?embed'), params('?embed'), 'en'), false);
    // Fullscreen documents skip the provisional stage rect painted before the Wasm is ready.
    assert.equal(canLoadProjectEarly(routeFor('/fullscreen'), params(''), 'en'), false);
    assert.equal(canLoadProjectEarly(routeFor('/60917032/fullscreen'), params(''), 'en'), false);
    assert.equal(canLoadProjectEarly(routeFor('/', '?fullscreen'), params('?fullscreen'), 'en'), false);
    // Pixel tests drive frames themselves and disable early-preload.js.
    assert.equal(canLoadProjectEarly(routeFor('/editor'), params('?pixeltest=1'), 'en'), false);
    assert.equal(canLoadProjectEarly(routeFor('/60917032'), params('?pixeltest=1'), 'en'), false);
});

const html = read('index.html');
const preconnectMatch = /<script data-rustwarp-preconnect>([\s\S]*?)<\/script>/.exec(html);
assert.ok(preconnectMatch, 'web/index.html must contain the inline preconnect script');

function preconnectHosts(url) {
    const parsed = new URL(url, 'https://fastwarp.test');
    const links = [];
    vm.runInNewContext(preconnectMatch[1], {
        location: {
            pathname: parsed.pathname,
            search: parsed.search,
            hash: parsed.hash,
            href: parsed.href,
            origin: parsed.origin,
        },
        URL,
        URLSearchParams,
        document: {
            createElement: tag => ({tag}),
            head: {appendChild: link => links.push(link)},
        },
    }, {filename: 'web/index.html preconnect'});
    for (const link of links) {
        assert.equal(link.rel, 'preconnect');
        assert.equal(link.crossOrigin, '');
    }
    return links.map(link => link.href);
}

test('player documents skip the idle costume font preload', () => {
    // Only the editor can open the Costumes tab; player routes must not fetch the
    // costume TTFs 2.5 s after startup (same condition as the route parser).
    const main = read('main.js');
    assert.match(main, /const playerRoute = parseRouteFromLocation\(\);/);
    assert.match(main, /if \(!eagerPaintFonts && !playerRoute\.playerOnly\) schedulePaintFonts\(\);/);
    const routeFor = (pathname, search = '') => resolveRoute({pathname, search, hash: '', protocol: 'https:'});
    assert.equal(routeFor('/').playerOnly, true);
    assert.equal(routeFor('/60917032').playerOnly, true);
    assert.equal(routeFor('/embed').playerOnly, true);
    assert.equal(routeFor('/fullscreen').playerOnly, true);
    assert.equal(routeFor('/editor').playerOnly, false);
    assert.equal(routeFor('/60917032/editor').playerOnly, false);
});

test('preconnect only targets hosts the route fetches', () => {
    const projects = 'https://projects.scratch.mit.edu';
    const assets = 'https://assets.scratch.mit.edu';
    const trampoline = 'https://trampoline.turbowarp.org';

    // The default editor, embed and fullscreen documents fetch nothing remote.
    for (const url of [
        '/editor', '/editor/', '/editor.html', '/?fullscreen', '/?embed', '/fullscreen', '/embed',
        '/fullscreen.html', '/embed.html', '/addons', '/addons.html', '/104/addons', '/addons#104',
    ]) {
        assert.deepEqual(preconnectHosts(url), [], url);
    }

    // Homepage and player documents without an id fetch the featured studio.
    for (const url of ['/', '/?player', '/player', '/index.html', '/foo', '/?fullscreen=0', '/?embed=0']) {
        assert.deepEqual(preconnectHosts(url), [trampoline], url);
    }

    // Project routes fetch metadata, project JSON and assets.
    for (const url of [
        '/104', '/104/', '/104/editor', '/104/player', '/104/fullscreen', '/104/embed',
        '/#104', '/editor#104', '/104/foo',
    ]) {
        assert.deepEqual(preconnectHosts(url), [projects, assets, trampoline], url);
    }

    // project_url replaces the Scratch project fetch; its own host is connected.
    assert.deepEqual(
        preconnectHosts('/editor?project_url=https%3A%2F%2Fexample.test%2Fp.sb3'),
        [assets, 'https://example.test'],
    );
    assert.deepEqual(
        preconnectHosts('/?embed&project_url=example.test%2Fp.sb3'),
        [assets, 'https://example.test'],
    );
    assert.deepEqual(
        preconnectHosts('/editor?project_url=data%3Aapplication%2Fjson%2C%7B%7D'),
        [assets],
    );
    // A same-origin project_url gains no second origin (projects.js only adds
    // https:// to values without a scheme, so the absolute form is the real one).
    assert.deepEqual(
        preconnectHosts('/editor?project_url=https%3A%2F%2Ffastwarp.test%2Fprojects%2Fdemo.sb3'),
        [assets],
    );
});

test('preconnect routes agree with resolveRoute for every router mode', () => {
    const projects = 'https://projects.scratch.mit.edu';
    const assets = 'https://assets.scratch.mit.edu';
    const trampoline = 'https://trampoline.turbowarp.org';
    const cases = [
        ['/', '?player'], ['/', '?fullscreen'], ['/', '?embed'],
        ['/', '?embed=0'], ['/', '?fullscreen=0'],
        ['/editor', ''], ['/player', ''], ['/fullscreen', ''], ['/embed', ''], ['/addons', ''],
        ['/editor.html', ''], ['/player.html', ''], ['/fullscreen.html', ''], ['/embed.html', ''],
        ['/index.html', ''], ['/addons.html', ''], ['/foo', ''], ['/foo/bar', ''],
        ['/104', ''], ['/104/editor', ''], ['/104/fullscreen', ''], ['/104/embed', ''],
        ['/104/foo', ''], ['/104/addons', ''],
        ['/104/editor', '?project_url=https%3A%2F%2Fexample.test%2Fp.sb3'],
    ];
    for (const [pathname, search] of cases) {
        const route = resolveRoute({pathname, search, hash: '', protocol: 'https:'});
        let expected = [];
        if (route.mode === 'addons') expected = [];
        else if (search.includes('project_url')) expected = [assets, 'https://example.test'];
        else if (route.projectId) expected = [projects, assets, trampoline];
        else if (route.mode === 'player') expected = [trampoline];
        assert.deepEqual(preconnectHosts(pathname + search), expected, pathname + search);
    }
});

function headerRules(source) {
    const rules = new Map();
    let current = null;
    for (const line of source.split(/\r?\n/)) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        if (!/^\s/.test(line)) {
            current = [];
            rules.set(line.trim(), current);
        } else if (current) {
            current.push(line.trim());
        }
    }
    return rules;
}

test('content-hashed root media and worker bundles are cached as immutable', () => {
    const rules = headerRules(read('_headers'));
    for (const pattern of [
        '/*.mp3', '/*.wav', '/*.gif', '/*.svg', '/*.png',
        '/iframe-extension-worker.*.js', '/js/extension-worker/*',
        '/render-fonts.*.js', '/list-import.*.js',
    ]) {
        const headers = rules.get(pattern);
        assert.ok(headers, `web/_headers must have a rule for ${pattern}`);
        assert.ok(headers.includes('! Cache-Control'), `${pattern} must detach the default no-cache`);
        assert.ok(
            headers.includes('Cache-Control: public, max-age=31536000, immutable'),
            `${pattern} must be immutable`,
        );
    }
    // The unhashed `/images/*` rule must stay after the extension rules so it
    // still wins for `/images/192.png` and friends.
    const patterns = [...rules.keys()];
    assert.ok(patterns.indexOf('/images/*') > patterns.indexOf('/*.png'));
    // Behaviour checks for the existing rules this change relies on.
    assert.ok(rules.get('/*').includes('Cache-Control: no-cache'));
    assert.ok(rules.get('/images/*').includes('Cache-Control: public, max-age=86400'));
    assert.ok(rules.get('/*.wasm').includes('Content-Type: application/wasm'));
});


const recoveryMatch = /<script data-rustwarp-startup-recovery>([\s\S]*?)<\/script>/.exec(html);
assert.ok(recoveryMatch, 'web/index.html must contain the startup recovery script');

function runStartupRecovery() {
    const windowListeners = new Map();
    const documentListeners = new Map();
    const timers = [];
    const byId = new Map();
    const inserted = [];
    let nextTimer = 1;
    const listen = (map, type, fn) => {
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(fn);
    };
    const makeElement = tag => ({
        tag,
        style: {},
        listeners: new Map(),
        setAttribute(name, value) { this[name] = value; },
        addEventListener(type, fn) { listen(this.listeners, type, fn); },
        remove() { byId.delete(this.id); },
    });
    const splash = {
        appendChild(element) {
            byId.set(element.id, element);
        },
    };
    byId.set('rustwarp-splash', splash);
    const context = {
        URL,
        Number,
        JSON,
        setTimeout(fn, ms) {
            const timer = {fn, ms, id: nextTimer++};
            timers.push(timer);
            return timer.id;
        },
        location: {href: 'https://fastwarp.test/editor'},
        document: {
            getElementById: id => byId.get(id) || null,
            createElement: makeElement,
            querySelectorAll: () => [],
            head: {appendChild: element => inserted.push(element)},
            addEventListener(type, fn) { listen(documentListeners, type, fn); },
        },
        addEventListener(type, fn) { listen(windowListeners, type, fn); },
    };
    context.window = context;
    vm.runInNewContext(recoveryMatch[1], context, {filename: 'web/index.html startup recovery'});
    return {
        context,
        timers,
        inserted,
        emitWindow(type, event) {
            for (const fn of windowListeners.get(type) || []) fn(event);
        },
        emitDocument(type, event) {
            for (const fn of documentListeners.get(type) || []) fn(event);
        },
        runTimer(index = 0) {
            const [timer] = timers.splice(index, 1);
            timer?.fn();
        },
    };
}

test('startup recovery retries only the critical entry script with a fresh cache key', () => {
    const harness = runStartupRecovery();
    assert.equal(typeof harness.context.__rustwarpReloadForStartup, 'function', 'wasm recovery must be able to replace a stale shell');
    harness.emitWindow('error', {
        target: {tagName: 'SCRIPT', src: 'https://fastwarp.test/external-assets.abcdef1234567890.js'},
    });
    harness.emitDocument('DOMContentLoaded');
    harness.runTimer();
    assert.equal(harness.timers.length, 0, 'non-critical bundles must not retry the page');
    assert.equal(harness.inserted.length, 0);

    harness.emitWindow('error', {
        target: {tagName: 'SCRIPT', src: 'https://fastwarp.test/main.abcdef1234567890.js'},
    });
    assert.equal(harness.timers.length, 1);
    assert.equal(harness.timers[0].ms, 2000);
    assert.equal(harness.inserted.length, 0);
    harness.runTimer();
    assert.equal(harness.inserted.length, 1);
    const retryUrl = new URL(harness.inserted[0].src);
    assert.match(retryUrl.pathname, /^\/fastwarp-asset-retry\/.+-1\/main\.abcdef1234567890\.js$/);
    assert.equal(retryUrl.search, '');
});

test('startup recovery keeps the retry count when a cache-busted retry fails', () => {
    const harness = runStartupRecovery();
    harness.emitWindow('error', {
        target: {tagName: 'SCRIPT', src: 'https://fastwarp.test/main.abcdef1234567890.js'},
    });
    harness.emitDocument('DOMContentLoaded');
    harness.runTimer();
    harness.runTimer();
    assert.equal(harness.inserted.length, 1);

    harness.emitWindow('error', {
        target: {tagName: 'SCRIPT', src: harness.inserted[0].src},
    });
    assert.equal(harness.timers.length, 1);
    assert.equal(harness.timers[0].ms, 4000);
    harness.runTimer();
    assert.equal(harness.inserted.length, 2);
    assert.match(new URL(harness.inserted[1].src).pathname, /^\/fastwarp-asset-retry\/.+-2\/main\.abcdef1234567890\.js$/);
});

test('startup recovery reloads the page once when the page itself is out of date', () => {
    const stored = new Map();
    const reloads = [];
    const fail = () => {
        const harness = runStartupRecovery();
        harness.context.sessionStorage = {
            getItem: key => stored.get(key) ?? null,
            setItem: (key, value) => stored.set(key, value),
        };
        harness.context.location.replace = url => { reloads.push(String(url)); };
        harness.emitWindow('error', {
            target: {tagName: 'SCRIPT', src: 'https://fastwarp.test/main.abcdef1234567890.js'},
        });
        harness.emitDocument('DOMContentLoaded');
        harness.runTimer();
        harness.runTimer();
        harness.emitWindow('error', {target: {tagName: 'SCRIPT', src: harness.inserted[0].src}});
        return harness;
    };
    assert.equal(fail().timers.length, 0, 'nothing else is tried while the page reloads');
    assert.equal(reloads.length, 1);
    assert.match(new URL(reloads[0]).searchParams.get('fastwarp-shell-refresh') || '', /.+/, 'the recovery reload must bypass a fresh cached shell');
    assert.equal(fail().timers[0].ms, 4000, 'the reloaded page goes on retrying');
    assert.equal(reloads.length, 1, 'a page must not reload over and over');
});

test('startup recovery uses DOMContentLoaded as a fallback without retrying a started app', () => {
    const started = runStartupRecovery();
    let replaced = null;
    started.context.location.href = 'https://fastwarp.test/editor?fastwarp-shell-refresh=run-1&lang=ja#60917032';
    started.context.history = {replaceState: (_first, _second, url) => { replaced = String(url); }};
    started.context.rustwarpShowCrash = () => {};
    started.emitDocument('DOMContentLoaded');
    assert.equal(started.timers.length, 1);
    started.runTimer();
    assert.equal(started.timers.length, 0);
    assert.equal(started.inserted.length, 0);
    assert.equal(replaced, 'https://fastwarp.test/editor?lang=ja#60917032', 'a successful start must not keep bypassing the shell cache');

    const missing = runStartupRecovery();
    missing.context.document.querySelectorAll = () => [
        {src: 'https://fastwarp.test/main.abcdef1234567890.js'},
    ];
    missing.emitDocument('DOMContentLoaded');
    assert.equal(missing.timers.length, 1);
    assert.equal(missing.timers[0].ms, 0);
    missing.runTimer();
    assert.equal(missing.timers.length, 1);
    assert.equal(missing.timers[0].ms, 2000);
    missing.runTimer();
    assert.equal(missing.inserted.length, 1);
});

test('asset router returns an uncached 404 for missing asset paths and delegates SPA routes', async t => {
    // Scratch says nothing about the project, so its page keeps the usual card (project-card.test.mjs).
    t.mock.method(globalThis, 'fetch', async () => new Response('{}', {status: 404}));
    const {default: worker} = await import('../../worker.js');
    const delegated = [];
    const env = {
        ASSETS: {
            async fetch(request) {
                delegated.push(new URL(request.url).pathname);
                return new Response('shell', {status: 200});
            },
        },
    };
    for (const path of [
        '/main.abcdef1234567890.js',
        '/rw_app_bg.abcdef1234567890.wasm',
        '/static/i18n/ja.rwi18n',
        '/blood/rt.abcdef1234567890.wasm',
    ]) {
        const response = await worker.fetch(new Request(`https://fastwarp.test${path}`), env);
        assert.equal(response.status, 404, path);
        assert.equal(response.headers.get('cache-control'), 'no-store', path);
    }
    assert.deepEqual(delegated, []);

    for (const path of ['/', '/editor', '/60917032/editor', '/unknown-route']) {
        const response = await worker.fetch(new Request(`https://fastwarp.test${path}`), env);
        assert.equal(response.status, 200, path);
    }
    assert.deepEqual(delegated, ['/', '/editor', '/60917032/editor', '/unknown-route']);

    const wrangler = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
    assert.match(wrangler, /"main"\s*:\s*"worker\.js"/);
    assert.match(wrangler, /"binding"\s*:\s*"ASSETS"/);
    assert.doesNotMatch(wrangler, /run_worker_first/, 'existing assets must keep asset-first routing');
});

test('asset retry proxy streams valid assets and rejects fallback documents', async () => {
    const {default: worker} = await import('../../worker.js');
    const requested = [];
    const validWasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]);
    let wasmReads = 0;
    const env = {
        ASSETS: {
            async fetch(request) {
                const url = new URL(request.url);
                requested.push(`${url.pathname}${url.search}`);
                if (url.pathname === '/main.abcdef1234567890.js') {
                    return new Response('console.log("valid bundle");', {
                        status: 200,
                        headers: {
                            'Content-Type': 'text/javascript',
                            'Cache-Control': 'public, max-age=31536000, immutable',
                        },
                    });
                }
                if (url.pathname === '/rw_app_bg.abcdef1234567890.wasm' && wasmReads++ === 0) {
                    return new Response(new ReadableStream({
                        start(controller) {
                            for (const byte of validWasm) controller.enqueue(new Uint8Array([byte]));
                            controller.close();
                        },
                    }), {
                        status: 200,
                        headers: {'Content-Type': 'application/wasm'},
                    });
                }
                return new Response('<!doctype html><html><body>shell</body></html>', {
                    status: 200,
                    headers: {'Content-Type': 'application/wasm'},
                });
            },
        },
    };

    const script = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/run-1/main.abcdef1234567890.js?ignored=1',
    ), env);
    assert.equal(script.status, 200);
    assert.equal(await script.text(), 'console.log("valid bundle");');
    assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const wasm = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/run-2/rw_app_bg.abcdef1234567890.wasm',
    ), env);
    assert.equal(wasm.status, 200);
    assert.deepEqual([...new Uint8Array(await wasm.arrayBuffer())], [...validWasm]);

    const fallback = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/run-3/rw_app_bg.abcdef1234567890.wasm',
    ), env);
    assert.equal(fallback.status, 404);
    assert.equal(fallback.headers.get('cache-control'), 'no-store');

    const invalid = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/run-4/static/i18n/ja.rwi18n',
    ), env);
    assert.equal(invalid.status, 404);
    assert.deepEqual(requested, [
        '/main.abcdef1234567890.js',
        '/rw_app_bg.abcdef1234567890.wasm',
        '/rw_app_bg.abcdef1234567890.wasm',
    ]);
});

test('asset retry proxy covers hashed media, fonts and gzipped Wasm', async () => {
    const {default: worker} = await import('../../worker.js');
    const requested = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const gzipWasm = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01]);
    const env = {
        ASSETS: {
            async fetch(request) {
                const url = new URL(request.url);
                requested.push(url.pathname);
                if (url.pathname === '/0123456789abcdef.png') {
                    return new Response(png, {status: 200, headers: {'Content-Type': 'image/png'}});
                }
                if (url.pathname === '/0123456789abcdef.svg') {
                    return new Response(svg, {status: 200, headers: {'Content-Type': 'image/svg+xml'}});
                }
                if (url.pathname === '/rw_app_bg.abcdef1234567890.wasm.gz') {
                    return new Response(gzipWasm, {
                        status: 200,
                        headers: {'Content-Type': 'application/octet-stream'},
                    });
                }
                if (url.pathname === '/blood/sans-serif.0123456789abcdef.woff2') {
                    return new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1]), {
                        status: 200,
                        headers: {'Content-Type': 'font/woff2'},
                    });
                }
                if (url.pathname === '/fedcba9876543210.png') {
                    // A fallback document must fail even under an image content type.
                    return new Response('<!doctype html><html><body>shell</body></html>', {
                        status: 200,
                        headers: {'Content-Type': 'image/png'},
                    });
                }
                if (url.pathname === '/aaaaaaaaaaaaaaaa.js') {
                    return new Response('', {status: 200, headers: {'Content-Type': 'text/javascript'}});
                }
                return new Response('Not found', {status: 404, headers: {'Content-Type': 'text/plain'}});
            },
        },
    };

    const pngResponse = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-1/0123456789abcdef.png',
    ), env);
    assert.equal(pngResponse.status, 200);
    assert.deepEqual([...new Uint8Array(await pngResponse.arrayBuffer())], [...png]);

    const svgResponse = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-2/0123456789abcdef.svg',
    ), env);
    assert.equal(svgResponse.status, 200);
    assert.equal(await svgResponse.text(), svg);

    const gzipResponse = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-3/rw_app_bg.abcdef1234567890.wasm.gz',
    ), env);
    assert.equal(gzipResponse.status, 200);
    assert.deepEqual([...new Uint8Array(await gzipResponse.arrayBuffer())], [...gzipWasm]);

    const nestedFont = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-nested/blood/sans-serif.0123456789abcdef.woff2',
    ), env);
    assert.equal(nestedFont.status, 200, 'nested content-hashed engine fonts use the same retry path');

    const htmlAsImage = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-4/fedcba9876543210.png',
    ), env);
    assert.equal(htmlAsImage.status, 404);
    assert.equal(htmlAsImage.headers.get('cache-control'), 'no-store');

    const emptyScript = await worker.fetch(new Request(
        'https://fastwarp.test/fastwarp-asset-retry/r-5/aaaaaaaaaaaaaaaa.js',
    ), env);
    assert.equal(emptyScript.status, 404);
    assert.equal(emptyScript.headers.get('cache-control'), 'no-store');

    assert.deepEqual(requested, [
        '/0123456789abcdef.png',
        '/0123456789abcdef.svg',
        '/rw_app_bg.abcdef1234567890.wasm.gz',
        '/blood/sans-serif.0123456789abcdef.woff2',
        '/fedcba9876543210.png',
        '/aaaaaaaaaaaaaaaa.js',
    ]);
});

async function loadServiceWorkerHarness(fetchImpl) {
    const listeners = new Map();
    const stores = new Map();
    const keyOf = key => typeof key === 'string' ? key : key.url;
    const cacheFor = name => {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name);
        return {
            async match(key) {
                const entry = store.get(keyOf(key));
                if (!entry) return null;
                return new Response(entry.bytes, {status: 200, headers: entry.headers});
            },
            async put(key, response) {
                store.set(keyOf(key), {
                    bytes: new Uint8Array(await response.arrayBuffer()),
                    headers: Object.fromEntries(response.headers),
                });
            },
            async delete(key) {
                return store.delete(keyOf(key));
            },
        };
    };
    const context = {
        URL,
        Request,
        Response,
        TextDecoder,
        Set,
        Promise,
        Date,
        Number,
        console,
        caches: {
            open: async name => cacheFor(name),
            keys: async () => [...stores.keys()],
            delete: async name => stores.delete(name),
        },
        async fetch(...args) {
            const response = await fetchImpl(...args);
            Object.defineProperty(response, 'type', {value: 'basic'});
            return response;
        },
    };
    context.self = {
        location: {href: 'https://fastwarp.test/', origin: 'https://fastwarp.test'},
        addEventListener(type, fn) { listeners.set(type, fn); },
        skipWaiting: () => Promise.resolve(),
        clients: {claim: () => Promise.resolve()},
    };
    vm.runInNewContext(read('sw.js'), context, {filename: 'web/sw.js'});
    return {listeners, stores};
}

async function requestThroughServiceWorker(harness, url) {
    const event = {
        request: new Request(url),
        respondWith(promise) { this.responsePromise = promise; },
    };
    harness.listeners.get('fetch')(event);
    const response = await event.responsePromise;
    await new Promise(resolve => setTimeout(resolve, 0));
    return response;
}

function staticStore(harness) {
    const name = [...harness.stores.keys()].find(key => key.startsWith('rustwarp-static-'));
    return harness.stores.get(name) || new Map();
}

function shellStore(harness) {
    const name = [...harness.stores.keys()].find(key => key.startsWith('rustwarp-shell-'));
    return harness.stores.get(name) || new Map();
}

test('service worker recovers an SPA shell returned for a hashed asset', async () => {
    const fetched = [];
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        fetched.push(`${url.pathname}${url.search}`);
        if (url.pathname.startsWith('/fastwarp-asset-retry/')) {
            return new Response('console.log("replacement bundle");', {
                status: 200,
                headers: {'Content-Type': 'text/javascript'},
            });
        }
        return new Response(
            '<!doctype html><html><body>shell</body></html>',
            {status: 200, headers: {'Content-Type': 'text/html'}},
        );
    });
    const response = await requestThroughServiceWorker(
        harness,
        'https://fastwarp.test/main.abcdef1234567890.js',
    );
    assert.equal(await response.text(), 'console.log("replacement bundle");');
    assert.equal(fetched[0], '/main.abcdef1234567890.js');
    assert.match(fetched[1], /^\/fastwarp-asset-retry\/.+\/main\.abcdef1234567890\.js$/);
    assert.equal(staticStore(harness).size, 1, 'the validated replacement repairs the static cache');
});

test('service worker does not cache an SPA shell when the retry cannot recover it', async () => {
    let calls = 0;
    const harness = await loadServiceWorkerHarness(async () => {
        calls++;
        return new Response(
            '<!doctype html><html><body>shell</body></html>',
            {status: 200, headers: {'Content-Type': 'text/html'}},
        );
    });
    const response = await requestThroughServiceWorker(
        harness,
        'https://fastwarp.test/main.abcdef1234567890.js',
    );
    assert.match(await response.text(), /doctype html/);
    assert.equal(calls, 2, 'one original request and one validated retry, never a loop');
    assert.equal(staticStore(harness).size, 0, 'the fallback document must not poison the static cache');
});

test('service worker returns an uncached 404 when the retry path cannot recover an asset', async () => {
    let calls = 0;
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        calls++;
        if (url.pathname.startsWith('/fastwarp-asset-retry/')) {
            return new Response('Not found\n', {
                status: 404,
                headers: {'Content-Type': 'text/plain', 'Cache-Control': 'no-store'},
            });
        }
        return new Response('<!doctype html><html><body>shell</body></html>', {
            status: 200,
            headers: {'Content-Type': 'text/html'},
        });
    });
    const response = await requestThroughServiceWorker(
        harness,
        'https://fastwarp.test/main.abcdef1234567890.js',
    );
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(calls, 2);
    assert.equal(staticStore(harness).size, 0);
});

test('service worker replaces a poisoned cached shell instead of serving it', async () => {
    let originalRequests = 0;
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.pathname.startsWith('/fastwarp-asset-retry/')) {
            return new Response('console.log("replacement bundle");', {
                status: 200,
                headers: {'Content-Type': 'text/javascript'},
            });
        }
        originalRequests++;
        if (originalRequests > 1) {
            return new Response('<!doctype html><html><body>shell</body></html>', {
                status: 200,
                headers: {'Content-Type': 'text/html'},
            });
        }
        return new Response('console.log("first valid bundle");', {
            status: 200,
            headers: {'Content-Type': 'text/javascript'},
        });
    });
    const url = 'https://fastwarp.test/main.abcdef1234567890.js';
    await requestThroughServiceWorker(harness, url);
    staticStore(harness).set(url, {
        bytes: new TextEncoder().encode('<!doctype html><html><body>shell</body></html>'),
        headers: {'content-type': 'text/html'},
    });

    const response = await requestThroughServiceWorker(harness, url);
    assert.equal(await response.text(), 'console.log("replacement bundle");');
    const repaired = staticStore(harness).get(url);
    assert.equal(new TextDecoder().decode(repaired.bytes), 'console.log("replacement bundle");');
});

test('service worker still caches a valid hashed script', async () => {
    const harness = await loadServiceWorkerHarness(async () => new Response(
        'console.log("valid bundle");',
        {status: 200, headers: {'Content-Type': 'text/javascript'}},
    ));
    await requestThroughServiceWorker(
        harness,
        'https://fastwarp.test/main.abcdef1234567890.js',
    );
    const keys = [...staticStore(harness).keys()];
    assert.deepEqual(keys, ['https://fastwarp.test/main.abcdef1234567890.js']);
});

test('service worker serves a valid cached hashed asset without another request', async () => {
    const fetched = [];
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        fetched.push(url.pathname);
        return new Response('console.log("valid bundle");', {
            status: 200,
            headers: {'Content-Type': 'text/javascript'},
        });
    });
    const url = 'https://fastwarp.test/main.abcdef1234567890.js';
    await requestThroughServiceWorker(harness, url);
    assert.deepEqual(fetched, ['/main.abcdef1234567890.js']);
    const cached = await requestThroughServiceWorker(harness, url);
    assert.equal(await cached.text(), 'console.log("valid bundle");');
    assert.deepEqual(fetched, ['/main.abcdef1234567890.js']);
});

test('service worker fetches the current shell for a startup recovery reload', async () => {
    let fetches = 0;
    const harness = await loadServiceWorkerHarness(async () => {
        fetches++;
        return new Response('<!doctype html><html><body>current shell</body></html>', {
            status: 200,
            headers: {'Content-Type': 'text/html', 'Date': new Date().toUTCString()},
        });
    });
    harness.stores.set('rustwarp-shell-v4', new Map([[
        'https://fastwarp.test/editor',
        {
            bytes: new TextEncoder().encode('<!doctype html><html><body>outdated shell</body></html>'),
            headers: {'content-type': 'text/html', 'date': new Date().toUTCString()},
        },
    ]]));

    const response = await requestThroughServiceWorker(
        harness,
        'https://fastwarp.test/editor?fastwarp-shell-refresh=run-1',
    );
    assert.equal(await response.text(), '<!doctype html><html><body>current shell</body></html>');
    assert.equal(fetches, 1, 'the recovery reload must not reuse the fresh but outdated cached shell');
    assert.equal(
        new TextDecoder().decode(shellStore(harness).get('https://fastwarp.test/editor').bytes),
        '<!doctype html><html><body>current shell</body></html>',
    );
});

test('service worker keeps a valid cache offline while a poisoned entry is discarded', async () => {
    let offline = false;
    const harness = await loadServiceWorkerHarness(async () => {
        if (offline) throw new TypeError('offline');
        return new Response('console.log("valid bundle");', {
            status: 200,
            headers: {'Content-Type': 'text/javascript'},
        });
    });
    const url = 'https://fastwarp.test/main.abcdef1234567890.js';
    await requestThroughServiceWorker(harness, url);

    offline = true;
    const cached = await requestThroughServiceWorker(harness, url);
    assert.equal(await cached.text(), 'console.log("valid bundle");');

    staticStore(harness).set(url, {
        bytes: new TextEncoder().encode('<!doctype html><html><body>shell</body></html>'),
        headers: {'content-type': 'text/html'},
    });
    await assert.rejects(requestThroughServiceWorker(harness, url), /offline/);
    assert.equal(staticStore(harness).has(url), false, 'the poisoned entry must not stay in cache');
});

test('service worker caches and repairs every content-hashed script and media kind', async () => {
    const html = '<!doctype html><html><body>shell</body></html>';
    const cases = [
        {
            url: 'https://fastwarp.test/blood.a61f30d8f12591474787.js',
            type: 'text/javascript',
            valid: 'console.log("blood chunk");',
        },
        {
            url: 'https://fastwarp.test/addons-prefetch.513d58ef55263c552003.js',
            type: 'text/javascript',
            valid: 'console.log("addons prefetch");',
        },
        {
            url: 'https://fastwarp.test/iframe-extension-worker.c5ca00295af9808d95b5.js',
            type: 'text/javascript',
            valid: 'console.log("extension worker");',
        },
        {
            url: 'https://fastwarp.test/0123456789abcdef.png',
            type: 'image/png',
            valid: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        },
        {
            url: 'https://fastwarp.test/blood/sans-serif.0123456789abcdef.woff2',
            type: 'font/woff2',
            valid: new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1]),
        },
        {
            url: 'https://fastwarp.test/blood/music.0123456789abcdef.pack',
            type: 'application/octet-stream',
            valid: new Uint8Array([4, 0, 0, 0, 0x7b, 0x7d, 1, 2]),
        },
        {
            url: 'https://fastwarp.test/js/extension-worker/extension-worker.0123456789abcdef.js',
            type: 'text/javascript',
            valid: 'console.log("extension worker");',
        },
    ];
    for (const {url, type, valid} of cases) {
        let poisoned = false;
        const fetched = [];
        const harness = await loadServiceWorkerHarness(async input => {
            const target = new URL(typeof input === 'string' ? input : input.url);
            fetched.push(target.pathname);
            if (target.pathname.startsWith('/fastwarp-asset-retry/')) {
                return new Response(valid, {status: 200, headers: {'Content-Type': type}});
            }
            if (poisoned) return new Response(html, {status: 200, headers: {'Content-Type': 'text/html'}});
            return new Response(valid, {status: 200, headers: {'Content-Type': type}});
        });

        const first = await requestThroughServiceWorker(harness, url);
        assert.deepEqual(
            new Uint8Array(await first.arrayBuffer()),
            typeof valid === 'string' ? new TextEncoder().encode(valid) : valid,
            url,
        );
        assert.ok(staticStore(harness).has(url), `${url} must be cached after a valid response`);

        staticStore(harness).set(url, {
            bytes: new TextEncoder().encode(html),
            headers: {'content-type': 'text/html'},
        });
        poisoned = true;
        fetched.length = 0;

        const repaired = await requestThroughServiceWorker(harness, url);
        assert.deepEqual(
            new Uint8Array(await repaired.arrayBuffer()),
            typeof valid === 'string' ? new TextEncoder().encode(valid) : valid,
            url,
        );
        assert.equal(fetched.length, 2, url);
        assert.match(
            fetched[1],
            new RegExp(`^/fastwarp-asset-retry/.+/${url.split('/').pop().replace(/\./g, '\\.')}$`),
        );
        const stored = staticStore(harness).get(url);
        assert.deepEqual(
            stored.bytes,
            typeof valid === 'string' ? new TextEncoder().encode(valid) : valid,
            `${url} must be repaired in the static cache`,
        );
    }
});

test('service worker recovers concurrent requests for the same poisoned asset', async () => {
    const html = '<!doctype html><html><body>shell</body></html>';
    const retried = [];
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.pathname.startsWith('/fastwarp-asset-retry/')) {
            retried.push(url.pathname);
            return new Response('console.log("replacement bundle");', {
                status: 200,
                headers: {'Content-Type': 'text/javascript'},
            });
        }
        return new Response(html, {status: 200, headers: {'Content-Type': 'text/html'}});
    });
    const url = 'https://fastwarp.test/main.abcdef1234567890.js';
    harness.stores.set('rustwarp-static-v4', new Map([[
        url,
        {
            bytes: new TextEncoder().encode(html),
            headers: {'content-type': 'text/html'},
        },
    ]]));

    const [first, second] = await Promise.all([
        requestThroughServiceWorker(harness, url),
        requestThroughServiceWorker(harness, url),
    ]);
    assert.equal(await first.text(), 'console.log("replacement bundle");');
    assert.equal(await second.text(), 'console.log("replacement bundle");');
    assert.equal(retried.length, 2, 'each concurrent request retries at most once');
    assert.equal(
        new TextDecoder().decode(staticStore(harness).get(url).bytes),
        'console.log("replacement bundle");',
    );
});

test('service worker warm message ignores retry-path and cache-busted URLs', async () => {
    const fetched = [];
    const harness = await loadServiceWorkerHarness(async input => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        fetched.push(`${url.pathname}${url.search}`);
        return new Response('console.log("valid");', {
            status: 200,
            headers: {'Content-Type': 'text/javascript'},
        });
    });
    let pending = null;
    harness.listeners.get('message')({
        data: {
            type: 'rustwarp-warm',
            urls: [
                'https://fastwarp.test/fastwarp-asset-retry/run-1/main.abcdef1234567890.js',
                'https://fastwarp.test/main.abcdef1234567890.js?fastwarp-entry-retry=run-1',
                'https://fastwarp.test/list-import.abcdef1234567890.js',
            ],
        },
        waitUntil(promise) {
            pending = promise;
        },
    });
    assert.ok(pending, 'the warm message must keep the worker alive');
    await pending;
    assert.deepEqual(fetched, ['/list-import.abcdef1234567890.js']);
    assert.deepEqual(
        [...staticStore(harness).keys()],
        ['https://fastwarp.test/list-import.abcdef1234567890.js'],
    );
});

test('wasm startup retries a failed stream with a fresh cache key and still passes a Response promise', async () => {
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const originalWindow = globalThis.window;
    const timers = [];
    const statuses = [];
    let nextTimer = 1;
    globalThis.setTimeout = (fn, ms) => {
        const timer = {fn, ms, id: nextTimer++};
        timers.push(timer);
        return timer.id;
    };
    globalThis.clearTimeout = id => {
        const index = timers.findIndex(timer => timer.id === id);
        if (index !== -1) timers.splice(index, 1);
    };
    const fetches = [];
    globalThis.fetch = async (url, options) => {
        fetches.push({url: String(url), options});
        return new Response('replacement bytes', {status: 200});
    };
    globalThis.window = {
        __rustwarpWasmSource: {source: Promise.resolve(new Response('bad bytes', {status: 200}))},
        __rustwarpStartupStatus: text => statuses.push(text),
    };
    const inputs = [];
    let calls = 0;
    const init = async ({module_or_path}) => {
        calls++;
        inputs.push(module_or_path);
        if (calls === 1) throw new TypeError('stream interrupted');
    };
    try {
        const loading = loadWasmStreaming(init, '/rw_app_bg.abcdef1234567890.wasm', '/rw_app_bg.abcdef1234567890.wasm.gz');
        for (let i = 0; i < 20; i++) await Promise.resolve();
        assert.equal(calls, 1);
        const retry = timers.find(timer => timer.ms === 2000);
        assert.ok(retry, 'the first failure must schedule the short deployment-propagation retry');
        retry.fn();
        await loading;
        assert.equal(calls, 2);
        assert.equal(fetches.length, 1);
        assert.match(fetches[0].url, /^https:\/\/fastwarp\.test\/fastwarp-asset-retry\/.+-1\/rw_app_bg\.abcdef1234567890\.wasm$/);
        assert.equal(fetches[0].options.cache, 'reload');
        assert.ok(inputs.every(input => input instanceof Promise));
        assert.ok(statuses.includes('Retrying the editor download… (2/3)'));
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
        if (hadWindow) globalThis.window = originalWindow;
        else delete globalThis.window;
    }
});

async function withWasmFailureHarness(fetchImpl, run) {
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const originalWindow = globalThis.window;
    const timers = [];
    let nextTimer = 1;
    globalThis.setTimeout = (fn, ms) => {
        const timer = {fn, ms, id: nextTimer++};
        timers.push(timer);
        return timer.id;
    };
    globalThis.clearTimeout = id => {
        const index = timers.findIndex(timer => timer.id === id);
        if (index !== -1) timers.splice(index, 1);
    };
    const fetches = [];
    globalThis.fetch = async (url, options) => {
        fetches.push({url: String(url), options});
        return fetchImpl(url, options);
    };
    let reloads = 0;
    globalThis.window = {
        __rustwarpReloadForStartup: () => {
            reloads++;
            return true;
        },
    };
    const flush = async (turns = 20) => {
        for (let i = 0; i < turns; i++) await Promise.resolve();
    };
    const runTimer = async ms => {
        const index = timers.findIndex(timer => timer.ms === ms);
        assert.notEqual(index, -1, `a ${ms} ms retry timer must be scheduled`);
        timers.splice(index, 1)[0].fn();
        await flush();
    };
    try {
        await run({fetches, flush, runTimer, reloads: () => reloads});
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
        if (hadWindow) globalThis.window = originalWindow;
        else delete globalThis.window;
    }
}

test('wasm startup reloads the shell once when its hash is gone from the deployment', async () => {
    await withWasmFailureHarness(
        () => new Response('Not found\n', {status: 404}),
        async ({fetches, flush, runTimer, reloads}) => {
            const init = async ({module_or_path}) => {
                await module_or_path;
            };
            const loading = loadWasmStreaming(
                init,
                '/rw_app_bg.abcdef1234567890.wasm',
                '/rw_app_bg.abcdef1234567890.wasm.gz',
            );
            const failure = assert.rejects(loading, /Wasm fetch failed \(404\)/);
            await flush();
            await runTimer(2000);
            await runTimer(4000);
            await failure;
            assert.equal(reloads(), 1, 'a stale shell must be replaced instead of retrying a deleted hash forever');
            assert.equal(fetches.length, 3);
            assert.equal(new URL(fetches[0].url, 'https://fastwarp.test').pathname, '/rw_app_bg.abcdef1234567890.wasm');
            assert.match(new URL(fetches[1].url, 'https://fastwarp.test').pathname, /^\/fastwarp-asset-retry\/.+-1\/rw_app_bg\.abcdef1234567890\.wasm$/);
            assert.match(new URL(fetches[2].url, 'https://fastwarp.test').pathname, /^\/fastwarp-asset-retry\/.+-2\/rw_app_bg\.abcdef1234567890\.wasm$/);
        },
    );
});

test('wasm startup does not reload the shell for an offline failure', async () => {
    await withWasmFailureHarness(
        () => {
            throw new TypeError('fetch failed');
        },
        async ({flush, runTimer, reloads}) => {
            const init = async ({module_or_path}) => {
                await module_or_path;
            };
            const loading = loadWasmStreaming(
                init,
                '/rw_app_bg.abcdef1234567890.wasm',
                '/rw_app_bg.abcdef1234567890.wasm.gz',
            );
            const failure = assert.rejects(loading, /fetch failed/);
            await flush();
            await runTimer(2000);
            await runTimer(4000);
            await failure;
            assert.equal(reloads(), 0, 'offline retries must stop with an error instead of reloading the page');
        },
    );
});
