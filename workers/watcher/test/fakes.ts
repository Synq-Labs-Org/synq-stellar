/**
 * Stand-ins for the two main-network nodes, the testnet node and the public pages, on one settable chain clock.
 * Every answer is made here or comes from a recorded fixture: the tests never leave this computer.
 */
import { readFileSync } from "node:fs";
import { Address, nativeToScVal, Networks, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  BLEND_TESTNET_PIN, CHAINLINK_FEEDS_MAINNET, MAINNET_ASSETS, REDSTONE_FEEDS_MAINNET, REDSTONE_SEP40_MAINNET,
  REFLECTOR_MAINNET, type MainnetRpc, type SafeFetchOptions, type TestnetPoolRpc,
} from "@sync-stellar/market-reader";

export interface Clock { now: number; ledger: number }
export const unix = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
export const dayOf = (secs: number): string => new Date(secs * 1000).toISOString().slice(0, 10);
export function advance(clock: Clock, seconds: number): void {
  clock.now += seconds;
  clock.ledger += Math.ceil(seconds / 5);
}

export type Feed = "reflector" | "redstone" | "chainlink";

const PRICE: Record<string, number> = { XLM: 0.1178, USDC: 0.9997, BTC: 49_436, ETH: 1_574 };
const scaled = (price: number, decimals: number): bigint =>
  BigInt(Math.round(price * 1_000_000)) * 10n ** BigInt(decimals - 6);

const instance = (hash: string, storage: [string, string][] = []) => ({
  val: {
    contractData: {
      val: {
        type: "scvContractInstance",
        instance: {
          executable: { type: "contractExecutableWasm", wasmHash: { toXDR: () => Buffer.from(hash, "hex") } },
          storage: storage.map(([k, v]) => ({ key: xdr.ScVal.scvSymbol(k), val: nativeToScVal(v, { type: "address" }) })),
        },
      },
    },
  },
}) as unknown as Awaited<ReturnType<rpc.Server["getContractData"]>>;

const sim = (retval: xdr.ScVal, ledger: number) =>
  ({ result: { retval }, latestLedger: ledger }) as unknown as Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;

const map = (entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(entries.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })));

const health = (clock: Clock) =>
  ({ status: "healthy", latestLedger: clock.ledger, latestLedgerCloseTime: String(clock.now) }) as unknown as
    Awaited<ReturnType<rpc.Server["getHealth"]>>;

function call(tx: Parameters<rpc.Server["simulateTransaction"]>[0]) {
  const op = tx.operations[0] as unknown as {
    func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: { bytes: Uint8Array }; args: xdr.ScVal[] } };
  };
  const invoke = op.func.invokeContract;
  return {
    contract: Address.fromScAddress(invoke.contractAddress).toString(),
    method: Buffer.from(invoke.functionName.bytes).toString("utf8"),
    args: invoke.args,
  };
}

/**
 * `down` names what answers nothing: a feed (`chainlink`) or one coin of it (`chainlink:USDC`). `asked` counts every
 * call, to prove a switched-off feed is not read.
 */
export function fakeMainnetRpc(clock: Clock, down: Set<string> = new Set(), asked: Map<Feed, number> = new Map()): MainnetRpc {
  const contracts = new Map<string, { feed: Feed; answer: () => ReturnType<typeof instance> }>();
  const add = (id: string, feed: Feed, hash: string, storage: [string, string][] = []) =>
    contracts.set(id, { feed, answer: () => instance(hash, storage) });
  add(REFLECTOR_MAINNET.contractId, "reflector", REFLECTOR_MAINNET.wasmHash);
  add(REDSTONE_SEP40_MAINNET.contractId, "redstone", REDSTONE_SEP40_MAINNET.wasmHash);
  for (const pin of Object.values(REDSTONE_FEEDS_MAINNET)) {
    add(pin.contractId, "redstone", pin.wasmHash, [["AdapterAddress", pin.adapterId]]);
    add(pin.adapterId, "redstone", pin.adapterWasmHash);
  }
  for (const pin of Object.values(CHAINLINK_FEEDS_MAINNET)) {
    add(pin.proxyId, "chainlink", pin.proxyWasmHash, [["Cache", pin.cacheId]]);
    add(pin.cacheId, "chainlink", pin.cacheWasmHash);
  }

  const reach = (id: string) => {
    const known = contracts.get(id);
    if (!known) throw new Error(`unexpected contract ${id}`);
    asked.set(known.feed, (asked.get(known.feed) ?? 0) + 1);
    if (down.has(known.feed)) throw new Error("node answers nothing for this feed");
    return known;
  };
  const chainlinkPair = (arg: xdr.ScVal): string => {
    const hex = Buffer.from(scValToNative(arg) as Uint8Array).toString("hex");
    return Object.values(CHAINLINK_FEEDS_MAINNET).find((p) => p.feedId === hex)!.pair;
  };
  const symbolOf = (arg: xdr.ScVal): string => {
    const [kind, value] = scValToNative(arg) as [string, string];
    if (kind === "Other") return value;
    return value === MAINNET_ASSETS.XLM.contract ? "XLM" : "USDC";
  };

  return {
    getNetwork: async () => ({ passphrase: Networks.PUBLIC, protocolVersion: 30 }) as unknown as Awaited<ReturnType<rpc.Server["getNetwork"]>>,
    getHealth: async () => health(clock),
    getContractData: async (id) => reach(String(id)).answer(),
    simulateTransaction: async (tx) => {
      const { contract, method, args } = call(tx);
      const { feed } = reach(contract);
      const at = BigInt(clock.now - 100);
      const priced = (symbol: string, decimals: number) => map([
        ["price", nativeToScVal(scaled(PRICE[symbol]!, decimals), { type: "i128" })],
        ["timestamp", nativeToScVal(at, { type: "u64" })],
      ]);
      const decimals = feed === "reflector" ? 14 : feed === "redstone" ? 8 : 18;
      const out = (v: xdr.ScVal) => sim(v, clock.ledger);
      const coin = method === "lastprice" ? symbolOf(args[0]!)
        : method === "latest_round" ? chainlinkPair(args[0]!).split("/")[0]!
          : null;
      if (coin !== null && down.has(`${feed}:${coin}`)) throw new Error("node answers nothing for this coin");
      if (method === "base") return out(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol("USD")]));
      if (method === "decimals") return out(nativeToScVal(decimals, { type: "u32" }));
      if (method === "resolution") return out(nativeToScVal(300, { type: "u32" }));
      if (method === "description") return out(xdr.ScVal.scvString(chainlinkPair(args[0]!)));
      if (method === "lastprice") return out(priced(coin!, decimals));
      if (method === "latest_round") {
        return out(map([
          ["answer", nativeToScVal(scaled(PRICE[coin!]!, 18), { type: "i128" })],
          ["timestamp", nativeToScVal(at, { type: "u64" })],
        ]));
      }
      if (method === "read_price_and_timestamp") {
        const symbol = contract === REDSTONE_FEEDS_MAINNET.BTC.contractId ? "BTC" : "ETH";
        return out(xdr.ScVal.scvVec([
          nativeToScVal(scaled(PRICE[symbol]!, 8), { type: "i128" }),
          nativeToScVal(at * 1000n, { type: "u64" }),
        ]));
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
}

export interface PoolControls { balanceDown?: boolean; codeHash?: string }

export function fakeTestnetRpc(clock: Clock, controls: PoolControls = {}): TestnetPoolRpc {
  return {
    getNetwork: async () => ({ passphrase: Networks.TESTNET, protocolVersion: 30 }) as unknown as Awaited<ReturnType<rpc.Server["getNetwork"]>>,
    getHealth: async () => health(clock),
    getContractData: async (id) => instance(String(id) === BLEND_TESTNET_PIN.backstop
      ? BLEND_TESTNET_PIN.backstopWasmHash
      : controls.codeHash ?? BLEND_TESTNET_PIN.poolWasmHash),
    simulateTransaction: async (tx) => {
      const { method, args } = call(tx);
      const out = (v: xdr.ScVal) => sim(v, clock.ledger);
      const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
      const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
      if (method === "get_config") return out(map([["bstop_rate", u32(5_000_000)], ["status", u32(0)]]));
      if (method === "pool_data") {
        return out(map([["blnd", i128(4_000_000_000_000n)], ["tokens", i128(100n)], ["usdc", i128(300_000_000_000n)]]));
      }
      if (method === "get_reserve") {
        return out(map([
          ["asset", args[0]!],
          ["config", map([
            ["enabled", xdr.ScVal.scvBool(true)], ["r_base", u32(50_000)], ["r_one", u32(500_000)],
            ["r_three", u32(10_000_000)], ["r_two", u32(1_000_000)], ["util", u32(9_000_000)],
          ])],
          ["data", map([
            ["b_rate", i128(1_000_420_958_375n)], ["b_supply", i128(752_865_772_798n)],
            ["d_rate", i128(1_002_106_229_524n)], ["d_supply", i128(153_660_850_195n)], ["ir_mod", i128(1_000_000n)],
          ])],
        ]));
      }
      if (method === "balance") {
        if (controls.balanceDown) throw new Error("balance not answered");
        return out(i128(600_000_000_000n));
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

const fixture = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

export type Page = "horizon" | "supply" | "status" | "mood" | "toml";
export interface WebControls {
  readonly down: Set<Page>;
  readonly asked: string[];
  /** First day Horizon has; the newest is the clock's own, still unfinished. */
  firstDay: string;
  /** How many days behind the clock the mood page's newest figure is. */
  moodDaysBehind: number;
}

export function webControls(): WebControls {
  return { down: new Set(), asked: [], firstDay: "2027-03-01", moodDaysBehind: 0 };
}

export function fakeWeb(clock: Clock, controls: WebControls): SafeFetchOptions {
  const json = (body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    controls.asked.push(url.toString());
    const page: Page = url.hostname === "horizon.stellar.org" ? "horizon"
      : url.hostname === "dashboard.stellar.org" ? "supply"
        : url.hostname === "status.stellar.org" ? "status"
          : url.hostname === "api.alternative.me" ? "mood" : "toml";
    if (controls.down.has(page)) return new Response("down", { status: 503 });
    if (page === "supply") return json(fixture("../../../packages/market-reader/test/fixtures/lumens.json"));
    if (page === "status") return json({ status: { indicator: "none" } });
    if (page === "toml") return json(fixture("../../../packages/registry/test/fixtures/circle-stellar.toml"));
    if (page === "mood") {
      const limit = Number(url.searchParams.get("limit"));
      const newest = unix(`${dayOf(clock.now)}T00:00:00Z`) - controls.moodDaysBehind * 86_400;
      return json({
        data: Array.from({ length: Math.min(limit, 40) }, (_, i) =>
          ({ value: "15", value_classification: "words never stored", timestamp: String(newest - i * 86_400) })),
      });
    }
    if (url.pathname.startsWith("/accounts/")) return json(fixture("../../../packages/registry/test/fixtures/circle-usdc-account.json"));
    if (url.pathname === "/ledgers") return json({ _embedded: { records: [{ closed_at: new Date(clock.now * 1000).toISOString() }] } });
    const end = Number(url.searchParams.get("end_time") ?? Number.MAX_SAFE_INTEGER);
    const records = [];
    const first = unix(`${controls.firstDay}T00:00:00Z`);
    for (let t = unix(`${dayOf(clock.now)}T00:00:00Z`); t >= first; t -= 86_400) {
      if (t * 1000 >= end) continue;
      if (records.length >= Number(url.searchParams.get("limit"))) break;
      records.push({
        timestamp: String(t * 1000), trade_count: "50", base_volume: "1000000.0000000", counter_volume: "117800.0000000",
        avg: "0.1178000", high: "9.0000000", low: "0.0000001", close_r: { n: "589", d: "5000" },
      });
    }
    return json({ _embedded: { records } });
  }) as typeof fetch;
  return { fetchFn, lookupFn: async () => [{ address: "93.184.216.34", family: 4 }] };
}
