// Restore points and settings made at the earlier address, brought over to the present one.
// usage: node web/tests/bring-over.mjs   (RUSTWARP_URL: where web/dist is served)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import oldDomains from '../../deploy/old-domains/_worker.js';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ?? '../../tools/pixeldiff/node_modules/playwright');
const site = process.env.RUSTWARP_URL ?? 'http://127.0.0.1:5173/';
const HOME = 'https://fastwarp.org', EARLIER = 'https://fastwarp.1zworks.com';

const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {channel: 'chromium'}),
    headless: true,
    args: process.env.SMOKE_GPU_ARGS?.split(/\s+/).filter(Boolean) ?? [],
});
try {
    const context = await browser.newContext({locale: 'en-US'});
    context.setDefaultTimeout(Number(process.env.SMOKE_TIMEOUT_MS ?? 30000));
    await context.route(`${HOME}/**`, async route => {
        const {pathname, search} = new URL(route.request().url());
        await route.fulfill({response: await route.fetch({url: new URL(pathname.slice(1) + search, site).href})});
    });
    await context.route(`${EARLIER}/**`, async route => {
        const {pathname} = new URL(route.request().url());
        if (pathname === '/seed') return route.fulfill({contentType: 'text/html', body: 'seed'});
        const answer = await oldDomains.fetch(new Request(route.request().url()));
        return route.fulfill({status: answer.status, headers: Object.fromEntries(answer.headers), body: await answer.text()});
    });

    const old = await context.newPage();
    await old.goto(`${EARLIER}/seed`);
    await old.evaluate(() => new Promise((resolve, reject) => {
        localStorage.setItem('tw:username', 'EarlierName');
        localStorage.setItem('something-else', 'stays');
        const open = indexedDB.open('TW_RestorePoints', 2);
        open.onupgradeneeded = () => {
            for (const name of ['meta', 'projects', 'assets', 'thumbnails']) open.result.createObjectStore(name, {autoIncrement: name === 'meta'});
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const transaction = open.result.transaction(['meta', 'projects', 'assets', 'thumbnails'], 'readwrite');
            const put = (name, value, key) => transaction.objectStore(name).put(value, key);
            put('meta', {title: 'From before', created: 1700000000, type: 1, projectSize: 2, thumbnailSize: 1, thumbnailWidth: 480, thumbnailHeight: 360, assets: {'a.svg': 3}}, 7);
            put('projects', new Uint8Array([123, 125]).buffer, 7);
            put('thumbnails', {type: 'image/png', data: new Uint8Array([9]).buffer}, 7);
            put('assets', new Uint8Array([1, 2, 3]).buffer, 'a.svg');
            put('assets', new Uint8Array([4]).buffer, 'unused.svg');
            transaction.oncomplete = () => { open.result.close(); resolve(); };
            transaction.onerror = () => reject(transaction.error);
        };
    }));
    await old.close();

    const page = await context.newPage();
    page.on('pageerror', error => console.log('pageerror', error.message));
    await page.goto(`${HOME}/editor.html`);
    await page.waitForFunction(() => window.rustwarpHost && window.vm?.runtime?.targets?.length > 0);
    // Twice: the second time finds everything here already.
    for (const added of [1, 0]) {
        // Asked again if no window comes: one still closing has the same name, and takes the new address with it.
        let popup;
        for (let left = 5; !popup; left--) {
            [popup] = await Promise.all([
                context.waitForEvent('page', {timeout: 10000}).catch(error => { if (!left) throw error; }),
                page.evaluate(() => window.rustwarpHost.send(JSON.stringify({type: 'raw', method: 'restorePoints.bringOver', args_json: '[]'}))),
            ]);
        }
        await popup.getByText(`Brought over ${added} restore points and 1 settings`).waitFor();
        await popup.close();
    }
    const kept = await page.evaluate(() => new Promise((resolve, reject) => {
        const open = indexedDB.open('TW_RestorePoints');
        open.onerror = () => reject(open.error);
        open.onsuccess = async () => {
            const transaction = open.result.transaction(['meta', 'projects', 'assets', 'thumbnails']);
            const all = (name, what) => new Promise(done => {
                const request = transaction.objectStore(name)[what]();
                request.onsuccess = () => done(request.result);
            });
            const [meta, metaKeys, projectKeys, thumbnailKeys, assetKeys] = await Promise.all([
                all('meta', 'getAll'), all('meta', 'getAllKeys'), all('projects', 'getAllKeys'), all('thumbnails', 'getAllKeys'), all('assets', 'getAllKeys'),
            ]);
            open.result.close();
            resolve({titles: meta.map(({title}) => title), same: String(metaKeys) === String(projectKeys) && String(metaKeys) === String(thumbnailKeys),
                assetKeys, name: localStorage.getItem('tw:username'), other: localStorage.getItem('something-else')});
        };
    }));
    assert.deepEqual(kept, {titles: ['From before'], same: true, assetKeys: ['a.svg'], name: 'EarlierName', other: null});
    // A page may still be fetching something nobody waits for.
    await context.unrouteAll({behavior: 'ignoreErrors'});
    console.log('ok - restore points and settings come over from the earlier address');
} finally {
    await browser.close();
}
