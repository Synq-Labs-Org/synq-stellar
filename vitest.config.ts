import { randomBytes } from "node:crypto";
import { defineConfig } from "vitest/config";
import { testDatabaseUrl } from "./packages/ledger/test/url.ts";

/** Live tests that sign and send testnet transactions. A broad file filter must never start them by accident. */
const SENDS = [
  "tests/live/identity/p02.live.test.ts", "tests/integration/soroswap/dca.live.test.ts",
  "tests/integration/identity-api/api.live.test.ts",
];

export default defineConfig({
  test: {
    include: ["{apps,packages,plugins,workers,tests}/**/*.test.{ts,tsx}"],
    exclude: ["**/node_modules/**", ...(process.env.SYNC_SEND_TESTNET === "1" ? [] : SENDS)],
    testTimeout: 15000,
    env: {
      // A throwaway key for this run, inherited by the processes tests start.
      SIGNED_BYTES_KEYS: `test:${randomBytes(32).toString("base64")}`,
      // Never the server the app itself runs on (55439): with nothing set, tests look for one of their own.
      SYNC_TEST_DATABASE_URL: testDatabaseUrl(),
    },
  },
});
