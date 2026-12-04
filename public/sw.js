'use strict';
// The IDE's service worker: makes the IDE installable as an app, shows push notifications
// (Settings → Alerts → Push to this device), answers their Allow and Deny buttons, and shows
// a short page when the IDE cannot be reached. It caches nothing: the IDE is live state.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Pages: when the server is down, say so instead of the browser's error.
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(
      () =>
        new Response('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Claude Code IDE</title><body style="font:16px system-ui;background:#121316;color:#e8e8ea;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:24rem;padding:1rem"><h1 style="font-size:1.2rem">The IDE is not reachable</h1><p>The server is stopped, or this device is off the network it is on. Try again once it is back.</p><button onclick="location.reload()" style="font:inherit;padding:.5rem 1rem">Try again</button></main>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    )
  );
});

self.addEventListener('push', (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    m = { title: 'Claude Code IDE', body: e.data ? e.data.text() : '' };
  }
  const actions = Array.isArray(m.actions) ? m.actions.slice(0, 2) : [];
  e.waitUntil(
    self.registration.showNotification(m.title || 'Claude Code IDE', {
      body: m.body || '',
      tag: m.tag || undefined,
      renotify: !!m.tag,
      requireInteraction: !!m.urgent,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      data: { url: m.url || './', actions },
      actions: actions.map((a) => ({ action: a.action, title: a.title })),
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  const n = e.notification;
  const d = n.data || {};
  n.close();
  const act = (d.actions || []).find((a) => a.action === e.action);
  if (act && act.url) {
    const actUrl = new URL(act.url, self.location.href).href;
    // Allow for a command or a change: open the page that shows it exactly, with its button.
    if (act.open) {
      e.waitUntil(self.clients.openWindow(actUrl));
      return;
    }
    // Deny (or Allow for a read-only tool): answer at once, and say whether it worked.
    const say = (title, body) => self.registration.showNotification(title, { body, tag: n.tag, icon: 'icon-192.png' });
    e.waitUntil(
      fetch(actUrl, { method: 'POST', mode: 'cors', credentials: 'omit', headers: { Accept: 'application/json' } })
        .then((r) => r.json().catch(() => ({})).then((j) => (r.ok && j.ok !== false ? say(act.action === 'allow' ? 'Allowed' : 'Denied', n.body) : say('Not done', j.error || `The IDE answered ${r.status}. Open it to answer.`))))
        .catch(() => say('Not sent', 'The IDE could not be reached. Open it to answer.'))
    );
    return;
  }
  const url = new URL(d.url || './', self.location.href).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const same = list.find((c) => new URL(c.url).origin === new URL(url).origin);
      if (same) return same.focus().then((c) => c && c.navigate && c.navigate(url)).catch(() => self.clients.openWindow(url));
      return self.clients.openWindow(url);
    })
  );
});
