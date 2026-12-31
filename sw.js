/* 日序 · 手机版 Service Worker：首次打开后把整个应用和 5 首内置配乐缓存到手机，之后断网也能打开。 */
const NAMESPACE='rixu-mobile-v2:'+self.registration.scope+':';
const CACHE=NAMESPACE+'2.0.0-pages-1';
const INDEX = './index.html';
const ASSETS = [
  "./58fa5472de802fe66b4d966777f3a364.mp3",
  "./818d4335844f8f12eaba0e7c98f314e1.mp3",
  "./898d7ee5d5789f72b15f05b425905389.mp3",
  "./CREDITS.txt",
  "./a3fccd41927e1d05bf4db9a439d0bf9d.mp3",
  "./afaef24b041810a91abda54c1b657f0b.mp3",
  "./app.css",
  "./app.js",
  "./apple-touch-icon.png",
  "./catalog.json",
  "./db.js",
  "./exifr.LICENSE.txt",
  "./exifr.umd.js",
  "./exporter.js",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "./index.html",
  "./legacy.html",
  "./manifest.webmanifest",
  "./music.js",
  "./renderer.js",
  "./rhythm.json",
  "./v2-app.css",
  "./v2-app.js",
  "./v2-apple-touch-icon.png",
  "./v2-db.js",
  "./v2-demo-1.jpg",
  "./v2-demo-2.jpg",
  "./v2-demo-3.jpg",
  "./v2-demo-4.jpg",
  "./v2-demo-5.jpg",
  "./v2-demo-6.jpg",
  "./v2-demo-7.jpg",
  "./v2-demo-8.jpg",
  "./v2-demo-9.jpg",
  "./v2-exporter.js",
  "./v2-folio.js",
  "./v2-icon-192.png",
  "./v2-icon-512.png",
  "./v2-icon-maskable-512.png",
  "./v2-music.js",
  "./v2-renderer.js",
  "./v2-studio.css"
];

// Keep the previous app running until its windows close. Only manage our own scope.
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS.map(url=>new Request(url,{cache:"reload"})))));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys=>Promise.all(
    keys.filter(k=>k.startsWith(NAMESPACE)&&k!==CACHE).map(k=>caches.delete(k))
  )).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const r=event.request;
  if(r.method!=='GET'||!r.url.startsWith(self.registration.scope))return;
  event.respondWith(caches.open(CACHE).then(async cache=>{
    const here = new URL(r.url);
    const base = new URL(self.registration.scope);
    const home = r.mode==='navigate' && (here.pathname===base.pathname || here.pathname===base.pathname+'index.html');
    const cached=await cache.match(home?INDEX:r,{ignoreSearch:true});
    return cached||fetch(r);
  }));
});
