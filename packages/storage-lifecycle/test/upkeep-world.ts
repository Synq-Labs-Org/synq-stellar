/** FIXTURE: a world of invented contracts for the upkeep tests. Nothing reaches a network. */
import { hash, Keypair, Networks, type rpc, type Transaction } from "@stellar/stellar-sdk";
import {
  balance, createMemoryUpkeepStore, DAY_LEDGERS, instance,
  type InventoryRows, type UpkeepConfig, type UpkeepDeps, type UpkeepTransport,
} from "../src/index.ts";
import { contractId, i128, FixtureLedger, LATEST, map } from "./fixture-ledger.ts";

export const wasmHash = (name: string) => Buffer.from(hash(Buffer.from(name)));
export const wasmHex = (name: string) => wasmHash(name).toString("hex");
export const DAY = DAY_LEDGERS;
export const SOURCE_KEY = Keypair.random();
export const SOURCE = SOURCE_KEY.publicKey();
export const SPONSOR = Keypair.random().publicKey();
export const NOW = new Date("2026-12-24T12:00:00Z");

export const ids = {
  router: contractId("router"), factory: contractId("factory"), verifier: contractId("verifier"),
  token: contractId("token"), vault1: contractId("vault1"), mandate1: contractId("mandate1"), authority1: contractId("authority1"),
  vault2: contractId("vault2"), mandate2: contractId("mandate2"), authority2: contractId("authority2"),
  member: contractId("member"), funded: contractId("funded"), empty: contractId("empty"), extra: contractId("extra"),
};

export const sharedCode = [
  { label: "group vault code", wasmHash: wasmHex("vault"), priority: 1 },
  { label: "group mandate code", wasmHash: wasmHex("mandate"), priority: 2 },
  { label: "group authority code", wasmHash: wasmHex("authority"), priority: 2 },
  { label: "deposit receiver code", wasmHash: wasmHex("receiver"), priority: 2 },
  { label: "passkey account code", wasmHash: wasmHex("account"), priority: 1 },
];

export function config(over: Partial<UpkeepConfig> = {}): UpkeepConfig {
  return {
    enabled: true, send: false, networkPassphrase: Networks.TESTNET, rpcUrl: "https://soroban-testnet.stellar.org",
    source: SOURCE, forbiddenSources: [SPONSOR], contracts: [
      { name: "router", address: ids.router, priority: 3 },
      { name: "factory", address: ids.factory, priority: 3 },
      { name: "passkey verifier", address: ids.verifier, priority: 2 },
    ],
    extraContracts: [{ name: "later contract", address: ids.extra, priority: 4 }], sharedCode,
    extendBelowDays: 45, extendToDays: 120, dailyCeilingStroops: 100n * 10_000_000n, monthlyCeilingStroops: 500n * 10_000_000n,
    minReserveStroops: 2n * 10_000_000n, minIntervalHours: 24, retryMinutes: 30, lockSeconds: 300,
    maxGroups: 50, maxReceivers: 20, maxAccounts: 20, maxTransactionsPerRun: 20,
    includeGroups: true, includeReceivers: true, includeAccounts: true, confirmAttempts: 2, nativeSac: ids.token,
    // The money entries are covered in money.test.ts; these vaults are bare instances.
    usdcSac: ids.token, eurcSac: ids.token, includeMoney: false, assetVaults: [],
    ...over,
  };
}

export function rows(over: Partial<InventoryRows> = {}): InventoryRows {
  return {
    groups: [
      { groupId: "g1", vault: ids.vault1, mandate: ids.mandate1, authority: ids.authority1 },
      { groupId: "g2", vault: ids.vault2, mandate: ids.mandate2, authority: ids.authority2 },
    ],
    totalGroups: 2, receivers: [{ receiver: ids.funded, asset: ids.token }, { receiver: ids.empty, asset: ids.token }], totalReceivers: 2,
    accounts: [ids.member], totalAccounts: 1, ...over,
  };
}

export function setup(days = 100, options: {
  lifetime?: (t: ReturnType<typeof instance>, wasm?: string) => number;
  balance?: bigint;
  rows?: InventoryRows;
  now?: Date;
  config?: Partial<UpkeepConfig>;
  getTransaction?: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
  sendStatus?: string;
  limits?: UpkeepDeps["limits"];
} = {}) {
  const ledger = new FixtureLedger();
  const lifetime = (name: string) => LATEST + (options.lifetime ? options.lifetime(instance(ids.router, name), name) : days * DAY);
  const put = (address: string, wasm: string, name: string, storage: Record<string, unknown> = {}) =>
    ledger.putContract(address, wasm, storage as never, lifetime(name));
  put(ids.router, "router", "router"); put(ids.factory, "factory", "factory"); put(ids.verifier, "verifier", "verifier");
  put(ids.extra, "extra", "extra");
  put(ids.vault1, "vault", "vault1"); put(ids.mandate1, "mandate", "mandate1"); put(ids.authority1, "authority", "authority1");
  put(ids.vault2, "vault", "vault2"); put(ids.mandate2, "mandate", "mandate2"); put(ids.authority2, "authority", "authority2");
  put(ids.member, "account", "member");
  put(ids.funded, "receiver", "funded"); put(ids.empty, "receiver", "empty");
  // Every contract's code lives as long as the instance unless a test overrides it below.
  const putBal = (holder: string, amount: bigint) => ledger.put(balance(ids.token, holder, "x"), map({ amount: i128(amount) }));
  putBal(ids.funded, 500n); putBal(ids.empty, 0n);
  const sourceBalance = options.balance ?? 1_000_000_000n;

  const sent: Transaction[] = [];
  const lines: string[] = [];
  const baseLedgerPort = ledger.port;
  const server = {
    ...ledger.port,
    getLedgerEntries: async (...keys: Parameters<typeof baseLedgerPort.getLedgerEntries>) => {
      const accountKeys = keys.filter((k) => k.type === "account");
      const contractKeys = keys.filter((k) => k.type !== "account");
      const answer = contractKeys.length ? await baseLedgerPort.getLedgerEntries(...contractKeys) : { latestLedger: LATEST, entries: [] };
      return {
        latestLedger: answer.latestLedger,
        entries: [
          ...answer.entries,
          ...accountKeys.map((key) => ({
            key, val: { type: "account", account: { balance: sourceBalance } },
          })),
        ],
      } as unknown as Awaited<ReturnType<typeof baseLedgerPort.getLedgerEntries>>;
    },
    sendTransaction: async (tx: Transaction) => {
      sent.push(tx);
      return { status: options.sendStatus ?? "PENDING" } as unknown as rpc.Api.SendTransactionResponse;
    },
    getTransaction: async (txHash: string) => options.getTransaction
      ? options.getTransaction(txHash)
      : ({ status: "SUCCESS", latestLedgerCloseTime: 1000, oldestLedgerCloseTime: 0 } as unknown as rpc.Api.GetTransactionResponse),
    getNetwork: async () => ({ passphrase: Networks.TESTNET }),
  } as unknown as NonNullable<UpkeepDeps["server"]>;
  const transport: UpkeepTransport = {
    send: async (_server, tx) => {
      const answer = await (server as unknown as { sendTransaction: (t: Transaction) => Promise<rpc.Api.SendTransactionResponse> }).sendTransaction(tx);
      return answer;
    },
  };
  const store = createMemoryUpkeepStore();
  const deps: UpkeepDeps = {
    store, server, inventoryRows: options.rows ?? rows(), transport,
    wait: async () => {}, now: () => options.now ?? NOW, log: (line) => lines.push(line),
    limits: options.limits ?? { footprintEntries: 400, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 200, diskReadBytes: 200_000, maxExtendTo: 3_110_399 },
  };
  return { ledger, server, store, deps, sent, lines };
}

