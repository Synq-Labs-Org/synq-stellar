/**
 * Sends one encrypted message to a browser's push service (RFC 8030, 8291, 8292, by the `web-push` library). The address
 * comes from the browser, so only the push services themselves are ever called: a member cannot make this server reach
 * anything else, inside its network or out.
 */
import webpush from "web-push";

/** Chrome and Android, Firefox, Safari and iPhone, Edge and Windows. */
const HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
const SUFFIXES = [".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"];

export function endpointAllowed(endpoint: string): boolean {
  if (endpoint.length > 2000) return false;
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
  const host = url.hostname;
  return HOSTS.includes(host) || SUFFIXES.some((s) => host.endsWith(s) && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host));
}

/** A browser's keys: an uncompressed P-256 point and 16 bytes, both base64url. */
export function keysAllowed(p256dh: string, auth: string): boolean {
  const point = Buffer.from(p256dh, "base64url");
  return /^[A-Za-z0-9_-]+$/.test(p256dh) && point.length === 65 && point[0] === 4
    && /^[A-Za-z0-9_-]+$/.test(auth) && Buffer.from(auth, "base64url").length === 16;
}

export interface VapidKeys { readonly publicKey: string; readonly privateKey: string; readonly subject: string }

/** GONE: the browser dropped the address. RETRY: the service was busy or unreachable. FAILED: asking again will not help. */
export type Sent = "SENT" | "GONE" | "RETRY" | "FAILED";
export type Send = (device: { endpoint: string; p256dh: string; auth: string }, payload: string, urgent: boolean) => Promise<Sent>;

export function webPushSender(keys: VapidKeys, deliver: typeof webpush.sendNotification = webpush.sendNotification): Send {
  return async (device, payload, urgent) => {
    if (!endpointAllowed(device.endpoint) || !keysAllowed(device.p256dh, device.auth)) return "GONE";
    try {
      await deliver({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload, {
        vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
        contentEncoding: "aes128gcm", TTL: 86_400, urgency: urgent ? "high" : "normal", timeout: 10_000,
      });
      return "SENT";
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return "GONE";
      return status === undefined || status === 429 || status >= 500 ? "RETRY" : "FAILED";
    }
  };
}

export const makeKeys = (): { publicKey: string; privateKey: string } => webpush.generateVAPIDKeys();
