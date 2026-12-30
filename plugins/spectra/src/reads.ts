/** Read-only testnet access to our deployment. Simulations and ledger entry reads only; nothing is signed. */
import { createHash } from "node:crypto";
import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { readContract, readContractIdentity, type ChainClient, type ContractRead } from "@sync-stellar/chain-stellar";
import type { Health, Observation } from "@sync-stellar/plugin-sdk";
import { exposureReports, type Composition } from "./exposure.ts";
import { floorValue, type ListedOrder, type Pricing } from "./math.ts";
import {
  BLEND_POOL, CIRCLE_USDC, CIRCLE_USDC_ISSUER, DEVELOPER_ADMIN, ENGINE, ENGINE_FEE_RATE, FACTORY, LIQUIDITY_LABEL,
  MANIFEST, MARKETS, PLUGIN_ID, REGISTRY, WRAPPER, type Market,
} from "./pins.ts";

const addr = (a: string): xdr.ScVal => nativeToScVal(Address.fromString(a));
const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" });

const fail = (contract: string, fn: string): never => {
  throw new Refusal("READ_FAILED", { contract, fn, error: "unexpected shape" });
};
const big = (v: unknown, contract: string, fn: string): bigint => (typeof v === "bigint" ? v : fail(contract, fn));
const text = (v: unknown, contract: string, fn: string): string => (typeof v === "string" ? v : fail(contract, fn));
const rec = (v: unknown, contract: string, fn: string): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : fail(contract, fn);

/** Instance storage, keyed by the enum variant name (`Admin`, `FeeRate`, ...). */
export async function readInstance(client: ChainClient, address: string): Promise<Map<string, xdr.ScVal>> {
  const server = await client.rpc();
  const data = (await server.getLedgerEntries(new Contract(address).getFootprint())).entries[0]?.val;
  if (!data || data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") {
    throw new Refusal("CONTRACT_NOT_FOUND", { address });
  }
  const out = new Map<string, xdr.ScVal>();
  for (const e of data.contractData.val.instance.storage ?? []) {
    const key = e.key.type === "scvVec" ? e.key.vec?.[0] : e.key;
    if (key?.type === "scvSymbol") out.set(key.sym.toString(), e.val);
  }
  return out;
}

async function instanceAddress(client: ChainClient, contract: string, key: string): Promise<string> {
  const v = (await readInstance(client, contract)).get(key);
  return v ? Address.fromScVal(v).toString() : fail(contract, key);
}

/** Code hashes, admins and wiring against the pins. Any mismatch or unreadable entry disables the adapter. */
export async function probeSpectra(client: ChainClient): Promise<Health> {
  const reasons: string[] = [];
  let ledger: number | null = null;
  const check = async (name: string, test: () => Promise<boolean>) => {
    try {
      if (!(await test())) reasons.push(`${name}: MISMATCH`);
    } catch (error) {
      reasons.push(`${name}: ${error instanceof Refusal ? error.code : "PROBE_FAILED"}`);
    }
  };
  const value = async (contract: string, fn: string, args: xdr.ScVal[] = []) =>
    (await readContract(client, contract, fn, args)).value;
  await Promise.all([
    ...MANIFEST.contracts.map((pin) => check(pin.role, async () => {
      const seen = await readContractIdentity(client, pin.address);
      ledger = ledger === null ? seen.ledger : Math.min(ledger, seen.ledger);
      return seen.wasmHash === pin.wasmHash;
    })),
    ...[REGISTRY, FACTORY, ENGINE, WRAPPER, ...MARKETS.map((m) => m.pt)].map((c) =>
      check(`admin:${c.address}`, async () => (await instanceAddress(client, c.address, "Admin")) === DEVELOPER_ADMIN)),
    check("registry.factory", async () => (await value(REGISTRY.address, "get_factory")) === FACTORY.address),
    check("registry.engine", async () => (await value(REGISTRY.address, "get_limit_order_engine")) === ENGINE.address),
    check("engine.fee_rate", async () => (await value(ENGINE.address, "get_fee_rate")) === ENGINE_FEE_RATE),
    check("wrapper.pool", async () => (await value(WRAPPER.address, "pool")) === BLEND_POOL.address),
    ...MARKETS.flatMap((m) => [
      check(`${m.id}.registered`, async () => (await value(REGISTRY.address, "is_registered_pt", [addr(m.pt.address)])) === true),
      check(`${m.id}.venue`, async () => {
        const c = rec(await value(m.venue.address, "params"), m.venue.address, "params");
        return c["base"] === CIRCLE_USDC && c["receipt"] === m.pt.address && c["wrapper"] === WRAPPER.address
          && c["engine"] === ENGINE.address && c["registry"] === REGISTRY.address && c["vault"] === m.vault
          && c["maturity"] === m.maturity;
      }),
    ]),
  ]);
  return { pluginId: PLUGIN_ID, status: reasons.length === 0 ? "ENABLED" : "DISABLED", reasons: reasons.sort(), ledger };
}

export interface MarketState {
  readonly market: Market;
  readonly pricing: Pricing;
  readonly ptRate: bigint;
  readonly maxImpliedRate: bigint;
  readonly matured: boolean;
  /** Developer-placed orders the venue lists, best first: selling PT, and bidding for it. */
  readonly offers: readonly ListedOrder[];
  readonly bids: readonly ListedOrder[];
  readonly liquidity: typeof LIQUIDITY_LABEL;
}

/** Maturity, rates and fillable listed liquidity of one market. */
export async function readMarket(
  client: ChainClient, id: Market["id"], options: { now?: () => Date } = {},
): Promise<Observation<MarketState>> {
  const market = MARKETS.find((m) => m.id === id);
  if (!market) throw new Refusal("ASSET_NOT_PINNED", { asset: id });
  const reads: ContractRead[] = [];
  const call = async (contract: string, fn: string, args: xdr.ScVal[] = []) => {
    const out = await readContract(client, contract, fn, args);
    reads.push(out);
    return out;
  };
  const [data, ptRate, feeRate, config, listed, latest] = await Promise.all([
    call(market.pt.address, "pricing_data"),
    call(market.pt.address, "get_pt_rate"),
    call(ENGINE.address, "get_fee_rate"),
    call(market.venue.address, "params"),
    call(market.venue.address, "orders"),
    (await client.rpc()).getLatestLedger(),
  ]);
  const now = BigInt(latest.closeTime);
  const sides = listed.raw.type === "scvVec" ? listed.raw.vec ?? [] : [];
  const side = (i: number, token: string): Promise<ListedOrder[]> => {
    const raw = sides[i];
    if (raw?.type !== "scvVec") return fail(market.venue.address, "orders");
    const decoded = (listed.value as unknown[][])[i]!;
    return Promise.all((raw.vec ?? []).map(async (order, j) => {
      const o = rec(decoded[j], market.venue.address, "orders");
      const hash = (await call(ENGINE.address, "hash_order", [order])).raw;
      const maker = text(o["maker"], market.venue.address, "orders");
      const [status, balance, allowance] = await Promise.all([
        call(ENGINE.address, "order_status_raw", [hash]),
        call(token, "balance", [addr(maker)]),
        call(token, "allowance", [addr(maker), addr(ENGINE.address)]),
      ]);
      const remaining = status.value ? big(rec(status.value, ENGINE.address, "order_status_raw")["remaining"], ENGINE.address, "order_status_raw") - 1n : 0n;
      const fillable = [remaining, big(balance.value, token, "balance"), big(allowance.value, token, "allowance")]
        .reduce((a, b) => (b < a ? b : a));
      return {
        impliedRate: big(o["implied_rate"], market.venue.address, "orders"),
        expiry: big(o["expiry"], market.venue.address, "orders"),
        fillable: fillable > 0n ? fillable : 0n,
      };
    }));
  };
  const [offers, bids] = await Promise.all([side(0, market.pt.address), side(1, WRAPPER.address)]);
  const tuple = Array.isArray(data.value) ? data.value : fail(market.pt.address, "pricing_data");
  const c = rec(config.value, market.venue.address, "params");
  const value: MarketState = {
    market,
    pricing: {
      ibtRate: big(tuple[0], market.pt.address, "pricing_data"),
      face: big(tuple[1], market.pt.address, "pricing_data"),
      maturity: big(tuple[2], market.pt.address, "pricing_data"),
      feeRate: big(feeRate.value, ENGINE.address, "get_fee_rate"),
      now,
    },
    ptRate: big(ptRate.value, market.pt.address, "get_pt_rate"),
    maxImpliedRate: big(c["max_implied_rate"], market.venue.address, "params"),
    matured: now >= market.maturity,
    offers,
    bids,
    liquidity: LIQUIDITY_LABEL,
  };
  const digest = createHash("sha256");
  for (const x of reads.map((r) => r.raw.toXdr("base64")).sort()) digest.update(x);
  const ledger = Math.min(...reads.map((r) => r.ledger));
  return {
    value,
    ledger,
    observedAt: (options.now?.() ?? new Date()).toISOString(),
    source: `spectra-self-deploy:${market.venue.address}`,
    networkId: client.network.networkId,
    evidenceHash: digest.digest("hex"),
  };
}

export interface Redeemable {
  /** Base atoms the PT redeems to at current rates (par unless the backing lost value). */
  readonly redeemable: bigint;
  /** The venue's own `value`: discounted before maturity. */
  readonly value: bigint;
  /** PT the venue can exit now. */
  readonly serviceable: bigint;
}

export async function readRedeemable(client: ChainClient, id: Market["id"], pt: bigint): Promise<Redeemable> {
  const market = MARKETS.find((m) => m.id === id);
  if (!market) throw new Refusal("ASSET_NOT_PINNED", { asset: id });
  const read = async (contract: string, fn: string) =>
    big((await readContract(client, contract, fn, [i128(pt)])).value, contract, fn);
  const [redeemable, value, serviceable] = await Promise.all([
    read(market.pt.address, "preview_redeem"),
    read(market.venue.address, "value"),
    read(market.venue.address, "max_exit"),
  ]);
  return { redeemable, value, serviceable };
}

export { floorValue };

/** Reads what each layer sits on. A failed read leaves that layer's composition null. */
export async function readExposure(client: ChainClient, id: Market["id"]) {
  const market = MARKETS.find((m) => m.id === id);
  if (!market) throw new Refusal("ASSET_NOT_PINNED", { asset: id });
  const attempt = async <T>(read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };
  const value = async (contract: string, fn: string) => (await readContract(client, contract, fn)).value;
  const hashOf = async (a: string) => (await readContractIdentity(client, a)).wasmHash ?? fail(a, "wasm_hash");

  const pt = await attempt(async () => {
    const address = text(await value(market.venue.address, "receipt"), market.venue.address, "receipt");
    const wasmHash = await hashOf(address);
    const wrapper = await attempt(async () => {
      const w = text(await value(address, "get_ibt"), address, "get_ibt");
      const pool = await attempt(async () => {
        const p = text(await value(w, "pool"), w, "pool");
        const facts = await attempt(async () => ({
          wasmHash: await hashOf(p),
          oracle: text(rec(await value(p, "get_config"), p, "get_config")["oracle"], p, "get_config"),
          admin: text(await value(p, "get_admin"), p, "get_admin"),
        }));
        return { address: p, facts };
      });
      return { address: w, wasmHash: await hashOf(w), pool };
    });
    return { address, wasmHash, wrapper };
  });
  const composition: Composition = {
    venue: market.venue,
    engine: ENGINE,
    spectraAdmin: DEVELOPER_ADMIN,
    assetIssuer: CIRCLE_USDC_ISSUER,
    pt,
  };
  return exposureReports(composition);
}

/** More PT than any group holds, small enough for the venue's arithmetic. */
const ALL_PT = 10n ** 15n;

/** Structurally the kernel's `VenueTerm`; plugins do not import the kernel. */
export interface VenueTerm { readonly maturity: bigint; readonly exitableValue: bigint; readonly observedAt: bigint }

/**
 * What the kernel needs to decide whether an ENTER of `venue` keeps the money reachable (`VenueTerm`). Any failed read
 * throws, so the caller has no term and the kernel denies. The bids behind `exitableValue` are developer-placed and can
 * be cancelled at any time.
 */
export async function readVenueTerm(client: ChainClient, venue: string): Promise<VenueTerm> {
  const server = await client.rpc();
  // Taken first, so the data is never newer than the time it claims.
  const observedAt = BigInt((await server.getLatestLedger()).closeTime);
  const call = async (fn: string, args: xdr.ScVal[] = []) => (await readContract(client, venue, fn, args)).value;
  const [params, exitable] = await Promise.all([call("params"), call("max_exit", [i128(ALL_PT)])]);
  const maturity = big(rec(params, venue, "params")["maturity"], venue, "params");
  const pt = big(exitable, venue, "max_exit");
  return { maturity, exitableValue: pt > 0n ? big(await call("value", [i128(pt)]), venue, "value") : 0n, observedAt };
}
