// Service worker: makes the app work offline and receives files shared to it
// from other apps (Android share sheet, when installed).
const VERSION = 'v5';
const SHELL = `shell-${VERSION}`;
const LIBS = `libs-${VERSION}`;
const SHELL_FILES = [
  './', 'index.html', 'css/style.css', 'js/app.js', 'js/ocr.js', 'js/pdf-images.js',
  'js/store.js', 'js/convert-worker.js', 'js/preview-worker.js', 'py/bootstrap.py', 'py/aes_shim.py', 'py/pptx_lite.py',
  'manifest.webmanifest', 'icons/icon.svg', 'vendor/lib/marked.esm.js', 'vendor/lib/purify.es.mjs',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== SHELL && key !== LIBS && key !== 'shared-files') await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith(receiveShare(e.request));
    return;
  }
  if (e.request.method !== 'GET') return;

  // Big libraries never change for a given version: cache first.
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(cacheFirst(e.request, LIBS));
    return;
  }
  // App files: use the network when online so updates arrive, cache when not.
  e.respondWith(networkFirst(e.request, SHELL));
});

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(request);
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function receiveShare(request) {
  const form = await request.formData();
  const cache = await caches.open('shared-files');
  let i = 0;
  for (const file of form.getAll('files')) {
    if (!(file instanceof File)) continue;
    await cache.put(new Request(`shared/${Date.now()}-${i++}`), new Response(file, {
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) },
    }));
  }
  return Response.redirect('./?shared=1', 303);
}
