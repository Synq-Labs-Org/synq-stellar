/** Alerts in the browser: where a device stands, and a worker that only shows and opens. */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { alertsState } from "../src/lib/alerts.ts";

const settings = { enabled: true, publicKey: "k", endpoint: "https://push.example/a" };

describe("where a device stands", () => {
  it.each([
    ["on", { supported: true, permission: "granted", settings, endpoint: settings.endpoint }],
    ["off", { supported: true, permission: "default", settings, endpoint: null }],
    ["off", { supported: true, permission: "granted", settings, endpoint: "https://push.example/another" }],
    ["off", { supported: true, permission: "granted", settings: { ...settings, endpoint: null }, endpoint: null }],
    ["blocked", { supported: true, permission: "denied", settings, endpoint: settings.endpoint }],
    ["unsupported", { supported: false, permission: "default", settings, endpoint: null }],
    ["unavailable", { supported: true, permission: "granted", settings: { ...settings, enabled: false }, endpoint: null }],
  ] as const)("is %s", (state, input) => {
    expect(alertsState(input)).toBe(state);
  });
});

describe("the service worker", () => {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

  function load() {
    const handlers = new Map<string, (event: unknown) => void>();
    const shown: [string, { body: string; data: { path: string } }][] = [];
    const opened: string[] = [];
    const self = {
      addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
      skipWaiting: vi.fn(), location: { origin: "https://sync.example" },
      registration: { showNotification: async (title: string, options: never) => { shown.push([title, options]); } },
      clients: { claim: vi.fn(), matchAll: async () => [], openWindow: async (url: string) => { opened.push(url); } },
    };
    new Function("self", source)(self);
    let waited: Promise<unknown> = Promise.resolve();
    const fire = async (name: string, event: object) => { handlers.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => { waited = p; } }); await waited; };
    return { handlers, shown, opened, fire };
  }

  it("handles no request and keeps no cache, so no old app and no figure is ever served from the device", () => {
    expect([...load().handlers.keys()].sort()).toEqual(["activate", "install", "notificationclick", "push"]);
    expect(source).not.toMatch(/caches|indexedDB|localStorage|importScripts|fetch\(/);
  });

  it("shows what was sent, and something plain when nothing readable was", async () => {
    const { shown, fire } = load();
    await fire("push", { data: { json: () => ({ title: "Goal reached", body: "Trip", path: "#/g/abc-1", tag: "t" }) } });
    await fire("push", { data: null });
    expect(shown.map(([title, o]) => [title, o.body, o.data.path])).toEqual([["Goal reached", "Trip", "#/g/abc-1"], ["Sync", "Open Sync.", "#/"]]);
  });

  it.each(["https://evil.example/", "//evil.example", "#/../x?y=1", "javascript:alert(1)", undefined])("opens only the app itself, not %s", async (path) => {
    const { opened, fire } = load();
    await fire("notificationclick", { notification: { close: () => {}, data: { path } } });
    expect(opened).toEqual(["https://sync.example/#/"]);
  });
});
