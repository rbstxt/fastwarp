import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { target } from './_worker.js';

test('old addresses open the same project on FastWarp', () => {
  const to = 'https://fastwarp.org';
  for (const [from, path] of [
    ['https://bloodwarp.1zworks.com/?id=1450857317', '/1450857317'],
    ['https://bloodwarp.1zworks.com/?project=99', '/99'],
    ['https://bloodwarp.1zworks.com/?id=12&turbo', '/12?turbo='],
    ['https://bloodwarp.1zworks.com/?id=//evil.example', '/?id=//evil.example'],
    ['https://rustwarp.1zworks.com/10128407/editor?fps=60', '/10128407/editor?fps=60'],
    ['https://rustwarp.1zworks.com//evil.example/', '//evil.example/'],
    ['https://rustwarp.1zworks.com/', '/'],
    ['https://fastwarp.1zworks.com/60917032/embed?autoplay', '/60917032/embed?autoplay'],
  ]) assert.equal(target(from), to + path);
});

test('the service worker script is served, not redirected', async () => {
  const sw = worker.fetch(new Request('https://rustwarp.1zworks.com/sw.js'));
  assert.equal(sw.status, 200);
  new Function(await sw.text());
  assert.equal(worker.fetch(new Request('https://rustwarp.1zworks.com/')).status, 301);
});

test('tabs open since before the move still get their files, pages move', async t => {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async url => { asked.push(url); return new Response('ok'); });
  await worker.fetch(new Request('https://fastwarp.1zworks.com/main.0123.js'));
  assert.deepEqual(asked, ['https://fastwarp.org/main.0123.js']);
  for (const path of ['/', '/60917032', '/editor', '/packager.html']) {
    const answer = await worker.fetch(new Request(`https://fastwarp.1zworks.com${path}`));
    assert.equal(answer.status, 301);
    assert.equal(answer.headers.get('location'), `https://fastwarp.org${path}`);
  }
  assert.equal(asked.length, 1);
});

test('the page that hands over what a browser keeps', async () => {
  const page = await worker.fetch(new Request('https://fastwarp.1zworks.com/bring-over')), text = await page.text();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(text, /const home = 'https:\/\/fastwarp\.org'/);
  assert.equal(worker.fetch(new Request('https://rustwarp.1zworks.com/bring-over')).status, 301);
});
