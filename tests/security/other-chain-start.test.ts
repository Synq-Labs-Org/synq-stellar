/** What scripts/try/start.ts gives each service for money from another chain. Nothing is started. */
import { describe, expect, it } from "vitest";
import { Keypair } from "../../packages/identity/test/sdk.ts";
import { otherChains, services, type ServiceKey } from "../../scripts/try/start.ts";

const NAMES: ServiceKey[] = ["sponsor", "agent", "execution", "relayer", "keeper", "payments", "upkeep", "groupKeeper", "groupAgentSource"];
const keys = Object.fromEntries(NAMES.map((n) => [n, Keypair.random()])) as Record<ServiceKey, Keypair>;
const at = { origin: "http://localhost:1", apiPort: 2, webPort: 3, queue: "q", web: new URL("file:///web/"), vite: "vite", built: "built" };
const FLAG = "bridge.arc-testnet-stellar-testnet";

describe("starting the app with or without money from other chains", () => {
  it("is as before without OTHER_CHAINS, whatever else is named", () => {
    for (const env of [{}, { ARRIVAL_ROUTES: FLAG }, { OTHER_CHAINS: "0", ARRIVAL_ROUTES: FLAG }]) {
      expect(otherChains(env)).toEqual({ wanted: false, apiEnv: {} });
    }
    const made = services(keys, { DATABASE_URL: "d" }, at);
    expect(made.map((s) => s.name)).not.toContain("arrivals");
    expect(made.find((s) => s.name === "api")!.env).not.toHaveProperty("ARRIVAL_ROUTES");
  });

  it("with OTHER_CHAINS=1 passes the switch on only if it was named", () => {
    expect(otherChains({ OTHER_CHAINS: "1" })).toEqual({ wanted: true, apiEnv: {} });
    expect(otherChains({ OTHER_CHAINS: "1", ARRIVAL_ROUTES: FLAG })).toEqual({ wanted: true, apiEnv: { ARRIVAL_ROUTES: FLAG } });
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
