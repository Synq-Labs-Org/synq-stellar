/*
 * Alerts, and nothing else. There is deliberately no fetch handler and no cache: every page and every answer comes from
 * the network as it would without this file, so an update is never hidden behind an old copy and nothing about money is
 * kept on the device.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/* Only a place inside this app: "#/" and what follows it. Anything else opens the front page. */
const pathOf = (value) => (typeof value === "string" && /^#\/[A-Za-z0-9/_-]*$/.test(value) ? value : "#/");

self.addEventListener("push", (event) => {
  let sent = {};
  try {
    sent = event.data.json();
  } catch {
    // A push with nothing readable is still shown, as browsers require.
  }
  const title = typeof sent.title === "string" && sent.title ? sent.title : "Sync";
  const body = typeof sent.body === "string" ? sent.body : "Open Sync.";
  event.waitUntil(self.registration.showNotification(title, {
    body, icon: "/icons/icon-192.png", tag: typeof sent.tag === "string" ? sent.tag : "sync", data: { path: pathOf(sent.path) },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = `${self.location.origin}/${pathOf(event.notification.data?.path)}`;
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!open) return self.clients.openWindow(url);
    await open.focus();
    return open.navigate(url);
  })());
});
