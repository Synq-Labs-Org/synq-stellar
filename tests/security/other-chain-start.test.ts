/** What scripts/try/start.ts gives each service for money from another chain. Nothing is started. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { Keypair } from "../../packages/identity/test/sdk.ts";
import { alertEnv, otherChains, services, type ServiceKey } from "../../scripts/try/start.ts";

const NAMES: ServiceKey[] = ["sponsor", "agent", "execution", "relayer", "keeper", "payments", "upkeep", "groupKeeper", "groupAgentSource"];
const keys = Object.fromEntries(NAMES.map((n) => [n, Keypair.random()])) as Record<ServiceKey, Keypair>;
const at = { origin: "http://localhost:1", apiPort: 2, webPort: 3, queue: "q", web: new URL("file:///web/"), vite: "vite", built: "built" };
const FLAG = "bridge.arc-testnet-stellar-testnet";
const OUT = "bridge.stellar-testnet-arc-testnet";

describe("starting the app with or without money from other chains", () => {
  it("is as before without OTHER_CHAINS, whatever else is named", () => {
    for (const env of [{}, { ARRIVAL_ROUTES: FLAG }, { DEPARTURE_ROUTES: OUT }, { OTHER_CHAINS: "0", ARRIVAL_ROUTES: FLAG }]) {
      expect(otherChains(env)).toEqual({ wanted: false, apiEnv: {} });
    }
    const made = services(keys, { DATABASE_URL: "d" }, at);
    expect(made.map((s) => s.name)).not.toContain("arrivals");
    expect(made.find((s) => s.name === "api")!.env).not.toHaveProperty("ARRIVAL_ROUTES");
  });

  it("with OTHER_CHAINS=1 passes the switch on only if it was named", () => {
    expect(otherChains({ OTHER_CHAINS: "1" })).toEqual({ wanted: true, apiEnv: {} });
    expect(otherChains({ OTHER_CHAINS: "1", ARRIVAL_ROUTES: FLAG })).toEqual({ wanted: true, apiEnv: { ARRIVAL_ROUTES: FLAG } });
    // In and out are switched on each by its own name.
    expect(otherChains({ OTHER_CHAINS: "1", DEPARTURE_ROUTES: OUT })).toEqual({ wanted: true, apiEnv: { DEPARTURE_ROUTES: OUT } });
    expect(otherChains({ OTHER_CHAINS: "1", ARRIVAL_ROUTES: FLAG, DEPARTURE_ROUTES: OUT }).apiEnv).toEqual({ ARRIVAL_ROUTES: FLAG, DEPARTURE_ROUTES: OUT });
  });

  it("gives the API the alert keys only where their file is, and nothing else that stands in it", () => {
    const folder = mkdtempSync(join(tmpdir(), "sync-alerts-"));
    try {
      const file = pathToFileURL(join(folder, "push.env"));
      expect(alertEnv(file)).toEqual({});
      writeFileSync(file, "PUSH_PUBLIC_KEY=a\nPUSH_PRIVATE_KEY=b\nPUSH_SUBJECT=https://example.org\nDATABASE_URL=other\n");
      expect(alertEnv(file)).toEqual({ PUSH_PUBLIC_KEY: "a", PUSH_PRIVATE_KEY: "b", PUSH_SUBJECT: "https://example.org" });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("gives the arrivals worker its own account, which upkeep must never use", () => {
    const arrivals = Keypair.random();
    const made = services({ ...keys, arrivals }, { DATABASE_URL: "d" }, at, { ARRIVAL_ROUTES: FLAG });
    const worker = made.find((s) => s.name === "arrivals")!;
    expect(worker.args[0]).toMatch(/workers\/arrivals\/src\/main\.ts$/);
    expect(worker.env).toEqual({ DATABASE_URL: "d", ARRIVAL_RELAYER_SECRET_KEY: arrivals.secret() });
    expect(made.find((s) => s.name === "workflow")!.env.STORAGE_UPKEEP_FORBIDDEN!.split(",")).toContain(arrivals.publicKey());
    expect(made.filter((s) => Object.values(s.env).includes(arrivals.secret())).map((s) => s.name)).toEqual(["arrivals"]);
    expect(made.find((s) => s.name === "api")!.env.ARRIVAL_ROUTES).toBe(FLAG);
  });
});
