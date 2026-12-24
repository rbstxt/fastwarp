// Sends the earlier addresses to FastWarp: rustwarp.1zworks.com (Cloudflare Pages), and
// bloodwarp.1zworks.com and fastwarp.1zworks.com (Worker).
const HOME = 'https://fastwarp.org';

// RustWarp installed a service worker that answers pages from its cache, so its visitors would never see the
// redirect. Browsers refuse a redirected service worker script; this one replaces it and takes itself away.
const RETIRE = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith('rustwarp-')) await caches.delete(name);
  // Open editors keep running, since reloading one would throw away unsaved work; the next visit is redirected.
  await self.registration.unregister();
})()));
`;

export function target(href) {
  const url = new URL(href), id = url.searchParams.get('id') ?? url.searchParams.get('project');
  let path = url.pathname;
  if (path === '/' && /^\d+$/.test(id ?? '')) { // BloodWarp: /?id=123 or /?project=123
    path = `/${id}`;
    url.searchParams.delete('id');
    url.searchParams.delete('project');
  }
  return HOME + path + url.search;
}

// Tabs that were open before the move still load parts of the program from the address they came from, and
// a module from another site would be refused.
const isPart = url => url.hostname === 'fastwarp.1zworks.com' && /\.(?!html$)[a-z0-9]+$/i.test(url.pathname);

export default {
  fetch(request) {
    const url = new URL(request.url);
    if (isPart(url)) return fetch(HOME + url.pathname + url.search, { method: request.method, headers: request.headers });
    if (url.pathname === '/sw.js') return new Response(RETIRE, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
    });
    return new Response(null, { status: 301, headers: { location: target(request.url), 'cache-control': 'public, max-age=3600' } });
  },
};
