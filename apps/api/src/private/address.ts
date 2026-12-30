/**
 * One-time addresses: a new classic account, holding nothing, whose reserve the relayer pays. The server builds the whole
 * transaction from four typed fields, so the new key can sign exactly it, and checks each operation before the relayer does.
 */
import { Account, Asset, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import type { PrivateAddressPrepared, PrivateAddressRequest, PrivateAddressSubmit, PrivateSend } from "@sync-stellar/schemas";
import { BASE_RESERVE_STROOPS, walletChain } from "../wallet-send/chain.ts";
import { TEST_DOLLAR } from "./chain.ts";
import { requireStrongSession } from "./guard.ts";
import type { PersonCounts } from "./limits.ts";
import type { Caller, OneTimeAddresses } from "./port.ts";
import type { Sender } from "./sender.ts";
import { digest } from "./xdr.ts";

export const ADDRESS_SECONDS = 120;
const FEE_PER_OPERATION = "10000";
/** What the relayer keeps beyond the new account's reserve. */
const SPARE_STROOPS = 20_000_000n;

export function oneTimeAddresses(deps: { pool: Pool; client: ChainClient; port: OneTimeAddresses | null; sender: Sender; counts: PersonCounts }) {
  const { pool, client, sender, counts } = deps;
  const chain = walletChain(client);
  const passphrase = client.network.passphrase;
  const on = (): OneTimeAddresses => {
    if (!deps.port) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "private.address" });
    return deps.port;
  };

  function build(input: PrivateAddressRequest, sequence: bigint, maxTime: number): Transaction {
    const { publicKey, dollar } = input;
    const relayer = sender.relayer;
    const operations = on().operations({ publicKey, relayer, dollar });
    const refuse = () => new Refusal("PAYMENT_REFUSED", { field: "OPERATIONS" });
    const found = operations.map((op) => Operation.fromXdrObject(op));
    const wanted = ["beginSponsoringFutureReserves", "createAccount", ...(dollar ? ["changeTrust"] : []), "endSponsoringFutureReserves"];
    if (found.map((o) => o.type).join() !== wanted.join()) throw refuse();
    for (const op of found) {
      const own = op.type === "changeTrust" || op.type === "endSponsoringFutureReserves";
      if (own ? op.source !== publicKey : op.source !== undefined && op.source !== relayer) throw refuse();
      if (op.type === "beginSponsoringFutureReserves" && op.sponsoredId !== publicKey) throw refuse();
      if (op.type === "createAccount" && (op.destination !== publicKey || Number(op.startingBalance) !== 0)) throw refuse();
      if (op.type === "changeTrust" && (!(op.line instanceof Asset) || op.line.contractId(passphrase) !== TEST_DOLLAR)) throw refuse();
    }
    const builder = new TransactionBuilder(new Account(relayer, sequence.toString()), {
      fee: FEE_PER_OPERATION, networkPassphrase: passphrase, timebounds: { minTime: maxTime - ADDRESS_SECONDS, maxTime },
    });
    for (const op of operations) builder.addOperation(op);
    return builder.build();
  }

  async function checked(publicKey: string): Promise<bigint> {
    if (await chain.account(publicKey)) throw new Refusal("PAYMENT_ALREADY_MADE", { field: "ADDRESS" });
    const relayer = await chain.account(sender.relayer);
    // Its own two reserves and one for the trustline.
    if (!relayer || relayer.spendableXlm < 3n * BASE_RESERVE_STROOPS + SPARE_STROOPS) throw new Refusal("SPONSOR_LOW");
    return relayer.sequence;
  }

  return {
    on: () => deps.port !== null,
    async prepare(caller: Caller, input: PrivateAddressRequest): Promise<PrivateAddressPrepared> {
      on();
      await requireStrongSession(pool, caller);
      const sequence = await checked(input.publicKey);
      const maxTime = await chain.now() + ADDRESS_SECONDS;
      const tx = build(input, sequence, maxTime);
      return { transaction: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), relayer: sender.relayer, sequence: tx.sequence, maxTime };
    },

    async create(caller: Caller, input: PrivateAddressSubmit): Promise<PrivateSend> {
      on();
      await requireStrongSession(pool, caller);
      // With its sequence and time, so that an address closed and opened again is a new request.
      const effect = digest(["ADDRESS", input.publicKey, input.dollar, input.sequence, input.maxTime]);
      const repeated = await sender.lookup(effect);
      if (repeated) return repeated;
      await checked(input.publicKey);
      const now = await chain.now();
      if (input.maxTime > now + ADDRESS_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "maxTime" });
      return sender.send({
        kind: "ADDRESS", effect, nullifiers: [], deadline: input.maxTime,
        // Two reserves for the account and one for the trustline: the day's budget bounds them as it does fees.
        reserve: (input.dollar ? 3n : 2n) * BASE_RESERVE_STROOPS,
        build: async ({ sequence }) => {
          if (BigInt(input.sequence) !== sequence + 1n) throw new Refusal("PAYMENT_CHANGED", { field: "SEQUENCE" });
          const tx = build(input, sequence, input.maxTime);
          try {
            tx.addSignature(input.publicKey, Buffer.from(input.signature, "hex").toString("base64"));
          } catch {
            throw new Refusal("SIGNATURE_INVALID");
          }
          return tx;
        },
        admit: () => counts.take("address", caller.userId),
      });
    },
  };
}
