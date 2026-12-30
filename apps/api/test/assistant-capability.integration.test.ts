/** The page learns that Sync's AI is on from the capability list, and only from it, so that off means no request. */
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Assistant } from "../src/assistant/index.ts";
import { call, createActor, createDatabase, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let alice: Actor;
beforeAll(async () => {
  db = await createDatabase();
  alice = await createActor(db.pool, "Alice", StrKey.encodeContract(Buffer.alloc(32, 1)));
});
afterAll(async () => { await db.drop(); });

/** Nothing of it runs here: only whether one was handed to the server. */
const assistant = { register: () => {}, watch: () => {}, afterMessage: () => {}, afterLeft: () => {}, afterErased: () => {} } as unknown as Assistant;

const listed = async (options: Parameters<typeof testServer>[1]) => {
  const app = await testServer(db.pool, options);
  const response = await call(app, alice, "GET", "/v1/capabilities");
  await app.close();
  return { body: response.body, capabilities: response.json().capabilities as { capability: string }[] };
};

describe("the assistant capability", () => {
  it("is one entry more where the AI is on, and the reply is unchanged where it is off", async () => {
    const off = await listed({});
    const on = await listed({ assistant });
    expect(off.body).not.toContain("assistant");
    expect(on.capabilities).toEqual([...off.capabilities, { capability: "assistant", status: "ENABLED" }]);
    expect(off.body).toBe(JSON.stringify({ capabilities: off.capabilities }));
  });
});
