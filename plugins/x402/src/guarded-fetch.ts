/** One GET, no redirects, no private addresses unless named, bounded size and time. */
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Refusal } from "@sync-stellar/domain";

const blocked = new BlockList();
for (const [net, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(net, prefix, "ipv4");
// Only global unicast 2000::/3 is public; these are the special ranges inside it.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const special6 = new BlockList();
for (const [net, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special6.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  // Mapped, NAT64, link-local, unique-local and loopback all fall outside 2000::/3.
  if (family === 6) return global6.check(address, "ipv6") && !special6.check(address, "ipv6");
  return false;
}

export interface FetchPolicy {
  /** Exact "host:port" of developer-run services that may be private, and may use plain http. */
  readonly allowPrivate?: readonly string[];
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly resolve?: (host: string) => Promise<readonly string[]>;
}

export interface HttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

export type GuardedGet = (url: string, headers?: Record<string, string>) => Promise<HttpResult>;

const defaultResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((a) => a.address);

export function createGuardedGet(policy: FetchPolicy = {}): GuardedGet {
  const maxBytes = policy.maxBytes ?? 256 * 1024;
  const timeoutMs = policy.timeoutMs ?? 30_000;
  return async (url, headers = {}) => {
    const target = new URL(url);
    if (target.username || target.password) throw new Refusal("URL_REFUSED", { reason: "credentials" });
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    const exempt = policy.allowPrivate?.includes(`${target.hostname}:${port}`) ?? false;
    if (target.protocol !== "https:" && !(exempt && target.protocol === "http:")) {
      throw new Refusal("URL_REFUSED", { reason: "scheme" });
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : await (policy.resolve ?? defaultResolve)(host);
    const address = addresses[0];
    if (address === undefined || (!exempt && !addresses.every(isPublicAddress))) {
      throw new Refusal("ADDRESS_REFUSED", { host });
    }
    const signal = AbortSignal.timeout(timeoutMs);
    return new Promise<HttpResult>((resolve, reject) => {
      const request = (target.protocol === "https:" ? https : http).request(target, {
        method: "GET", headers, signal, agent: false, maxHeaderSize: 32 * 1024,
        // Connect to the address that was checked, so a second DNS answer cannot redirect the request.
        lookup: (_name, options, callback) => {
          const family = isIP(address);
          if (options.all) (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }]);
          else callback(null, address, family);
        },
      }, (response) => {
        const status = response.statusCode ?? 0;
        const fail = (code: string) => { response.destroy(); reject(new Refusal(code, { status: String(status) })); };
        if (status >= 300 && status < 400) return fail("REDIRECT_REFUSED");
        if (Number(response.headers["content-length"] ?? 0) > maxBytes) return fail("BODY_TOO_LARGE");
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) fail("BODY_TOO_LARGE");
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => resolve({
          status, body: Buffer.concat(chunks),
          headers: Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v ?? ""])),
        }));
      });
      request.on("error", reject);
      request.end();
    });
  };
}
