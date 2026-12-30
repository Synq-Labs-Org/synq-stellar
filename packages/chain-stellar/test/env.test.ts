import { describe, expect, it } from "vitest";
import { chainEnvShape, databaseEnvShape, loadEnv, sponsorEnvShape } from "../src/index.ts";

describe("P01-T05 secret failure", () => {
  const shape = { ...chainEnvShape, ...databaseEnvShape, ...sponsorEnvShape };

  it("names each missing variable", () => {
    expect(() => loadEnv(shape, { STELLAR_RPC_URL: "" })).toThrow(
      "ENV_INVALID missing=[STELLAR_RPC_URL, STELLAR_NETWORK_PASSPHRASE, DATABASE_URL, SPONSOR_SECRET_KEY] invalid=[]");
  });

  it("never carries a value, even an invalid one", () => {
    const secret = "not-a-key-but-still-secret-9f3a";
    let thrown: unknown;
    try {
      loadEnv(shape, { SPONSOR_SECRET_KEY: secret, DATABASE_URL: "hunter2-password", STELLAR_RPC_URL: "https://x.invalid" });
    } catch (error) {
      thrown = error;
    }
    const text = `${String(thrown)} ${JSON.stringify(thrown)} ${(thrown as Error).stack}`;
    expect(text).toContain("invalid=[DATABASE_URL, SPONSOR_SECRET_KEY]");
    expect(text).toContain("missing=[STELLAR_NETWORK_PASSPHRASE]");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("hunter2");
  });
});
