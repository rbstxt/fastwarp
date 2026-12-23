import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { target } from './_worker.js';

test('old addresses open the same project on FastWarp', () => {
  const to = 'https://fastwarp.1zworks.com';
  for (const [from, path] of [
    ['https://bloodwarp.1zworks.com/?id=1450857317', '/1450857317'],
    ['https://bloodwarp.1zworks.com/?project=99', '/99'],
    ['https://bloodwarp.1zworks.com/?id=12&turbo', '/12?turbo='],
    ['https://bloodwarp.1zworks.com/?id=//evil.example', '/?id=//evil.example'],
    ['https://rustwarp.1zworks.com/10128407/editor?fps=60', '/10128407/editor?fps=60'],
    ['https://rustwarp.1zworks.com//evil.example/', '//evil.example/'],
    ['https://rustwarp.1zworks.com/', '/'],
  ]) assert.equal(target(from), to + path);
});

test('the service worker script is served, not redirected', async () => {
  const sw = worker.fetch(new Request('https://rustwarp.1zworks.com/sw.js'));
  assert.equal(sw.status, 200);
  new Function(await sw.text());
  assert.equal(worker.fetch(new Request('https://rustwarp.1zworks.com/')).status, 301);
});
