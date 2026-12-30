/**
 * Writes `signed.json` for the Money tab's stories: real signed bytes built with the unit tests' fixtures (stellar-sdk
 * and the server's digest, which cannot run in a browser), so that the app's checks run in the book as in the app.
 *
 *   npx tsx apps/web/src/views/group/money-tab/story-data/make.ts
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { xdr } from "../../../../../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import {
  address, assetNodeEntries, bytes, HOLDER, i128, MANDATE, MEMBER, NOW, OTHER_CONTRACT, payloadOf, PINS, POOL, SECONDS, transfer, treeOf, u32, u64, VAULT, type Tree,
} from "../../../../../test/asset-groups-fixtures.ts";
import { AGENT, firstParams } from "../../../../../test/asset-groups-terms-fixtures.ts";
import { GROUP } from "../../../../../test/helpers.ts";
import { TESTNET_NETWORK_ID } from "../../../../lib/network.ts";
import { TOKENS } from "../../../../lib/pins.ts";

const OP = "44".repeat(32);
const rules = Buffer.from(firstParams().toXdr());
const hash = createHash("sha256").update(rules).digest("hex");
const at = (seconds: number): string => new Date((SECONDS + seconds) * 1000).toISOString();

const operation = (kind: string, tree: Tree, consent: object) => {
  const made = payloadOf(tree);
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind, groupId: GROUP, networkId: TESTNET_NETWORK_ID,
    invocation: { contract: tree.contract, function: tree.fn, args: [], subInvocations: [] }, summary: "Example",
    signingPayload: made.challenge, expiresAt: made.expiresAt, rpId: "localhost", credentialId: "AQI",
    allowCredentials: [{ type: "public-key", id: "AQI" }],
    authorization: { unsignedEntry: made.unsignedEntry, contextRuleIds: made.contextRuleIds, networkPassphrase: made.networkPassphrase },
    consent: {
      signatureExpirationLedger: 2000, deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null,
      minSharesAtoms: null, minAmounts: null, rulesHash: null, allowPriced: null, ...consent,
    },
    terms: null,
  };
};

/* Half of a member's 40 shares: 96 USDC and 240 XLM, at least 99% of each. */
const shares = 200_000_000n;
const min = [950_400_000n, 2_376_000_000n] as const;
const exitTree: Tree = { ...treeOf("redeem_in_kind"), args: [address(MEMBER), i128(shares), i128(min[0]), i128(min[1]), xdr.ScVal.scvVec([]), bytes(OP)] };
/* The same half with the pool given up: only the cash of USDC, 60 of the 96. */
const lessMin = [594_000_000n, 2_376_000_000n] as const;
const givingTree: Tree = {
  ...exitTree,
  args: [address(MEMBER), i128(shares), i128(lessMin[0]), i128(lessMin[1]),
    xdr.ScVal.scvVec([xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pool"), address(POOL), u32(0)])]), bytes(OP)],
};

/* 40 USDC and 100 XLM in the group's proportion. */
const offered = [400_000_000n, 1_000_000_000n] as const;
const minted = 83_333_333n;
const taken = [400_000_000n, 999_999_996n] as const;
const minShares = (minted * 9950n) / 10_000n;
const base = treeOf("deposit_ratio");
const depositTree: Tree = {
  ...base,
  args: [address(MEMBER), address(MEMBER), i128(offered[0]), i128(offered[1]), i128(minShares), bytes(hash), u64(SECONDS + 600), bytes(OP)],
  sub: [transfer(TOKENS.USDC, taken[0]), transfer(TOKENS.XLM, taken[1])],
};

/* 40 USDC alone, without a price, as a group holding no XLM takes it. */
const oneBase = treeOf("deposit");
const oneTree: Tree = {
  ...oneBase,
  args: [address(MEMBER), address(MEMBER), u32(0), i128(offered[0]), i128(minShares), bytes(hash), u64(SECONDS + 600), bytes(OP), xdr.ScVal.scvBool(false)],
  sub: [transfer(TOKENS.USDC, offered[0])],
};

/* A euro vault: 60 EURC added, under rules that hold the reviewed EURC in the first coin's slot. */
const euroRules = firstParams({ fields: { mode: u32(0), usdc: address(TOKENS.EURC), price: xdr.ScVal.scvVec([]) } });
const euroRulesBytes = Buffer.from(euroRules.toXdr());
const euroHash = createHash("sha256").update(euroRulesBytes).digest("hex");
const euro = 600_000_000n;
const euroLeast = (euro * 9950n) / 10_000n;
const euroTree: Tree = {
  ...oneBase,
  args: [address(MEMBER), address(MEMBER), u32(0), i128(euro), i128(euroLeast), bytes(euroHash), u64(SECONDS + 600), bytes(OP), xdr.ScVal.scvBool(false)],
  sub: [transfer(TOKENS.EURC, euro)],
};

writeFileSync(new URL("signed.json", import.meta.url), `${JSON.stringify({
  now: NOW, group: GROUP, member: MEMBER, holder: HOLDER, pool: POOL, agent: AGENT, pins: PINS,
  contracts: [
    { role: "vault", address: VAULT, wasmHash: PINS.vaultCode, transaction: null },
    { role: "mandate", address: MANDATE, wasmHash: PINS.mandateCode, transaction: null },
    { role: "authority", address: OTHER_CONTRACT, wasmHash: PINS.authorityCode, transaction: null },
  ],
  rules: { hash, paramsXdr: rules.toString("hex") },
  nodeEntries: await assetNodeEntries(),
  exit: operation("REDEEM_IN_KIND", exitTree, { operationId: OP, sharesAtoms: String(shares), minAmounts: { usdcAtoms: String(min[0]), xlmAtoms: String(min[1]) } }),
  exitGiving: operation("REDEEM_IN_KIND", givingTree, { operationId: OP, sharesAtoms: String(shares), minAmounts: { usdcAtoms: String(lessMin[0]), xlmAtoms: String(lessMin[1]) } }),
  deposit: operation("DEPOSIT", depositTree, {
    operationId: OP, deadline: at(600), sharesAtoms: String(minted), maxAmounts: { usdcAtoms: String(offered[0]), xlmAtoms: String(offered[1]) },
    amounts: { usdcAtoms: String(taken[0]), xlmAtoms: String(taken[1]) }, minSharesAtoms: String(minShares), rulesHash: hash,
  }),
  depositOne: operation("DEPOSIT", oneTree, {
    operationId: OP, deadline: at(600), sharesAtoms: String(minted), amounts: { usdcAtoms: String(offered[0]), xlmAtoms: "0" }, minSharesAtoms: String(minShares), rulesHash: hash, allowPriced: false,
  }),
  euroRules: { hash: euroHash, paramsXdr: euroRulesBytes.toString("hex") },
  depositEuro: operation("DEPOSIT", euroTree, {
    operationId: OP, deadline: at(600), sharesAtoms: String(euro), amounts: { usdcAtoms: String(euro), xlmAtoms: "0" }, minSharesAtoms: String(euroLeast), rulesHash: euroHash, allowPriced: false,
  }),
  euroNodeEntries: await assetNodeEntries(undefined, {
    vaultLinks: { mandate: MANDATE, authority: OTHER_CONTRACT, usdc: TOKENS.EURC, xlm: TOKENS.XLM },
    mandateLinks: { vault: VAULT, authority: OTHER_CONTRACT, usdc: TOKENS.EURC, xlm: TOKENS.XLM },
  }),
  quote: { sharesAtoms: String(minted), takes: { usdcAtoms: String(taken[0]), xlmAtoms: String(taken[1]) }, priced: false, band: null, valueAtoms: null, heldAtoms: null },
}, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v), 1)}\n`);
