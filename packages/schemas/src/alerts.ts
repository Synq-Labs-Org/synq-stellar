/** Alerts on a member's own devices. Browser-safe. */
import { z } from "zod";

export const alertPreferencesSchema = z.strictObject({ money: z.boolean(), votes: z.boolean(), goals: z.boolean(), messages: z.boolean() });
/** What `PushSubscription.toJSON()` gives. The server calls only a push service's own address. */
export const alertDeviceSchema = z.strictObject({
  endpoint: z.string().min(1).max(2000),
  p256dh: z.string().min(1).max(100),
  auth: z.string().min(1).max(40),
});
export const alertSettingsSchema = z.object({
  enabled: z.boolean(),
  /** The server's public sending key, or null where this server sends no alerts. */
  publicKey: z.string().nullable(),
  preferences: alertPreferencesSchema,
  /** The address this sign-in asked for alerts at, if it did. */
  endpoint: z.string().nullable(),
});
const ok = z.object({ ok: z.literal(true) });

const mine = { auth: "session", bounded: true } as const;
export const alertRoutes = {
  alertSettings: { ...mine, method: "GET", path: "/v1/alerts", summary: "Whether this server sends alerts, and what the actor chose", response: alertSettingsSchema },
  saveAlertPreferences: { ...mine, method: "POST", path: "/v1/alerts/preferences", summary: "Choose the kinds of alert; security alerts stay on", body: alertPreferencesSchema, response: ok, replay: "rerun" },
  addAlertDevice: { ...mine, method: "POST", path: "/v1/alerts/devices", summary: "Send alerts to this device, until it is signed out", body: alertDeviceSchema, response: ok, replay: "none" },
  removeAlertDevice: { ...mine, method: "POST", path: "/v1/alerts/devices/remove", summary: "Stop sending alerts to a device", body: z.strictObject({ endpoint: z.string().min(1).max(2000) }), response: ok, replay: "none" },
  testAlert: { ...mine, method: "POST", path: "/v1/alerts/test", summary: "Send a test to this device, at most once a minute", body: z.strictObject({}), response: ok, replay: "none" },
} as const;

export type AlertPreferences = z.infer<typeof alertPreferencesSchema>;
export type AlertDevice = z.infer<typeof alertDeviceSchema>;
export type AlertSettings = z.infer<typeof alertSettingsSchema>;
