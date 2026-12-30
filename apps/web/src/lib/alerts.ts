/** Alerts on this device: whether they can be had, turning them on, and forgetting them. */
import type { AlertSettings } from "@sync-stellar/schemas";
import { api } from "./api.ts";
import { fromBase64Url, toBase64Url } from "./signing.ts";

export const WORKER_URL = "/sw.js";

export type AlertsState = "unsupported" | "unavailable" | "off" | "on" | "blocked";

export const alertsSupported = (): boolean =>
  typeof navigator !== "undefined" && "serviceWorker" in navigator && typeof PushManager !== "undefined" && typeof Notification !== "undefined";

/** Where this device stands. "On" needs all three: the permission, this browser's address, and the server holding it. */
export function alertsState(input: {
  supported: boolean; permission: NotificationPermission; settings: Pick<AlertSettings, "enabled" | "publicKey" | "endpoint">; endpoint: string | null;
}): AlertsState {
  const { supported, permission, settings, endpoint } = input;
  if (!settings.enabled || !settings.publicKey) return "unavailable";
  if (!supported) return "unsupported";
  if (permission === "denied") return "blocked";
  return permission === "granted" && endpoint !== null && settings.endpoint === endpoint ? "on" : "off";
}

type Policy = { createScriptURL(url: string): string };
let policy: Policy | null = null;
/** The built page takes a worker's address only from a Trusted Types policy; this one gives out the one address. */
function workerUrl(): string {
  const types = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: { createScriptURL(url: string): string }): Policy } }).trustedTypes;
  if (!types) return WORKER_URL;
  policy ??= types.createPolicy("sync-alerts-worker", { createScriptURL: (url) => { if (url !== WORKER_URL) throw new TypeError("refused"); return url; } });
  return policy.createScriptURL(WORKER_URL);
}

const current = async (): Promise<PushSubscription | null> =>
  (await (await navigator.serviceWorker.getRegistration(WORKER_URL))?.pushManager.getSubscription()) ?? null;
export const deviceEndpoint = async (): Promise<string | null> => (alertsSupported() ? (await current())?.endpoint ?? null : null);

/** Asks the person, subscribes and tells the server. A failure leaves nothing subscribed. */
export async function turnOnAlerts(publicKey: string): Promise<"on" | "blocked" | "failed"> {
  try {
    if (await Notification.requestPermission() !== "granted") return "blocked";
    await navigator.serviceWorker.register(workerUrl());
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription()
      ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
    const keys = (["p256dh", "auth"] as const).map((name) => toBase64Url(subscription.getKey(name)!));
    try {
      await api("addAlertDevice", { body: { endpoint: subscription.endpoint, p256dh: keys[0]!, auth: keys[1]! } });
    } catch (error) {
      await subscription.unsubscribe();
      throw error;
    }
    return "on";
  } catch {
    return Notification.permission === "denied" ? "blocked" : "failed";
  }
}

/** On signing out: this browser stops listening. The server drops the address with the session on its own. */
export async function forgetAlerts(): Promise<void> {
  if (!alertsSupported()) return;
  try {
    await (await current())?.unsubscribe();
  } catch {
    // Nothing more can be done from here; the server sends nothing to a signed-out session.
  }
}
