// Affiches Le Lido · service worker de l'espace interne.
// Rôle unique : afficher les notifications et ouvrir la bonne page quand on les touche.
// Aucune mise en cache : l'application est toujours chargée à jour depuis le site.
'use strict'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { data = { body: event.data ? event.data.text() : '' } }
  const url = typeof data.url === 'string' && data.url.startsWith('/espace-interne') ? data.url : '/espace-interne'
  event.waitUntil(self.registration.showNotification(data.title || 'Affiches Le Lido', {
    body: data.body || '',
    icon: '/icons/lido-icon-192.png',
    badge: '/icons/badge-96.png',
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    lang: 'fr',
    data: { url },
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/espace-interne', self.location.origin).href
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const w of wins) {
      if (new URL(w.url).pathname.startsWith('/espace-interne')) {
        await w.focus()
        if ('navigate' in w) await w.navigate(url).catch(() => {})
        return
      }
    }
    await self.clients.openWindow(url)
  })())
})
