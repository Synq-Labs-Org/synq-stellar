/**
 * What a confirmed transaction moved, read only from the contract events the ledger reports for it: a vault's own event,
 * checked against the coins' own transfer events. Any doubt gives nothing. Which contract is a group's vault is not
 * decided here: the database keeps a figure only where the emitting contract is the group's recorded vault.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { defineAsset, STELLAR_TESTNET_EPOCH } from "@sync-stellar/domain";

export interface Move {
  /** The contract that emitted the event. */
  readonly vault: string;
  readonly move: "deposit" | "take" | "free" | "pay_former" | "lend" | "unlend" | "expense";
  /** The account whose money this was, or null where it is no single person's (or somebody else paid it in). */
  readonly party: string | null;
  readonly legs: readonly { readonly assetId: string; readonly atoms: string }[];
  /**
   * The pools a payout first took money back from. Their transfers into the vault are not part of the figure. Whether
   * the group's vault names them is the database's to say.
   */
  readonly pools?: readonly string[];
}

/**
 * The reviewed coins by their asset IDs, with the slot each takes in a vault: its first coin, or its second (XLM). They
 * are repeated here because the registry is built on this package and the research worker may reach no further than
 * it. A test holds these to the reviewed list (packages/schemas/src/coins.ts).
 */
export function coins(networkId: string): readonly { contract: string; assetId: string; slot: 0 | 1 }[] {
  const base = { network: "STELLAR", networkId, epoch: STELLAR_TESTNET_EPOCH, decimals: 7 } as const;
  return ([
    [defineAsset({ ...base, symbol: "USDC", kind: "STELLAR_ISSUED", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" }), 0],
    [defineAsset({ ...base, symbol: "XLM", kind: "NATIVE", contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }), 1],
    [defineAsset({ ...base, symbol: "EURC", kind: "STELLAR_ISSUED", issuer: "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO", contract: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ" }), 0],
  ] as const).map(([a, slot]) => ({ contract: a.contract!, assetId: a.id, slot }));
}

const I128_MAX = (1n << 127n) - 1n;
/** A real answer has a handful of events. */
const MOST_EVENTS = 100;
const MOST_MOVES = 4;

interface Transfer { coin: number; from: string; to: string; atoms: bigint }
interface Seen { contract: string; name: string; topics: unknown[]; data: unknown }
/** `from` and `to` are null where the event does not name them; `coin` likewise. Zero legs are left out. */
/** A lending pool's own word that it paid `to`. `atoms` is null where it does not read, and then pairs with nothing. */
interface Withdrawal { pool: string; coin: number; to: unknown; atoms: unknown }
/** The moves that may take money back from a pool on their way to paying somebody. */
const PAYOUTS: ReadonlySet<Move["move"]> = new Set(["take", "pay_former"]);
interface Expected { coin: number | null; from: string | null; to: string | null; atoms: bigint }
interface Reading { move: Move["move"]; party: string | null; expected: Expected[] }

const bad = (): never => { throw new Error("unreadable"); };
const atoms = (v: unknown): bigint => (typeof v === "bigint" && v >= 0n && v <= I128_MAX ? v : bad());
const address = (v: unknown): string => (typeof v === "string" && /^[CG][A-Z2-7]{55}$/.test(v) ? v : bad());
/** The vault's asset index: 0 is the group's first coin (USDC or EURC) and 1 is XLM. */
const index = (v: unknown): number => (v === 0 || v === 1 ? v : bad());

function readingOf(seen: Seen, vault: string): Reading | null {
  const d = seen.data as Record<string, unknown>;
  const member = () => address(seen.topics[1]);
  const into = (from: string | null, coin: number | null, amount: unknown): Expected => ({ coin, from, to: vault, atoms: atoms(amount) });
  const out = (to: string, coin: number | null, amount: unknown): Expected => ({ coin, from: vault, to, atoms: atoms(amount) });
  const both = (to: string): Expected[] => [out(to, 0, d.usdc), out(to, 1, d.xlm)];
  const paidBy = (payer: string | null) => (payer === member() ? payer : null);
  switch (seen.name) {
    case "deposit": return { move: "deposit", party: paidBy(address(d.payer)), expected: [into(address(d.payer), index(d.asset), d.amount)] };
    case "deposit_ratio": return { move: "deposit", party: paidBy(address(d.payer)), expected: [into(address(d.payer), 0, d.usdc), into(address(d.payer), 1, d.xlm)] };
    case "deposit_from": return { move: "deposit", party: null, expected: [into(address(d.receiver), 0, d.amount)] };
    // The older vault does not name who paid: the coin's own transfer does.
    case "deposited": return { move: "deposit", party: member(), expected: [into(null, null, d.amount)] };
    case "redeem_in_kind": return { move: "take", party: member(), expected: both(member()) };
    case "process_redemption": return { move: "take", party: member(), expected: both(member()) };
    case "redeemed": return { move: "take", party: member(), expected: [out(member(), null, d.payout)] };
    case "redeemed_in_kind": {
      // Receipts of a venue handed over as they are were received too, and no coin figure says that.
      if (!Array.isArray(d.receipts) || d.receipts.some((r) => atoms((r as { amount?: unknown }).amount) !== 0n)) return null;
      return { move: "take", party: member(), expected: [out(member(), null, d.base)] };
    }
    case "pay_out_former": return { move: "pay_former", party: address(seen.topics[2]), expected: both(address(seen.topics[2])) };
    case "unwind_for_exit": return { move: "free", party: member(), expected: [into(address(d.pool), index(d.asset), d.received)] };
    case "unwound": return { move: "free", party: member(), expected: [into(address(d.pool), null, d.received)] };
    case "execute": {
      const coin = index(d.asset);
      const pool = address(d.pool);
      if (d.action === 1) return { move: "lend", party: null, expected: [out(pool, coin, d.amount)] };
      if (d.action === 2) return { move: "unlend", party: null, expected: [into(pool, coin, d.effect)] };
      if (d.action === 512) return { move: "expense", party: null, expected: [out(pool, coin, d.amount)] };
      return null;
    }
    default: return null;
  }
}

const NAMES = new Set(["deposit", "deposit_ratio", "deposit_from", "deposited", "redeem_in_kind", "process_redemption", "redeemed",
  "redeemed_in_kind", "pay_out_former", "unwind_for_exit", "unwound", "execute"]);

/**
 * One vault's move, or null. Every transfer of a known coin into or out of the vault must be one the event explains, or,
 * in a payout, one that a pool's own event bears out. Those pair off one to one, with none left on either side.
 */
function moveOf(seen: Seen, transfers: readonly Transfer[], withdrawals: readonly Withdrawal[], known: ReturnType<typeof coins>): Move | null {
  const reading = readingOf(seen, seen.contract);
  if (!reading) return null;
  const left = transfers.filter((t) => t.from === seen.contract || t.to === seen.contract);
  const legs: { assetId: string; atoms: string }[] = [];
  let party = reading.party;
  for (const want of reading.expected) {
    if (want.atoms === 0n) continue;
    const found = left.filter((t) => (want.coin === null || known[t.coin]!.slot === want.coin) && (want.from === null || t.from === want.from)
      && (want.to === null || t.to === want.to));
    if (found.length !== 1 || found[0]!.atoms !== want.atoms) return null;
    // Where the event does not say who paid, the money is the member's only if it left their own account.
    if (want.from === null && found[0]!.from !== party) party = null;
    left.splice(left.indexOf(found[0]!), 1);
    legs.push({ assetId: known[found[0]!.coin]!.assetId, atoms: want.atoms.toString() });
  }
  const pools = new Set<string>();
  if (PAYOUTS.has(reading.move)) {
    for (const w of withdrawals.filter((w) => w.to === seen.contract)) {
      const at = left.findIndex((t) => t.from === w.pool && t.to === seen.contract && t.coin === w.coin && t.atoms === w.atoms);
      if (at < 0) return null;
      left.splice(at, 1);
      pools.add(w.pool);
    }
  }
  if (left.length || !legs.length) return null;
  return { vault: seen.contract, move: reading.move, party, legs, ...(pools.size ? { pools: [...pools] } : {}) };
}

/** `events` is the node's answer for one successful transaction: per operation, its contract events. Never throws. */
export function movesOf(events: unknown, networkId: string): Move[] {
  try {
    const all = (events as readonly (readonly xdr.ContractEvent[])[]).flat();
    if (all.length > MOST_EVENTS) return [];
    const known = coins(networkId);
    const transfers: Transfer[] = [];
    const withdrawals: Withdrawal[] = [];
    // Topics: the name, the coin, who was paid. Data: the amount of the coin, then of the pool's own shares.
    const withdrawal = (pool: string, topics: unknown[], data: unknown): Withdrawal =>
      ({ pool, coin: known.findIndex((c) => c.contract === topics[1]), to: topics[2], atoms: Array.isArray(data) ? data[0] : null });
    const candidates = new Map<string, (Seen | null)[]>();
    for (const event of all) {
      let contract: string, name: unknown, topics: unknown[];
      try {
        if (!event.contractId) continue;
        contract = Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString();
        topics = event.body.v0.topics.map((t) => scValToNative(t) as unknown);
        name = topics[0];
      } catch {
        continue;
      }
      const coin = known.findIndex((c) => c.contract === contract);
      try {
        const data = scValToNative(event.body.v0.data) as unknown;
        if (coin >= 0) {
          if (name !== "transfer") continue;
          const value = typeof data === "bigint" ? data : (data as { amount?: unknown } | null)?.amount;
          transfers.push({ coin, from: address(topics[1]), to: address(topics[2]), atoms: atoms(value) });
        } else if (name === "withdraw") {
          withdrawals.push(withdrawal(contract, topics, data));
        } else if (typeof name === "string" && NAMES.has(name)) {
          candidates.set(contract, [...(candidates.get(contract) ?? []), { contract, name, topics, data }]);
        }
      } catch {
        // A transfer of a known coin that cannot be read may be the one that would have said no.
        if (coin >= 0) return [];
        if (name === "withdraw") withdrawals.push(withdrawal(contract, topics, null));
        if (typeof name === "string" && NAMES.has(name)) candidates.set(contract, [...(candidates.get(contract) ?? []), null]);
      }
    }
    const moves: Move[] = [];
    for (const seen of candidates.values()) {
      if (seen.length !== 1 || !seen[0]) continue;
      try {
        const move = moveOf(seen[0], transfers, withdrawals, known);
        if (move) moves.push(move);
      } catch {
        // This contract's event does not read as a vault's: it says nothing.
      }
    }
    return moves.length > MOST_MOVES ? [] : moves;
  } catch {
    return [];
  }
}
