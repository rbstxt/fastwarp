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

// What a browser keeps (settings, restore points) belongs to the address it was made at. FastWarp opens this
// page from its restore points and gets it all; nobody else does.
const BRING_OVER = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex">
<title>FastWarp</title>
<style>body { font: 16px/1.6 system-ui, sans-serif; margin: 2rem; color-scheme: light dark }</style>
<p id="status"></p>
<script type="module">
const home = '${HOME}', ja = navigator.language.startsWith('ja');
const say = (japanese, english) => { document.getElementById('status').textContent = ja ? japanese : english; };
const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function restorePoints() {
  const open = indexedDB.open('TW_RestorePoints'), stores = {};
  // Not there: leave none behind.
  open.onupgradeneeded = () => open.transaction.abort();
  const database = await done(open).catch(() => null);
  if (!database) return stores;
  for (const name of database.objectStoreNames) {
    const store = database.transaction(name).objectStore(name);
    const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
    stores[name] = keys.map((key, index) => [key, values[index]]);
  }
  database.close();
  return stores;
}
if (!opener) say('FastWarpの「復元ポイント」から開いてください。', 'Open this from "Restore Points" in FastWarp.');
else {
  say('引き継いでいます…', 'Bringing it over...');
  addEventListener('message', ({origin, source, data}) => {
    if (origin !== home || source !== opener || !data?.fastwarpTaken) return;
    const {error, restorePoints, settings} = data.fastwarpTaken;
    if (error) return say('引き継げませんでした。もう一度お試しください。', 'That did not work. Please try again.');
    say('復元ポイント' + restorePoints + '件と設定' + settings + '件を引き継ぎました。設定は、FastWarpを開き直すと反映されます。この窓は閉じてかまいません。',
      'Brought over ' + restorePoints + ' restore points and ' + settings + ' settings. The settings apply when FastWarp is opened again. You can close this window.');
  });
  try {
    opener.postMessage({ fastwarpKept: { settings: { ...localStorage }, restorePoints: await restorePoints() } }, home);
  } catch {
    say('読み出せませんでした。', 'Could not read what this browser keeps.');
  }
}
</script>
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
    if (url.hostname === 'fastwarp.1zworks.com' && url.pathname === '/bring-over') return new Response(BRING_OVER, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': "frame-ancestors 'none'" },
    });
    if (url.pathname === '/sw.js') return new Response(RETIRE, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
    });
    return new Response(null, { status: 301, headers: { location: target(request.url), 'cache-control': 'public, max-age=3600' } });
  },
};
