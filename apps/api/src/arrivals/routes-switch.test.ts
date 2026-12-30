/** The server is started for real, and must stop before it reaches a database or a network. */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));
const FLAG = "bridge.arc-testnet-stellar-testnet";

const start = (env: Record<string, string>) => spawnSync(process.execPath, [MAIN], {
  env: { PATH: process.env.PATH ?? "", DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", PUBLIC_ORIGIN: "http://localhost:1", ...env },
  encoding: "utf8", timeout: 40_000,
});

describe("a wrong ARRIVAL_ROUTES stops the server", () => {
  it.each([
    ["an unknown name", { ARRIVAL_ROUTES: "arc" }, 'no route is named "arc"'],
    ["a blocked pair", { ARRIVAL_ROUTES: "bridge.avalanche-stellar-testnet" }, "cannot be opened"],
    ["another network", { ARRIVAL_ROUTES: FLAG, STELLAR_NETWORK_PASSPHRASE: "Public Global Stellar Network ; September 2015" }, "not Stellar testnet"],
  ])("on %s", (_name, env, said) => {
    const run = start(env);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(said);
  });
});
