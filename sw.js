/* 日序 · 手机版 Service Worker：首次打开后把整个应用和 5 首内置配乐缓存到手机，之后断网也能打开。 */
const CACHE = 'rixu-mobile-v1.0.0-3';
const INDEX = './index.html';
const ASSETS = [
  './index.html',
  './manifest.webmanifest',
  './app.css',
  './app.js',
  './db.js',
  './exporter.js',
  './music.js',
  './renderer.js',
  './exifr.umd.js',
  './exifr.LICENSE.txt',
  './rhythm.json',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
  './catalog.json',
  './CREDITS.txt',
  './58fa5472de802fe66b4d966777f3a364.mp3',
  './818d4335844f8f12eaba0e7c98f314e1.mp3',
  './898d7ee5d5789f72b15f05b425905389.mp3',
  './a3fccd41927e1d05bf4db9a439d0bf9d.mp3',
  './afaef24b041810a91abda54c1b657f0b.mp3',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(response => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(INDEX, copy)).catch(() => {});
        }
        return response;
      }).catch(async () => (await caches.match(INDEX, { ignoreSearch: true })) || Response.error())
    );
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => {});
        }
        return response;
      });
    })
  );
});
