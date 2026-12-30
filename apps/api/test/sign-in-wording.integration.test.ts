/** What the server really asks a wallet to sign, put through the check the browser makes before the wallet sees it. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyLoginChallenge } from "../../web/src/lib/signIn.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { createWalletLogin } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { createSession, createUser, ORIGIN, sha256 } from "./support.ts";

describe("the server's request to sign and the browser's check of it", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  beforeAll(async () => { db = await temporaryDatabase(); });
  afterAll(() => db.drop());

  it.each(["SEP53_MESSAGE", "SEP10_TRANSACTION"] as const)("agree for every purpose, as %s", async (method) => {
    const service = createWalletLogin({ pool: db.pool, client: new LocalChain().client(), origins: [ORIGIN] });
    const userId = await createUser(db.pool, "Ann");
    const holder = { userId, hash: sha256((await createSession(db.pool, userId)).token) };
    const address = Keypair.random().publicKey();
    const browser = { flow: sha256(randomUUID()), origin: ORIGIN };
    const step = { action: "LINK_WALLET", target: address } as const;
    const base = { address, method, networkPassphrase: TESTNET_PASSPHRASE };
    const asked = [{ ...base, purpose: "SIGN_IN" }, { ...base, purpose: "LINK" }, { ...base, purpose: "STEP_UP", step }] as const;
    for (const input of asked) {
      const made = await service.challenge(browser, input.purpose === "SIGN_IN" ? null : holder, input);
      const challenge = { ...made, expiresAt: made.expiresAt.toISOString() };
      for (const expected of asked) {
        const run = () => verifyLoginChallenge(challenge, { origin: ORIGIN, address, networkPassphrase: TESTNET_PASSPHRASE, purpose: expected.purpose, ...("step" in expected ? { step: expected.step } : {}) });
        if (expected.purpose === input.purpose) expect(run().summary).toContain("moves no money");
        else expect(run).toThrow(/CHALLENGE_REFUSED/);
      }
    }
  });
});
