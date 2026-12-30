/**
 * Writes `signed.json`: the unit tests' fixtures of real signed bytes (stellar-sdk and the server's own digest), which
 * cannot run in a browser. The book's stories give these to the app, so that its checks run as they do in the app.
 *
 *   npx tsx apps/web/.storybook/fixtures/make.ts
 */
import { writeFileSync } from "node:fs";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "../../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import {
  LEGACY_CONTRACTS, legacyMandate, legacyNodeEntries, legacyPrepared, MEMBER, signedFor, VAULT, MANDATE, POOL,
} from "../../test/approval-fixtures.ts";
import { GROUP } from "../../test/helpers.ts";
import { PINS, NOW, world } from "../../test/payment-fixtures.ts";
import { SWAP_PINS, swapWorld } from "../../test/swap-fixtures.ts";

const LATE = Date.UTC(2099, 0, 1);
const address = (value: string) => ({ name: "member", type: "address" as const, value });
/** An approval the app rebuilds and accepts: the call, its entry and the digest. */
const operation = (kind: "PAUSE" | "AGENT_REVOKE" | "REDEEM_CANCEL", contract: string, fn: string, args: { name: string; type: "address" | "u64"; value: string }[]) => {
  const invocation = { contract, function: fn, args, subInvocations: [] };
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind, groupId: GROUP, networkId: legacyPrepared(LATE).networkId, invocation,
    summary: `${fn} as ${MEMBER}`, expiresAt: new Date(LATE).toISOString(), ...signedFor(invocation),
  };
};

const payments = Object.fromEntries((["pay", "create", "wallet", "deposit"] as const).map((kind) => {
  const { payload, payment, asked, context } = world(kind);
  return [kind, { payload, payment, asked, context }];
}));

/** One classic payment a linked wallet would sign, fixed keys, live for five minutes from the fixtures' time. */
const walletSend = (amount: string) => {
  const source = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
  const destination = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
  const from = Math.floor(NOW / 1000);
  const unsignedXdr = new TransactionBuilder(new Account(source, "4"), { fee: "10000", networkPassphrase: Networks.TESTNET, timebounds: { minTime: from, maxTime: from + 300 } })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount })).build().toXdr();
  return { source, destination, unsignedXdr };
};

writeFileSync(new URL("signed.json", import.meta.url), `${JSON.stringify({
  now: NOW,
  member: MEMBER, vault: VAULT, pool: POOL,
  contracts: LEGACY_CONTRACTS,
  nodeEntries: await legacyNodeEntries().valueOf(),
  mandate: legacyMandate(LATE),
  mandateApproval: legacyPrepared(LATE),
  pause: operation("PAUSE", MANDATE, "pause", [address(MEMBER)]),
  revoke: operation("AGENT_REVOKE", MANDATE, "revoke_agent", [address(MEMBER)]),
  cancel: operation("REDEEM_CANCEL", VAULT, "cancel_redeem", [address(MEMBER), { name: "id", type: "u64", value: "7" }]),
  paymentPins: PINS, payments,
  swapPins: SWAP_PINS, swap: swapWorld(),
  walletSend: walletSend("1.5000000"), walletSendOther: walletSend("99.0000000"),
}, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v), 1)}\n`);
