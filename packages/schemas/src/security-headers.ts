/**
 * The single security-header policy shared by the web app (built and dev) and the API.
 * Keep STELLAR_TESTNET_RPC_ORIGIN equal to the origin of NODE_URL in apps/web/src/lib/chain-read.ts.
 */
export const STELLAR_TESTNET_RPC_ORIGIN = "https://soroban-testnet.stellar.org";

export const PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "hid=()",
  "serial=()",
  "bluetooth=()",
  "publickey-credentials-get=(self)",
  "publickey-credentials-create=(self)",
].join(", ");

const COMMON_COMPANIONS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": PERMISSIONS_POLICY,
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
} as const;

function serializeCsp(directives: ReadonlyArray<readonly [string, string]>): string {
  return directives.map(([name, value]) => `${name} ${value}`).join("; ");
}

/** Strict CSP for the built web app (vite preview and scripts/try/start.ts). */
export const PAGE_CONTENT_SECURITY_POLICY = serializeCsp([
  ["default-src", "'none'"],
  // 'wasm-unsafe-eval' allows WebAssembly to be compiled (the private prover) and no JavaScript eval.
  ["script-src", "'self' 'wasm-unsafe-eval'"],
  ["style-src", "'self'"],
  ["img-src", "'self'"],
  ["font-src", "'self'"],
  ["connect-src", `'self' ${STELLAR_TESTNET_RPC_ORIGIN}`],
  ["worker-src", "'self'"],
  // The install file of the app itself.
  ["manifest-src", "'self'"],
  ["frame-src", "'none'"],
  ["object-src", "'none'"],
  ["base-uri", "'none'"],
  ["form-action", "'self'"],
  ["frame-ancestors", "'none'"],
  ["require-trusted-types-for", "'script'"],
]);

/** Headers sent on every page and error response of the built web app. */
export const PAGE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": PAGE_CONTENT_SECURITY_POLICY,
  ...COMMON_COMPANIONS,
};

/**
 * Looser CSP used only by Vite's development server:
 * - @vitejs/plugin-react injects an inline React Refresh preamble script
 * - Vite injects stylesheets via <style> tags during HMR
 * - Vite HMR connects over a WebSocket to the local dev server port
 */
export function devPageSecurityHeaders(port: number): Readonly<Record<string, string>> {
  const hmr = `ws://localhost:${port} ws://127.0.0.1:${port}`;
  return {
    "content-security-policy": serializeCsp([
      ["default-src", "'none'"],
      ["script-src", "'self' 'unsafe-inline' 'wasm-unsafe-eval'"],
      ["style-src", "'self' 'unsafe-inline'"],
      ["img-src", "'self'"],
      ["font-src", "'self'"],
      ["connect-src", `'self' ${STELLAR_TESTNET_RPC_ORIGIN} ${hmr}`],
      ["worker-src", "'self'"],
      ["manifest-src", "'self'"],
      ["frame-src", "'none'"],
      ["object-src", "'none'"],
      ["base-uri", "'none'"],
      ["form-action", "'self'"],
      ["frame-ancestors", "'none'"],
    ]),
    ...COMMON_COMPANIONS,
  };
}

/** CSP for API JSON, error and SSE responses. */
export const API_CONTENT_SECURITY_POLICY = "frame-ancestors 'none'";

/** CSP for user-uploaded photos served from the API: never anything but an image. */
export const PHOTO_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** Headers sent on every API answer, refusal, error page and SSE stream. */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": API_CONTENT_SECURITY_POLICY,
  ...COMMON_COMPANIONS,
};
