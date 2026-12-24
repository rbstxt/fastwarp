// SPDX-License-Identifier: GPL-3.0-only
// The card of a shared project link (worker.js). Cloudflare's HTMLRewriter is stood in for by one that notes what
// each rule does to an element.
import assert from 'node:assert/strict';
import test from 'node:test';

const {default: worker} = await import('../../worker.js');

function rewriting(run) {
    const done = {};
    globalThis.HTMLRewriter = class {
        rules = [];
        on(selector, handler) { this.rules.push([selector, handler]); return this; }
        transform(page) {
            for (const [selector, {element}] of this.rules) {
                const note = what => (done[selector] = [...(done[selector] ?? []), what]);
                element({
                    setAttribute: (name, value) => note(value), setInnerContent: note, remove: () => note(null), append: note,
                });
            }
            return page;
        }
    };
    return run().then(page => ({page, done})).finally(() => { delete globalThis.HTMLRewriter; });
}
const env = {ASSETS: {fetch: async () => new Response('<html>', {headers: {'content-type': 'text/html'}})}};

test('a project link shows the project, whichever page it opens', async t => {
    const asked = [];
    t.mock.method(globalThis, 'fetch', async url => {
        asked.push(String(url));
        return Response.json({title: 'A "quoted" <b>title</b>', author: {username: 'some"one'}});
    });
    for (const path of ['/104', '/104/', '/104/editor', '/104/embed?autoplay', '/104/fullscreen']) {
        const {done} = await rewriting(() => worker.fetch(new Request(`https://fastwarp.1zworks.com${path}`), env));
        assert.deepEqual(done['meta[property="og:title"]'], ['A "quoted" <b>title</b>']);
        assert.deepEqual(done.title, ['A "quoted" <b>title</b>']);
        assert.deepEqual(done['meta[property="og:image"]'], ['https://uploads.scratch.mit.edu/get_image/project/104_480x360.png']);
        assert.deepEqual(done.head, [
            '<meta property="og:url" content="https://fastwarp.1zworks.com/104">',
            '<meta property="og:author" content="some&#34;one">',
        ]);
    }
    assert.deepEqual(new Set(asked), new Set(['https://api.scratch.mit.edu/projects/104']));
});

test('the card gives the address the page was opened at', async t => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({title: 'A', author: {username: 'b'}}));
    const {done} = await rewriting(() => worker.fetch(new Request('https://fastwarp.org/104/editor'), env));
    assert.equal(done.head[0], '<meta property="og:url" content="https://fastwarp.org/104">');
});

test('without an answer from Scratch the page keeps its own card', async t => {
    for (const answer of [async () => new Response('{}', {status: 404}), async () => { throw new Error('offline'); }, async () => new Response('not json')]) {
        const mock = t.mock.method(globalThis, 'fetch', answer);
        const {page, done} = await rewriting(() => worker.fetch(new Request('https://fastwarp.1zworks.com/104'), env));
        assert.equal(page.status, 200);
        assert.deepEqual(done, {});
        mock.mock.restore();
    }
});

test('other pages ask nobody', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('asked'); });
    for (const path of ['/', '/editor', '/addons', '/104/unknown']) await worker.fetch(new Request(`https://fastwarp.1zworks.com${path}`), env);
    assert.equal(mock.mock.callCount(), 0);
});
