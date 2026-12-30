/**
 * What a one-time address may have the relayer send for it: pay back into the pool, lend in the pinned Blend test pool,
 * bring that back, and close. The address's own signature is what authorizes; the server builds the call from typed fields,
 * and the one sender pays. Nothing kept names the account that asked. With the switch off only the ways home work, and
 * only for an address a group knows one of its private members by.
 */
import { createHash } from "node:crypto";
import { Account, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ledgerMs, credentialsOf, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import {
  accountOperations, assembleRouteTransaction, checkSigned, prepareCall, readAccount, recordRoute, TEST_DOLLAR, verifyTarget, type Prepared, type RouteCall,
  type RouteContext,
} from "@sync-stellar/private-route";
import type {
  PrivateAddressCallPrepare, PrivateAddressCallPrepared, PrivateAddressCallSubmit, PrivateAddressCloseRequest, PrivateAddressCloseSubmit,
  PrivateAddressPrepared, PrivateSend,
} from "@sync-stellar/schemas";
import { walletChain } from "../wallet-send/chain.ts";
import { requireStrongSession } from "./guard.ts";
import type { PersonCounts } from "./limits.ts";
import type { Caller, PrivatePort } from "./port.ts";
import type { Sender } from "./sender.ts";
import { digest } from "./xdr.ts";

const CLOSE_SECONDS = 120;
const FEE_PER_OPERATION = "10000";

export interface OneTimeDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly sender: Sender;
  readonly counts: PersonCounts;
  readonly privatePool: string;
  /** PRIVATE_PREVIEW=1 and the pool is the named one. */
  readonly enabled: boolean;
}
export type OneTimePort = Pick<PrivatePort, "prepareAddressCall" | "addressCall" | "prepareAddressClose" | "closeAddress">;

export function oneTimeCalls(deps: OneTimeDeps): OneTimePort {
  const { pool, client, sender, counts } = deps;
  const chain = walletChain(client);
  const passphrase = client.network.passphrase;
  // Only the pool's address is used to build; what code it runs was checked when the switch went on, and it has no upgrade.
  const context: RouteContext = { groupCode: { vault: "", mandate: "", authority: "" }, privatePool: { address: deps.privatePool, wasmHash: "" } };

  async function allow(caller: Caller, publicKey: string, home: boolean): Promise<void> {
    if (!deps.enabled) {
      const known = home && (await pool.query("SELECT 1 FROM memberships WHERE member_address = $1", [publicKey])).rowCount;
      if (!known) throw new Refusal("ROUTE_NOT_FOUND");
    }
    await requireStrongSession(pool, caller);
  }

  function routeCall({ publicKey, call }: PrivateAddressCallPrepare): { route: RouteCall; prepared: Prepared } {
    const coin = call.asset === 1 ? "XLM" as const : "DOLLAR" as const;
    const route: RouteCall = call.kind === "PAY_IN"
      ? { kind: "pay_in", coin, amount: BigInt(call.amountAtoms), oc: call.oc, sealed: Buffer.from(call.sealed, "hex") }
      : call.kind === "LEND" ? { kind: "lend", coin, amount: BigInt(call.amountAtoms) }
        : { kind: "withdraw", coin, amount: call.amountAtoms === null ? "all" : BigInt(call.amountAtoms) };
    return { route, prepared: prepareCall(publicKey, route, context) };
  }

  /** A node that will not simulate the call means the call would not succeed; no answer at all means nothing is known. */
  const simulating = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Refusal) throw new Refusal(error.detail.field === "simulation" ? "PAYMENT_REFUSED" : error.code, error.detail);
      throw new Refusal("READ_UNAVAILABLE");
    }
  };
  /** Money goes to Blend, or comes from it, only while it runs the reviewed code. */
  const checkPoolCode = async (route: RouteCall) => { if (route.kind !== "pay_in") await simulating(() => verifyTarget(client, route, context)); };

  function closing(input: PrivateAddressCloseRequest, sequence: bigint, maxTime: number) {
    const builder = new TransactionBuilder(new Account(sender.relayer, sequence.toString()), {
      fee: FEE_PER_OPERATION, networkPassphrase: passphrase, timebounds: { minTime: maxTime - CLOSE_SECONDS, maxTime },
    });
    for (const op of accountOperations("close", { account: input.publicKey, trustlines: input.dollar ? [TEST_DOLLAR] : [] }, sender.relayer)) builder.addOperation(op);
    return builder.build();
  }
  /** Closing sends whatever XLM is left to the relayer, so there must be none, nor anything else of value. */
  async function requireEmpty(publicKey: string): Promise<void> {
    const found = await readAccount(client, publicKey).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
    if (!found.exists) throw new Refusal("PAYMENT_ALREADY_MADE", { field: "ADDRESS" });
    if (found.xlm > 0n || found.dollar > 0n) throw new Refusal("PAYMENT_REFUSED", { field: "ADDRESS_NOT_EMPTY" });
  }

  return {
    async prepareAddressCall(caller: Caller, input: PrivateAddressCallPrepare): Promise<PrivateAddressCallPrepared> {
      await allow(caller, input.publicKey, input.call.kind !== "LEND");
      const { route, prepared } = routeCall(input);
      await checkPoolCode(route);
      const recorded = await simulating(() => recordRoute(client, prepared, sender.relayer));
      return { entry: recorded.entries[0]!.toXdr("base64"), latestLedger: recorded.latestLedger, relayer: sender.relayer };
    },

    async addressCall(caller: Caller, input: PrivateAddressCallSubmit): Promise<PrivateSend> {
      const home = input.call.kind !== "LEND";
      await allow(caller, input.publicKey, home);
      const { route, prepared } = routeCall(input);
      let entry: xdr.SorobanAuthorizationEntry, nonce: bigint;
      try {
        entry = xdr.SorobanAuthorizationEntry.fromXdr(input.entry, "base64");
        nonce = credentialsOf(entry)!.nonce;
      } catch {
        throw new Refusal("REQUEST_INVALID", { field: "entry" });
      }
      // The nonce tells two signings of the same call apart; the signature itself is not part of what was asked.
      const effect = digest(["ADDRESS_CALL", input.publicKey, input.call, String(nonce)]);
      const repeated = await sender.lookup(effect);
      if (repeated) return repeated;
      const { sequence: latestLedger } = await (await client.rpc()).getLatestLedger();
      try {
        checkSigned([entry], prepared, { relayer: sender.relayer, latestLedger, passphrase, ledgerMs: await ledgerMs(client) });
      } catch {
        throw new Refusal("SIGNATURE_INVALID");
      }
      await checkPoolCode(route);
      return sender.send({
        kind: home ? "ADDRESS_EXIT" : "ADDRESS_CALL", effect, nullifiers: [], deadline: null,
        build: (at) => simulating(() => assembleRouteTransaction(client, prepared, [entry], { relayer: sender.relayer, ...at })),
        admit: () => counts.take(home ? "home" : "relay", caller.userId),
      });
    },

    async prepareAddressClose(caller: Caller, input: PrivateAddressCloseRequest): Promise<PrivateAddressPrepared> {
      await allow(caller, input.publicKey, true);
      await requireEmpty(input.publicKey);
      const source = await chain.account(sender.relayer);
      if (!source) throw new Refusal("SPONSOR_LOW");
      const maxTime = await chain.now() + CLOSE_SECONDS;
      const tx = closing(input, source.sequence, maxTime);
      return { transaction: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), relayer: sender.relayer, sequence: tx.sequence, maxTime };
    },

    async closeAddress(caller: Caller, input: PrivateAddressCloseSubmit): Promise<PrivateSend> {
      await allow(caller, input.publicKey, true);
      const effect = createHash("sha256").update(JSON.stringify(["CLOSE", input.publicKey, input.dollar, input.sequence, input.maxTime])).digest("hex");
      const repeated = await sender.lookup(effect);
      if (repeated) return repeated;
      await requireEmpty(input.publicKey);
      if (input.maxTime > await chain.now() + CLOSE_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "maxTime" });
      return sender.send({
        kind: "ADDRESS_EXIT", effect, nullifiers: [], deadline: input.maxTime,
        build: async ({ sequence }) => {
          if (BigInt(input.sequence) !== sequence + 1n) throw new Refusal("PAYMENT_CHANGED", { field: "SEQUENCE" });
          const tx = closing(input, sequence, input.maxTime);
          try {
            tx.addSignature(input.publicKey, Buffer.from(input.signature, "hex").toString("base64"));
          } catch {
            throw new Refusal("SIGNATURE_INVALID");
          }
          return tx;
        },
        admit: () => counts.take("home", caller.userId),
      });
    },
  };
}
