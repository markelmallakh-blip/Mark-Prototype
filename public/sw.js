// Shows comment notifications sent by the Prototype server (Web Push), even when no tab is open.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let msg = {};
  try {
    msg = event.data ? event.data.json() : {};
  } catch {
    msg = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(msg.title || 'New comment', {
      body: msg.body || '',
      icon: '/favicon.svg',
      tag: msg.tag,
      renotify: !!msg.tag,
      data: { url: msg.url || '/prototype' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/prototype', self.location.origin).href;
  event.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const same = tabs.find((t) => t.url === url) || tabs.find((t) => new URL(t.url).pathname.startsWith('/prototype'));
      if (same) {
        await same.focus();
        if (same.url !== url && 'navigate' in same) await same.navigate(url).catch(() => {});
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
