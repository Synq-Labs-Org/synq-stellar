/**
 * The files a phone reads to tie a native app to this domain: Apple's app-site association and Android's asset links.
 * Built from configuration alone. With no app identifiers configured neither route exists, so both answer 404. A value
 * that is not well formed stops the start: a half-right file is worse than none.
 *
 *   APPLE_APP_IDS  comma separated `TEAMID.bundle.id`
 *   ANDROID_APPS   comma separated `package.name=AA:BB:...` (SHA-256 of the signing certificate); repeat a package for
 *                  a second certificate
 */
import type { FastifyInstance } from "fastify";

/** The links an installed app may open. The path is always the root: everything else is after `#`, which no server sees. */
const LINKS = ["/invite/*", "/wallet/payments/*", "/wallet/requests/*", "/wallet/receipts/*"];

const APPLE_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PACKAGE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i;
const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

const listed = (value: string | undefined): string[] => (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);

export function associationFiles(env: Readonly<Record<string, string | undefined>>): { apple: object | null; android: object[] | null } {
  const apple = listed(env.APPLE_APP_IDS);
  if (!apple.every((id) => APPLE_ID.test(id))) throw new Error("APPLE_APP_IDS holds something that is not TEAMID.bundle.id");
  const android = new Map<string, string[]>();
  for (const entry of listed(env.ANDROID_APPS)) {
    const [name = "", fingerprint = "", ...rest] = entry.split("=");
    if (rest.length || !PACKAGE.test(name) || !FINGERPRINT.test(fingerprint)) {
      throw new Error("ANDROID_APPS holds something that is not package.name=SHA-256 certificate fingerprint");
    }
    android.set(name, [...(android.get(name) ?? []), fingerprint]);
  }
  return {
    apple: apple.length ? {
      webcredentials: { apps: apple },
      applinks: { details: [{ appIDs: apple, components: LINKS.map((fragment) => ({ "/": "/", "#": fragment })) }] },
    } : null,
    android: android.size ? [...android].map(([name, fingerprints]) => ({
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: name, sha256_cert_fingerprints: fingerprints },
    })) : null,
  };
}

export function wellKnown(app: FastifyInstance, env: Readonly<Record<string, string | undefined>> = process.env): void {
  const { apple, android } = associationFiles(env);
  // Both platforms want the JSON itself at the exact address: no redirect, no session.
  if (apple) app.get("/.well-known/apple-app-site-association", (_request, reply) => reply.type("application/json").send(JSON.stringify(apple)));
  if (android) app.get("/.well-known/assetlinks.json", (_request, reply) => reply.type("application/json").send(JSON.stringify(android)));
}
