/** LOCAL_UNIT. Verifies page and Vite security headers come from one strict policy and match what the web app reads. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import viteConfig from "../../apps/web/vite.config.ts";
import { NODE_URL } from "../../apps/web/src/lib/chain-read.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function parseCsp(header: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of header.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const [name, ...values] = tokens;
    map.set(name!.toLowerCase(), values);
  }
  return map;
}

function headerValue(headers: Record<string, string | string[] | undefined> | undefined, name: string): string {
  if (!headers) return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return Array.isArray(v) ? v.join(", ") : (v ?? "");
  }
  return "";
}

const config = viteConfig as {
  server?: { headers?: Record<string, string | string[] | undefined> };
  preview?: { headers?: Record<string, string | string[] | undefined> };
  build?: { assetsInlineLimit?: number | ((filePath: string, content: Buffer) => boolean | undefined) };
};

describe("built page security policy (vite preview)", () => {
  const headers = config.preview?.headers;
  const csp = headerValue(headers, "content-security-policy");
  const directives = parseCsp(csp);

  it("denies everything by default and restricts scripts strictly to self with Trusted Types", () => {
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(directives.get("require-trusted-types-for")).toEqual(["'script'"]);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(directives.get("script-src")?.join(" ")).not.toContain("'unsafe-inline'");
  });

  it("blocks plugins, base overrides, framing, foreign workers, and foreign form submissions", () => {
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'self'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("frame-src")).toEqual(["'none'"]);
    expect(directives.get("worker-src")).toEqual(["'self'"]);
    // The install file of the app itself, and nothing from elsewhere.
    expect(directives.get("manifest-src")).toEqual(["'self'"]);
  });

  it("connects only to self and the exact network node read by the web app, with no wildcards", () => {
    const rpcOrigin = new URL(NODE_URL).origin;
    const connect = directives.get("connect-src") ?? [];
    expect(connect).toEqual(["'self'", rpcOrigin]);
    for (const values of directives.values()) {
      for (const value of values) expect(value).not.toContain("*");
    }
  });

  it("loads images and fonts only from self and disables asset data-URI inlining", () => {
    expect(directives.get("img-src")).toEqual(["'self'"]);
    expect(directives.get("font-src")).toEqual(["'self'"]);
    expect(config.build?.assetsInlineLimit).toBe(0);
  });

  it("does not allow inline <style> elements", () => {
    const style = directives.get("style-src") ?? [];
    const styleElem = directives.get("style-src-elem");
    expect(style).toEqual(["'self'"]);
    if (styleElem) expect(styleElem).toEqual(["'self'"]);
  });

  it("sends companion hardening headers while keeping passkeys working", () => {
    expect(headerValue(headers, "x-frame-options")).toBe("DENY");
    expect(headerValue(headers, "x-content-type-options")).toBe("nosniff");
    expect(headerValue(headers, "referrer-policy")).toBe("no-referrer");
    expect(headerValue(headers, "cross-origin-opener-policy")).toBe("same-origin");
    expect(headerValue(headers, "cache-control")).toBe("no-store");
    const permissions = headerValue(headers, "permissions-policy");
    expect(permissions).toContain("publickey-credentials-get=(self)");
    expect(permissions).toContain("publickey-credentials-create=(self)");
    for (const denied of ["camera=()", "microphone=()", "geolocation=()", "payment=()", "usb=()"]) {
      expect(permissions).toContain(denied);
    }
  });

  it("keeps index.html free of inline scripts and disables Zod JIT before App loads", () => {
    const html = readFileSync(`${ROOT}apps/web/index.html`, "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc=/i);
      expect(body!.trim()).toBe("");
    }
    const main = readFileSync(`${ROOT}apps/web/src/main.tsx`, "utf8");
    expect(main.indexOf("./lib/csp-setup.ts")).toBeGreaterThanOrEqual(0);
    expect(main.indexOf("./lib/csp-setup.ts")).toBeLessThan(main.indexOf("./App.tsx"));
    const setup = readFileSync(`${ROOT}apps/web/src/lib/csp-setup.ts`, "utf8");
    expect(setup).toContain("jitless: true");
  });
});

describe("dev server policy is kept separate from the built app", () => {
  const devCsp = headerValue(config.server?.headers, "content-security-policy");
  const previewCsp = headerValue(config.preview?.headers, "content-security-policy");

  it("sets a policy on Vite dev server that differs from the built app only for dev tooling", () => {
    expect(devCsp).not.toBe("");
    expect(devCsp).not.toBe(previewCsp);
    const devDirectives = parseCsp(devCsp);
    expect(devDirectives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(devDirectives.get("object-src")).toEqual(["'none'"]);
    expect(devDirectives.get("base-uri")).toEqual(["'none'"]);
    expect(devDirectives.get("form-action")).toEqual(["'self'"]);
    expect(devDirectives.get("script-src")?.join(" ")).not.toContain("'unsafe-eval'");
  });

  it("never leaks dev allowances into preview headers", () => {
    const previewDirectives = parseCsp(previewCsp);
    expect(previewDirectives.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(previewDirectives.get("style-src")).toEqual(["'self'"]);
    expect(previewCsp).not.toContain("ws:");
    expect(previewCsp).not.toContain("wss:");
    // WebAssembly only: the JavaScript eval allowance stays out.
    expect(previewCsp.replace("'wasm-unsafe-eval'", "")).not.toContain("eval");
  });
});
