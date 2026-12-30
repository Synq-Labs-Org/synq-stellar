/**
 * LOCAL_UNIT fixture chain: one in-process vault that follows the exit rules of contracts/group-vault/src/lib.rs as read
 * on the day this was written (venue sales as in venue.rs `unwind`). It verifies no signature, models no Blend pool beyond a
 * position and its cash, and no venue beyond a price, a fill price and a sellable limit, so it is evidence about the keeper
 * only, never about the contracts, a venue or any network.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Account, Address, Keypair, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, xdr } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { addressEntry, fixtureContract } from "../../chain-stellar/test/fixtures.ts";
import { GROUP_WASM_PINS, type Pool } from "../../ledger/src/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { unwindInvocation } from "../src/index.ts";

export const usdc = (n: number) => BigInt(Math.round(n * 1e7));
export const account = (name: string) => fixtureContract(`account ${name}`);

interface Request { id: bigint; member: string; shares: bigint; min_out: bigint; deadline: bigint; earmarked: bigint }
interface State {
  idle: bigint; totalShares: bigint; next: bigint;
  shares: Record<string, bigint>; locked: Record<string, bigint>; wallet: Record<string, bigint>;
  pools: Record<string, { position: bigint; cash: bigint }>; requests: Record<string, Request>;
  venues: Record<string, FixtureVenue>;
}
/** `valueBps`: what one token atom is worth. `fillBps`: what a sale fetches of that. `maxExit`: token atoms sellable now. */
export interface FixtureVenue { receipt: string; held: bigint; valueBps: bigint; fillBps: bigint; maxExit: bigint; unreadable?: boolean }
/** The fixture mandate's `oracle_max_dev_bps`. */
const DEV_BPS = 500n;
interface Outcome { value: xdr.ScVal; event?: { kind: string; member: string; data: Record<string, bigint> } }
class Refused extends Error {}

const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const addr = (a: string) => Address.fromString(a).toScVal();
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const map = (o: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })));

export class FixtureVault {
  readonly vault = fixtureContract(`vault ${randomUUID()}`);
  readonly mandate = fixtureContract(`mandate ${randomUUID()}`);
  readonly authority = fixtureContract(`authority ${randomUUID()}`);
  readonly asset = fixtureContract("usdc");
  readonly pool = fixtureContract("blend pool");
  readonly venue = fixtureContract("soroswap venue");
  readonly token = fixtureContract("xlm");
  now = 2_000_000_000;
  ledger = 1000;
  state: State = { idle: 0n, totalShares: 0n, next: 1n, shares: {}, locked: {}, wallet: {}, pools: {}, requests: {}, venues: {} };
  /** The next send only. LOSE_RESPONSE includes it but the reply is lost. */
  send: "ACCEPT" | "LOSE_RESPONSE" = "ACCEPT";
  /** Function names of every transaction that reached the fixture. */
  readonly sent: string[] = [];
  private results = new Map<string, { status: "SUCCESS" | "FAILED"; value: xdr.ScVal }>();
  private events: { id: string; ledger: number; txHash: string; topic: xdr.ScVal[]; value: xdr.ScVal }[] = [];

  deposit(member: string, amount: bigint) {
    const shares = this.state.totalShares === 0n ? amount : (amount * this.state.totalShares) / this.nav();
    this.state.shares[member] = (this.state.shares[member] ?? 0n) + shares;
    this.state.totalShares += shares;
    this.state.idle += amount;
  }
  supply(amount: bigint) {
    const p = (this.state.pools[this.pool] ??= { position: 0n, cash: 0n });
    this.state.idle -= amount;
    p.position += amount;
    p.cash += amount;
  }
  /** Cash turned into the fixture token at par, as a purchase would. */
  buy(amount: bigint, venue: Partial<FixtureVenue> = {}) {
    this.state.idle -= amount;
    this.state.venues[this.venue] = { receipt: this.token, held: amount, valueBps: 10_000n, fillBps: 10_000n, maxExit: 1n << 100n, ...venue };
  }
  get sold() { return this.state.venues[this.venue]!; }
  /** The member's own transaction, applied directly. */
  request(member: string, shares: bigint, minOut = 1n, seconds = 3600): bigint {
    const id = this.state.next++;
    this.state.locked[member] = (this.state.locked[member] ?? 0n) + shares;
    this.state.requests[String(id)] = { id, member, shares, min_out: minOut, deadline: BigInt(this.now + seconds), earmarked: 0n };
    return id;
  }
  nav(s: State = this.state) {
    return s.idle + Object.values(s.pools).reduce((a, p) => a + p.position, 0n)
      + Object.values(s.venues).reduce((a, v) => a + (v.held * v.valueBps) / 10_000n, 0n);
  }

  /** A stored, meaningless signature over exactly this unwind, as a member's passkey would leave one. */
  consent(member: string, id: bigint, pool = this.pool): string {
    const entry = addressEntry(member, unwindInvocation(this.vault, member, id, pool), BigInt(randomBytes(6).readUIntBE(0, 6)));
    const c = entry.credentials.value as xdr.SorobanAddressCredentials;
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: c.address, nonce: c.nonce, signatureExpirationLedger: 100_000, signature: nativeToScVal("fixture-signature"),
      })),
      rootInvocation: entry.rootInvocation,
    }).toXdr("base64");
  }

  /** The vault's rules. Changes `s` only when it succeeds (the caller passes a copy to simulate). */
  private call(s: State, contract: string, fn: string, args: xdr.ScVal[]): Outcome {
    const native = args.map((a) => scValToNative(a) as unknown);
    const none = xdr.ScVal.scvVoid();
    const earmarked = () => Object.values(s.requests).reduce((a, r) => a + r.earmarked, 0n);
    const nav = () => this.nav(s);
    const claim = (shares: bigint) => (shares * nav()) / s.totalShares;
    const find = (id: bigint) => { const r = s.requests[String(id)]; if (!r) throw new Refused("NoRequest"); return r; };
    const unlock = (r: Request) => { s.locked[r.member]! -= r.shares; delete s.requests[String(r.id)]; };
    if (contract === this.asset && fn === "balance") return { value: i128(s.pools[native[0] as string]?.cash ?? 0n) };
    if (fn === "balance") return { value: i128(Object.values(s.venues).find((v) => v.receipt === contract)?.held ?? 0n) };
    const venue = s.venues[contract];
    if (venue) {
      const amount = native[0] as bigint;
      if (fn === "value") return { value: i128((amount * venue.valueBps) / 10_000n) };
      if (fn === "max_exit") {
        if (venue.unreadable) throw new Refused("PriceStale");
        return { value: i128(amount < venue.maxExit ? amount : venue.maxExit) };
      }
    }
    if (contract !== this.vault) throw new Refused("unknown contract");
    switch (fn) {
      case "config": return { value: map({ mandate: addr(this.mandate), authority: addr(this.authority), asset: addr(this.asset) }) };
      case "valuation": return { value: map({ idle: i128(s.idle), nav: i128(nav()), total_shares: i128(s.totalShares) }) };
      case "position": return { value: map({ supply: i128(s.pools[native[0] as string]?.position ?? 0n), collateral: i128(0n) }) };
      case "venue_position": {
        const v = s.venues[native[0] as string];
        return { value: v ? map({ receipt: addr(v.receipt), held: i128(v.held) }) : none };
      }
      case "request": {
        const r = s.requests[String(native[0])];
        return { value: r ? map({ id: u64(r.id), member: addr(r.member), shares: i128(r.shares), min_out: i128(r.min_out), deadline: u64(r.deadline), earmarked: i128(r.earmarked) }) : none };
      }
      case "execute_redeem": {
        const r = find(native[0] as bigint);
        if (BigInt(this.now) > r.deadline) throw new Refused("DeadlinePassed");
        const payout = claim(r.shares);
        if (payout <= 0n || payout < r.min_out) throw new Refused("MinOut");
        if (payout > s.idle - (earmarked() - r.earmarked)) throw new Refused("InsufficientLiquidity");
        unlock(r);
        s.shares[r.member]! -= r.shares;
        s.totalShares -= r.shares;
        s.idle -= payout;
        s.wallet[r.member] = (s.wallet[r.member] ?? 0n) + payout;
        return { value: i128(payout), event: { kind: "redeemed", member: r.member, data: { id: r.id, shares: r.shares, payout } } };
      }
      case "cancel_redeem": {
        const r = find(native[1] as bigint);
        if (BigInt(this.now) <= r.deadline) throw new Refused("member authorization required");
        unlock(r);
        return { value: none, event: { kind: "redeem_cancelled", member: r.member, data: { id: r.id } } };
      }
      case "release_excess": {
        const r = find(native[0] as bigint);
        const excess = r.earmarked - claim(r.shares);
        if (excess > 0n) r.earmarked -= excess;
        return { value: i128(excess > 0n ? excess : 0n) };
      }
      case "unwind_for_exit": {
        const r = find(native[1] as bigint);
        if (BigInt(this.now) > r.deadline) throw new Refused("DeadlinePassed");
        const want = claim(r.shares);
        if (r.earmarked > want) r.earmarked = want;
        const lack = want - (s.idle - (earmarked() - r.earmarked));
        if (lack <= 0n) throw new Refused("NothingToUnwind");
        const p = s.pools[native[2] as string];
        const v = s.venues[native[2] as string];
        if (v) {
          const up = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
          const buffered = want + up(want, 10n, 10_000n);
          const short = buffered - (s.idle - (earmarked() - r.earmarked));
          const keep = 10_000n - DEV_BPS;
          const worth = (v.held * v.valueBps) / 10_000n;
          const target = up(short, 10_000n, keep);
          const receipts = target >= worth ? v.held : up(target, v.held, worth);
          const sell = v.maxExit < receipts ? v.maxExit : receipts;
          if (sell <= 0n) throw new Refused("InsufficientLiquidity");
          const sold = (sell * v.valueBps) / 10_000n;
          const received = (sold * v.fillBps) / 10_000n;
          if (received < up(sold, keep, 10_000n)) throw new Refused("Deviation");
          v.held -= sell;
          if (v.maxExit < 1n << 100n) v.maxExit -= sell;
          s.idle += received;
          r.earmarked += received < short ? received : short;
          if (v.held === 0n) delete s.venues[native[2] as string];
          return { value: i128(received) };
        }
        if (!p) throw new Refused("UnknownPool");
        const amount = [lack, p.position, p.cash].reduce((a, b) => (b < a ? b : a));
        if (amount <= 0n) throw new Refused("InsufficientLiquidity");
        p.position -= amount;
        p.cash -= amount;
        s.idle += amount;
        r.earmarked += amount;
        return { value: i128(amount) };
      }
      default: throw new Refused(`unknown function ${fn}`);
    }
  }

  private port(): RpcPort {
    const invocation = (tx: Transaction) => {
      const op = tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
      const call = op.func.value as xdr.InvokeContractArgs;
      return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args, auth: op.auth ?? [] };
    };
    const port = {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getAccount: async (id: string) => new Account(id, String(100 + this.results.size)),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: String(this.now) }),
      getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: this.ledger }),
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        const data = key.value as xdr.LedgerKeyContractData;
        const contract = Address.fromScAddress(data.contract).toString();
        const entry = (val: unknown) => ({ latestLedger: this.ledger, entries: [{ val: { type: "contractData", contractData: { val } } }] });
        if (data.key.type === "scvVec") {
          const name = String(scValToNative(data.key.vec![0]!));
          if (name === "NextRequest") return entry(u64(this.state.next));
          if (name === "Pools") return entry(xdr.ScVal.scvVec(Object.keys(this.state.pools).map(addr)));
          if (name === "List") return entry(xdr.ScVal.scvVec(Object.keys(this.state.venues).map(addr)));
        }
        const role = contract === this.vault ? "vault" : contract === this.mandate ? "mandate" : "authority";
        const wasm = Buffer.from(GROUP_WASM_PINS[role], "hex");
        return entry({ type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => wasm } }, storage: null } });
      },
      simulateTransaction: async (tx: Transaction, _resources: unknown, mode?: string) => {
        const { contract, fn, args, auth } = invocation(tx);
        try {
          if (fn === "unwind_for_exit" && mode === "enforce" && auth.length !== 1) throw new Refused("missing authorization");
          const outcome = this.call(structuredClone(this.state), contract, fn, args);
          return {
            _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "5000",
            transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth: mode === "record" ? [] : auth, retval: outcome.value },
          };
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: `FIXTURE ${error.message}` };
        }
      },
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        const { contract, fn, args } = invocation(tx);
        const mode = this.send;
        this.send = "ACCEPT";
        this.sent.push(fn);
        this.ledger++;
        const copy = structuredClone(this.state);
        try {
          const outcome = this.call(copy, contract, fn, args);
          this.state = copy;
          this.results.set(hash, { status: "SUCCESS", value: outcome.value });
          if (outcome.event) {
            this.events.push({ id: `FIXTURE-${this.events.length}`, ledger: this.ledger, txHash: hash,
              topic: [sym(outcome.event.kind), addr(outcome.event.member)],
              value: map(Object.fromEntries(Object.entries(outcome.event.data).map(([k, v]) => [k, k === "id" ? u64(v) : i128(v)]))) });
          }
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          this.results.set(hash, { status: "FAILED", value: xdr.ScVal.scvVoid() });
        }
        if (mode === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => {
        const found = this.results.get(hash);
        return {
          txHash: hash, latestLedger: this.ledger, latestLedgerCloseTime: String(this.now), oldestLedger: 1, oldestLedgerCloseTime: "1",
          ...(found ? { status: found.status, ledger: this.ledger, resultXdr: { feeCharged: 3000n }, returnValue: found.value } : { status: "NOT_FOUND" }),
        };
      },
      getEvents: async (query: { cursor?: string; startLedger?: number }) => {
        const after = query.cursor ? Number(query.cursor.split("-")[1]) : 0;
        return {
          events: this.events.slice(after).map((e) => ({ ...e, contractId: { toString: () => this.vault } })),
          cursor: `${BigInt(this.ledger) << 32n}-${this.events.length}`,
        };
      },
    };
    return port as unknown as RpcPort;
  }

  client() { return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.port() }); }
}

/** A real Postgres database with one deployed fixture group. */
export async function fixtureGroup() {
  const db = await temporaryDatabase();
  const chain = new FixtureVault();
  const groupId = randomUUID(), userId = randomUUID();
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,'FIXTURE member',$2)", [userId, "11".repeat(32)]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by, vault, mandate, authority) VALUES ($1,$2,'FIXTURE group',$3,$4,$5,$6)",
    [groupId, randomBytes(32).toString("hex"), userId, chain.vault, chain.mandate, chain.authority]);
  await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6)",
    [groupId, [account("one")], chain.asset, chain.mandate, chain.authority, chain.vault]);
  return { ...db, chain, groupId };
}

export const workerKey = () => Keypair.random();
export type { Pool };
