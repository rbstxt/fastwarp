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
const {canLoadProjectEarly} = await import('../wasm-startup.js');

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
