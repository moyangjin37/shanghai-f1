/* Offline cache for the iPhone/PWA build of 上海F1. */
'use strict';

const CACHE_NAME = 'amg-one-pwa-3.5.18-ios.1';
const PRECACHE = [
  './index.html',
  './game.html',
  './pwa.js',
  './relay-config.js',
  './mp.js',
  './circuits.js',
  './pitdata.js',
  './suzuka_arch_bridge.js',
  './car-collision.js',
  './three.min.js',
  './GLTFLoader.js',
  './Pass.js',
  './ShaderPass.js',
  './RenderPass.js',
  './EffectComposer.js',
  './UnrealBloomPass.js',
  './CinematicSSAOPass.js',
  './CopyShader.js',
  './LuminosityHighPassShader.js',
  './GammaCorrectionShader.js',
  './peerjs.min.js',
  './mqtt.min.js',
  './tencent-im.bundle.js',
  './f1-usersig.bundle.js',
  './2023_mercedes-benz_amg_one.glb',
  './f1-logo.svg',
  './mb-logo.svg',
  './manifest.webmanifest',
  './favicon-32.png',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith('amg-one-pwa-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) return response;
      } catch (err) {}
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(request, { ignoreSearch: true }))
        || (await cache.match('./index.html'))
        || Response.error();
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  })());
});
