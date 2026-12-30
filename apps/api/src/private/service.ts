/** Private payments, put together: the port the routes call. */
import { Account, Contract, rpc, Networks, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { postDirectMessage } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import type { RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import {
  PRIVATE_FIELD, type PrivateConfig, type PrivateOpenExit, type PrivateRelayRequest, type PrivateSend, type PrivateSpend,
} from "@sync-stellar/schemas";
import { oneTimeAddresses } from "./address.ts";
import type { PoolFacts, PoolReader } from "./chain.ts";
import { oneTimeCalls } from "./one-time.ts";
import { requireStrongSession } from "./guard.ts";
import { accountReads, isContact, receivingKeys, type AccountReads } from "./keys.ts";
import { PERSON_LIMITS, personCounts, type PersonLimits } from "./limits.ts";
import { noteCache } from "./notes.ts";
import { payIns, type PayInDeps } from "./payin.ts";
import type { Caller, Hashes, OneTimeAddresses, PrivatePort, SwapTrader } from "./port.ts";
import type { Sender, SendRequest } from "./sender.ts";
import { PRICE, PRICE_LABEL, QUOTE_SECONDS, ROUNDING, swaps } from "./swap.ts";
import { digest, openExitArgs, spendVal } from "./xdr.ts";

/** How far ahead a spend's deadline may be. */
const MOST_DEADLINE_SECONDS = 600;
/** The inclusion fee; the resource fee comes from the simulation, and the sender refuses the sum above its ceiling. */
const INCLUSION_FEE = "1000";
const NOTICE_TEXT = "Sent you a private payment";

export const FACTS: PrivateConfig["facts"] = {
  ledger: [
    "Money put into the pool is public: the account, the coin, the amount and the time.",
    "A private payment shows that the pool was used, two spent marks and two new sealed notes. It does not show the sender, the receiver or the amount.",
    "Money taken out of the pool is public: the address paid, the coin, the amount and the time.",
  ],
  relayer: [
    "The relayer is run by Sync. When you send through it, it sees your Sync account, your network address, the time and the public transaction.",
    "It does not write down which account sent which transaction. It keeps a count per account for the day's limit, in memory.",
    "Sync runs the server, so you are trusting that it does what this says.",
  ],
  trader: [
    "The test trader is run by Sync. In a swap it sees both coins, both amounts and, while the swap is being made, which account asked.",
    "A quote is kept in memory until it is used or runs out, and then forgotten.",
  ],
  notice: "If you ask for the chat notice, the server learns that you paid this person and roughly when. The notice has no amount.",
  openExit: "Taking a note out this way shows on the ledger the amount, the address paid and the secret that marks your notes, so whoever knows another of your notes can see when it is spent.",
  oneTimeAddress: "The relayer pays for the new address and the ledger shows that it did. The server sees which account asked for it.",
};

export interface PrivateDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly reader: PoolReader;
  readonly facts: PoolFacts;
  /** The one relayer of this process: whatever else its account sends goes through it too. */
  readonly sender: Sender;
  readonly relyingParty: RelyingParty;
  /** Passkey signing and sponsoring, for pay-ins. */
  readonly payIn: PayInDeps | null;
  readonly trader: SwapTrader | null;
  /** For the spent mark of an open exit, so a second copy is turned away before it costs anything. */
  readonly hashes: Hashes | null;
  readonly addresses: OneTimeAddresses | null;
  /** Read from the ledger unless given. */
  readonly accounts?: AccountReads;
  readonly limits?: PersonLimits;
  readonly notesMaxAgeMs?: number;
  readonly now?: () => number;
}

export function createPrivate(deps: PrivateDeps): { port: PrivatePort; tick(): Promise<string[]> } {
  const { pool, client, reader, facts, sender } = deps;
  if (client.network.passphrase !== Networks.TESTNET) throw new Refusal("ENV_INVALID", { invalid: "STELLAR_NETWORK_PASSPHRASE" });
  const counts = personCounts(deps.limits ?? PERSON_LIMITS);
  const cache = noteCache(reader, { maxAgeMs: deps.notesMaxAgeMs ?? 2000 });

  /** A call of the pool from the relayer's account: simulated, and refused if it needs anybody's authorization. */
  const invoke = (fn: string, args: xdr.ScVal[]): SendRequest["build"] => async ({ sequence, minTime, maxTime }) => {
    const server = await client.rpc() as rpc.Server;
    const tx = new TransactionBuilder(new Account(sender.relayer, sequence.toString()), {
      fee: INCLUSION_FEE, networkPassphrase: client.network.passphrase, timebounds: { minTime, maxTime },
    }).addOperation(new Contract(facts.pool).call(fn, ...args)).build();
    const simulated = await server.simulateTransaction(tx).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
    if (!rpc.Api.isSimulationSuccess(simulated) || "restorePreamble" in simulated || simulated.result?.auth.length) throw new Refusal("PAYMENT_REFUSED");
    return rpc.assembleTransaction(tx, simulated).build();
  };

  const swap = swaps({ trader: deps.trader, facts, reader, sender, counts, invoke, ...(deps.now && { now: deps.now }) });
  const accounts = deps.accounts ?? accountReads(pool, client);
  const keys = receivingKeys({ pool, client, relyingParty: deps.relyingParty, accounts });
  const pays = payIns({ pool, facts, signing: deps.payIn, accounts });
  const addresses = oneTimeAddresses({ pool, client, port: deps.addresses, sender, counts });

  const invalid = (field: string) => new Refusal("REQUEST_INVALID", { field });

  async function transact(caller: Caller, spend: PrivateSpend): Promise<PrivateSend> {
    const { side } = spend;
    if (side.requireLeaf !== null) throw invalid("spend.side.requireLeaf");
    if (side.fee !== "0") throw invalid("spend.side.fee");
    if (side.relayer !== null && side.relayer !== sender.relayer) throw invalid("spend.side.relayer");
    const pubOut = BigInt(`0x${spend.inputs[5]}`);
    if (pubOut >= 1n << 64n) throw invalid("spend.inputs");
    if ((pubOut > 0n) !== (side.recipient !== null)) throw invalid("spend.side.recipient");
    if (side.recipient === facts.pool) throw invalid("spend.side.recipient");
    const effect = digest(["TRANSACT", spend.inputs, side]);
    const repeated = await sender.lookup(effect);
    if (repeated) return repeated;
    if (side.deadline > (await reader.head()).time + MOST_DEADLINE_SECONDS) throw invalid("spend.side.deadline");
    return sender.send({
      kind: "TRANSACT", effect, nullifiers: [spend.inputs[1]!, spend.inputs[2]!], deadline: side.deadline,
      build: invoke("transact", [spendVal(spend)]), admit: () => counts.take("relay", caller.userId),
    });
  }

  async function openExit(exit: PrivateOpenExit): Promise<PrivateSend> {
    if (exit.to === facts.pool) throw invalid("exit.to");
    if ([exit.rho, exit.nk, exit.pkHash, ...exit.path].some((v) => BigInt(`0x${v}`) >= PRIVATE_FIELD)) throw invalid("exit");
    // Which signature carried it does not make it another exit.
    const effect = digest(["OPEN_EXIT", { ...exit, signature: undefined }]);
    const repeated = await sender.lookup(effect);
    if (repeated) return repeated;
    // Only saves a fee on a second copy, which the pool refuses anyway: the way out does not wait for a working prover.
    const nullifiers = deps.hashes ? await deps.hashes.nullifier(exit.nk, exit.rho, exit.position).then((nf) => [nf], () => []) : [];
    // No count against the person: the way out is not rationed while the day's budget lasts.
    return sender.send({
      kind: "OPEN_EXIT", effect, nullifiers, deadline: null, build: invoke("open_exit", openExitArgs(exit)), admit: () => () => {},
    });
  }

  const port: PrivatePort = {
    async config() {
      return {
        network: "TESTNET", pool: facts.pool, wasmHash: facts.wasmHash, verifyingKeyHash: facts.verifyingKeyHash,
        assets: facts.tokens.map((contract, i) => ({
          id: (i + 1) as 1 | 2, symbol: i === 0 ? "XLM" as const : "TEST_DOLLAR" as const, contract, maxPayIn: facts.maxPayIn[i]!.toString(), maxTotal: facts.maxTotal[i]!.toString(),
        })),
        relayer: { address: sender.relayer, feeAtoms: "0" },
        swap: {
          on: swap.on(), label: PRICE_LABEL, price: { testDollarAtoms: PRICE.testDollarAtoms.toString(), xlmAtoms: PRICE.xlmAtoms.toString() },
          rounding: ROUNDING, quoteSeconds: QUOTE_SECONDS,
        },
        payInOn: deps.payIn !== null, oneTimeAddressesOn: addresses.on(), facts: FACTS,
      };
    },
    notes: (from) => cache.page(from),
    myKey: (userId) => keys.mine(userId),
    putKey: (caller, input) => keys.put(caller, input),
    contactKey: (userId, contactId) => keys.contact(userId, contactId),
    payIn: (caller, input) => pays.prepare(caller, input),
    submitPayIn: (caller, input) => pays.submit(caller, input),
    async relay(caller: Caller, input: PrivateRelayRequest) {
      // A spend moves private money only with its proof, but the relayer's fees are Sync's: not for a mailbox alone.
      await requireStrongSession(pool, caller);
      if (input.pool !== facts.pool) throw invalid("pool");
      return input.kind === "TRANSACT" ? transact(caller, input.spend) : openExit(input.exit);
    },
    async quote(caller, input) {
      await requireStrongSession(pool, caller);
      return swap.quote(caller, input);
    },
    async swap(caller, input) {
      await requireStrongSession(pool, caller);
      return swap.swap(caller, input);
    },
    prepareAddress: (caller, input) => addresses.prepare(caller, input),
    address: (caller, input) => addresses.create(caller, input),
    ...oneTimeCalls({ pool, client, sender, counts, privatePool: facts.pool, enabled: true }),
    async notice(userId, contactId, key) {
      if (!await isContact(pool, userId, contactId)) throw new Refusal("RESOURCE_NOT_FOUND");
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM direct_chats WHERE a = least($1::uuid, $2::uuid) AND b = greatest($1::uuid, $2::uuid)", [userId, contactId]);
      if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
      await postDirectMessage(pool, userId, rows[0].id, { clientKey: key, text: NOTICE_TEXT });
    },
  };

  return {
    port,
    async tick() {
      swap.prune();
      return sender.tick();
    },
  };
}
