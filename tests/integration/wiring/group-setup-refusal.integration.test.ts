/** What a member is told when the sponsor refuses to pay for the group's contracts. Real Postgres; the deployer is a FIXTURE. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { groupPort } from "../../../apps/api/src/adapters/group.ts";
import type { ContractDeployer } from "../../../apps/api/src/contract-deployer.ts";
import { publicError } from "../../../apps/api/src/errors.ts";
import type { ChainClient } from "../../../packages/chain-stellar/src/index.ts";
import { Refusal } from "../../../packages/domain/src/index.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const user = randomUUID(), group = randomUUID();
beforeAll(async () => {
  db = await temporaryDatabase();
  await db.pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1, 'Ada', $2, $3)", [user, "33".repeat(32), fixtureContract("ada")]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'Fund',$3)", [group, "11".repeat(32), user]);
  await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE')", [group, user]);
});
afterAll(async () => { await db.drop(); });

const refusedWith = (code: string) => {
  const deployer = {
    addressOf: (salt: Buffer) => fixtureContract(salt.toString("hex")),
    deploy: async () => { throw new Refusal(code); },
  } as unknown as ContractDeployer;
  return groupPort({ pool: db.pool, client: {} as ChainClient, pins: GROUP_WASM_PINS, asset: fixtureContract("usdc"), deployer })
    .deploy(user, group, "session").then(() => null, publicError);
};

describe("setting up the group's contracts", () => {
  it.each([
    ["SPONSOR_QUOTA_EXCEEDED", "QUOTA_EXCEEDED"], ["FEE_CAP_EXCEEDED", "FEE_CEILING_EXCEEDED"], ["SEQUENCE_LANE_BUSY", "RATE_LIMITED"],
  ])("tells the member about %s", async (code, shown) => {
    expect(await refusedWith(code)).toEqual({ code: shown, field: code });
  });

  it("keeps any other refusal internal", async () => {
    expect(await refusedWith("ENVELOPE_MISMATCH")).toEqual({ code: "INTERNAL" });
  });
});
