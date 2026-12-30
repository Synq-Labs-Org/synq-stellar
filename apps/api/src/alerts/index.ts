/** Alerts on a member's own devices: the routes' side, and the worker's keys. Nothing here touches money. */
import {
  createAlertsWorker, DEFAULT_PREFERENCES, deviceOf, endpointAllowed, keysAllowed, preferencesOf, raiseTest, savePreferences, subscribe,
  unsubscribe, webPushSender, type VapidKeys,
} from "@sync-stellar/alerts";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import type { AlertDevice, AlertPreferences, AlertSettings } from "@sync-stellar/schemas";

export interface AlertsPort {
  settings(caller: { userId: string; sessionHash: string }): Promise<AlertSettings>;
  save(userId: string, preferences: AlertPreferences): Promise<{ ok: true }>;
  add(caller: { userId: string; sessionHash: string }, device: AlertDevice): Promise<{ ok: true }>;
  remove(userId: string, endpoint: string): Promise<{ ok: true }>;
  test(caller: { userId: string; sessionHash: string }): Promise<{ ok: true }>;
}

const off = (): never => { throw new Refusal("CAPABILITY_UNAVAILABLE"); };
export const offAlerts: AlertsPort = {
  settings: async () => ({ enabled: false, publicKey: null, preferences: DEFAULT_PREFERENCES, endpoint: null }),
  save: async () => off(), add: async () => off(), remove: async () => off(), test: async () => off(),
};

/**
 * The sending keys, made here by `scripts/alerts/keys.ts`. Without them no alert is sent. PUSH_SUBJECT goes to Google,
 * Apple and Mozilla with every alert as the way to reach the sender: the product's own web address, set by the
 * operator, and never a person's email address.
 */
export function alertKeysFromEnv(env: NodeJS.ProcessEnv): VapidKeys | null {
  const publicKey = env.PUSH_PUBLIC_KEY, privateKey = env.PUSH_PRIVATE_KEY, subject = env.PUSH_SUBJECT;
  if (!publicKey && !privateKey) return null;
  if (!publicKey || !privateKey) throw new Error("Set both PUSH_PUBLIC_KEY and PUSH_PRIVATE_KEY, or neither");
  if (!subject || !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/.test(subject)) throw new Error("PUSH_SUBJECT must be the product's https web address");
  return { publicKey, privateKey, subject };
}

export function createAlerts(pool: Pool, keys: VapidKeys, log: (line: string) => void = () => {}) {
  const port: AlertsPort = {
    async settings({ userId, sessionHash }) {
      const device = await deviceOf(pool, userId, sessionHash);
      return { enabled: true, publicKey: keys.publicKey, preferences: await preferencesOf(pool, userId), endpoint: device?.endpoint ?? null };
    },
    async save(userId, preferences) {
      await savePreferences(pool, userId, preferences);
      return { ok: true };
    },
    async add({ userId, sessionHash }, device) {
      if (!endpointAllowed(device.endpoint) || !keysAllowed(device.p256dh, device.auth)) throw new Refusal("REQUEST_INVALID", { field: "endpoint" });
      await subscribe(pool, userId, sessionHash, device);
      return { ok: true };
    },
    async remove(userId, endpoint) {
      await unsubscribe(pool, userId, endpoint);
      return { ok: true };
    },
    async test({ userId, sessionHash }) {
      const device = await deviceOf(pool, userId, sessionHash);
      if (!device) throw new Refusal("RESOURCE_NOT_FOUND");
      await raiseTest(pool, userId, device.id);
      return { ok: true };
    },
  };
  return { port, worker: createAlertsWorker({ pool, send: webPushSender(keys), log }) };
}
