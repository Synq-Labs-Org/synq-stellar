/**
 * Hardened HTTPS fetcher for public market data.
 * Rules: fixed host allowlist, HTTPS only, time and byte-size limits, no redirects to another host,
 * no private/loopback/link-local IP addresses, generic User-Agent (nothing about the owner or project).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ALLOWED_HOSTS } from "./pins.ts";

export const GENERIC_USER_AGENT = "Mozilla/5.0";
export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const TOML_MAX_BYTES = 100 * 1024;

export class SafeFetchError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

export interface LookupResult {
  readonly address: string;
  readonly family: number;
}

export interface SafeFetchOptions {
  readonly allowedHosts?: ReadonlySet<string>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly fetchFn?: typeof fetch;
  readonly lookupFn?: (hostname: string) => Promise<readonly LookupResult[]>;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/** The eight 16-bit groups of an IPv6 address, or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address.split("%")[0]!;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[2]!.split(".").map(Number) as [number, number, number, number];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(gap, 0)).fill("0"), ...right].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

const embeddedIpv4 = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** True for anything that is not an ordinary public address. */
export function isPrivateIp(address: string): boolean {
  const clean = address.trim().toLowerCase();
  const kind = isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind !== 6) return true;
  const g = ipv6Groups(clean);
  if (!g) return true;
  const [a, b, c, d, e, f, hi, lo] = g as [number, number, number, number, number, number, number, number];
  const zero = (...parts: number[]) => parts.every((p) => p === 0);
  // An IPv4 address carried inside an IPv6 one (mapped, or translated by the network) is judged as itself.
  if (zero(a, b, c, d, e) && f === 0xffff) return isPrivateIpv4(embeddedIpv4(hi, lo));
  if (a === 0x64 && b === 0xff9b && zero(c, d, e, f)) return isPrivateIpv4(embeddedIpv4(hi, lo));
  // Otherwise only global unicast (2000::/3), without its tunnel and documentation blocks.
  if ((a & 0xe000) !== 0x2000) return true;
  return a === 0x2002 || (a === 0x2001 && (b === 0 || b === 0x0db8));
}

/** Refuses a name that resolves to nothing, or to any private address. */
export async function assertPublicHost(
  host: string,
  lookupFn: (hostname: string) => Promise<readonly LookupResult[]> = defaultLookup,
): Promise<void> {
  if (isIP(host) !== 0) {
    if (isPrivateIp(host)) throw new SafeFetchError("PRIVATE_IP", host);
    return;
  }
  const resolved = await lookupFn(host).catch(() => {
    throw new SafeFetchError("DNS_FAILED", host);
  });
  if (resolved.length === 0) throw new SafeFetchError("DNS_EMPTY", host);
  if (resolved.some((r) => isPrivateIp(r.address))) throw new SafeFetchError("PRIVATE_IP", host);
}

const defaultLookup = (hostname: string): Promise<readonly LookupResult[]> =>
  dnsLookup(hostname, { all: true, verbatim: true });

export function checkUrlAllowed(rawUrl: string, allowedHosts: ReadonlySet<string> = ALLOWED_HOSTS): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeFetchError("INVALID_URL");
  }
  if (url.protocol !== "https:") throw new SafeFetchError("NOT_HTTPS");
  if (url.username || url.password) throw new SafeFetchError("CREDENTIALS_IN_URL");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new SafeFetchError("PRIVATE_HOST");
  }
  if (isIP(host) !== 0 && isPrivateIp(host)) throw new SafeFetchError("PRIVATE_IP");
  if (!allowedHosts.has(host)) throw new SafeFetchError("HOST_NOT_ALLOWED", host);
  if (url.port && url.port !== "443") throw new SafeFetchError("PORT_NOT_ALLOWED");
  return url;
}

async function readBoundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new SafeFetchError("RESPONSE_TOO_LARGE");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SafeFetchError("RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (signal.aborted) throw new SafeFetchError("TIMEOUT");
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  // A cancelled read ends like a finished one, so ask the clock, not the stream.
  if (signal.aborted) throw new SafeFetchError("TIMEOUT");
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function safeFetchText(rawUrl: string, options: SafeFetchOptions = {}): Promise<{ status: number; text: string; url: string }> {
  const allowedHosts = options.allowedHosts ?? ALLOWED_HOSTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetchFn = options.fetchFn ?? fetch;

  const initial = checkUrlAllowed(rawUrl, allowedHosts);
  const initialHost = initial.hostname.toLowerCase();
  let current = initial;

  for (let hop = 0; hop <= 2; hop++) {
    const host = current.hostname.toLowerCase();
    if (host !== initialHost) throw new SafeFetchError("REDIRECT_OTHER_HOST", host);
    await assertPublicHost(host, options.lookupFn);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new SafeFetchError("TIMEOUT")), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchFn(current.toString(), {
          method: "GET",
          redirect: "manual",
          headers: { "User-Agent": GENERIC_USER_AGENT, Accept: "application/json, text/plain, */*" },
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) throw new SafeFetchError("TIMEOUT");
        throw new SafeFetchError("FETCH_FAILED", String((error as Error)?.message ?? error).split("\n")[0]);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) throw new SafeFetchError("REDIRECT_NO_LOCATION");
        const next = checkUrlAllowed(new URL(location, current).toString(), allowedHosts);
        if (next.hostname.toLowerCase() !== initialHost) {
          throw new SafeFetchError("REDIRECT_OTHER_HOST", next.hostname);
        }
        current = next;
        continue;
      }

      const text = await readBoundedText(response, maxBytes, controller.signal);
      return { status: response.status, text, url: current.toString() };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new SafeFetchError("TOO_MANY_REDIRECTS");
}

export async function safeFetchJson(rawUrl: string, options: SafeFetchOptions = {}): Promise<unknown> {
  const { status, text } = await safeFetchText(rawUrl, options);
  if (status !== 200) throw new SafeFetchError("HTTP_STATUS", String(status));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SafeFetchError("INVALID_JSON");
  }
}
