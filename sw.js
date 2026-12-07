// EuroKink — service worker : appli disponible hors ligne, mises à jour récupérées en priorité
const CACHE = 'eurokink-v0.55.0';
const FILES = [
  './', './index.html', './manifest.webmanifest', './css/styles.css', './js/app.js', './js/data.js', './js/legal.js', './js/map.js', './js/game.js', './js/memory.js', './js/europe.js', './js/i18n.js', './js/supabase.js',
  './fonts/Inter-Regular.woff', './fonts/Inter-SemiBold.woff', './fonts/Inter-Bold.woff', './fonts/InterDisplay-Black.woff',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png', './icons/favicon.svg', './sounds/notif.mp3'
];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('eurokink-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (/^\/(en\/|de\/)?agenda\//.test(url.pathname)) return; // pages publiques de l'agenda : pas de cache hors ligne
  // Réseau d'abord (pour recevoir les mises à jour), cache en secours hors ligne
  // Toujours revérifier auprès du serveur (GitHub Pages garde sinon les fichiers 10 min en cache)
  e.respondWith(fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))));
});

// Notifications : affichage et ouverture de la bonne page quand on touche la notification
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  // iOS ajoute déjà « de EuroKink » sous le titre : on évite le doublon « EuroKink / de EuroKink »
  // en remontant le texte en titre quand le titre est simplement « EuroKink »
  let title = (d.title || '').trim(), body = d.body || '';
  if (!title || title === 'EuroKink') { title = body || 'EuroKink'; body = ''; }
  // Pastille rouge sur l'icône : on ajoute 1 au dernier nombre connu (remis à jour à l'ouverture de l'appli)
  const badge = caches.open('ek-meta').then((c) => c.match('/badge').then((r) => (r ? r.text() : '0')).then((t) => {
    const n = (parseInt(t, 10) || 0) + 1;
    return c.put('/badge', new Response(String(n))).then(() => (self.navigator && self.navigator.setAppBadge ? self.navigator.setAppBadge(n) : null));
  })).catch(() => {});
  e.waitUntil(Promise.all([
    badge,
    self.registration.showNotification(title, {
      body, icon: './icons/icon-192.png', badge: './icons/icon-192.png',
      tag: d.tag || undefined, renotify: !!d.tag, data: { url: d.url || '#/' }
    }),
    // Prévient l'appli si elle est ouverte, pour rafraîchir les données sans la relancer
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((list) => list.forEach((c) => { try { c.postMessage({ ekPush: d.tag || '' }); } catch (err) { /* rien */ } }))
      .catch(() => {})
  ]));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const hash = (e.notification.data && e.notification.data.url) || '#/';
  const target = new URL(hash, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url.startsWith(self.registration.scope));
    if (open) { open.postMessage({ ekNavigate: hash }); return open.focus(); }
    return self.clients.openWindow(target);
  }));
});
