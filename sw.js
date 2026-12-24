/* Service worker de Control Diario TDR: guarda la app para que abra rápido y se pueda instalar.
   Los datos NO se guardan aquí: siempre van y vienen de la nube (Supabase). */
const VERSION = 'tdr-v3';
const BASE = ['./', 'index.html', 'tdr-nube.js', 'manifest.webmanifest', 'emblema-tdr-claro.svg',
  'icono-192.png', 'icono-512.png', 'pdf/banner-izq.jpg', 'pdf/barra-seccion.png', 'pdf/taller.png', 'pdf/contacto.png', 'pdf/pie.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(BASE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('supabase.co')) return; // datos y fotos: siempre en línea
  const propio = url.origin === self.location.origin;
  const libreria = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url.hostname);
  if (!propio && !libreria) return;
  // Primero la red (para recibir mejoras), si no hay señal, lo guardado.
  e.respondWith(
    fetch(req).then(r => {
      if (r && (r.ok || r.type === 'opaque')) { const copia = r.clone(); caches.open(VERSION).then(c => c.put(req, copia)); }
      return r;
    }).catch(() => caches.match(req).then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : undefined)))
  );
});
