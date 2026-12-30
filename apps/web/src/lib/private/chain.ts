/**
 * What the private wallet reads from the network itself, at the node fixed in this build. It sends nothing: the relayer does.
 */
import { Account, Address, Contract, Keypair, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { poolReaderOver, type PoolReader } from "@sync-stellar/private-wallet/pool-reader";
import { verifyingKeyToScVal } from "@sync-stellar/private-wallet/xdr";
import { verifyAssetContractsOnChain, type GroupContracts } from "../asset-groups-check.ts";
import { DEFAULT_LEDGER_MS } from "@sync-stellar/domain/ledger-time";
import { ledgerTargetMs, NODE_URL } from "../chain-read.ts";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { fail } from "./errors.ts";
import { ACCOUNT_WASM_SHA256, ASSETS, LENDING, POOL_WASM_SHA256 } from "./pins.ts";

export interface AccountInfo { exists: boolean; xlmAtoms: bigint; masterWeight: number; mediumThreshold: number }
export interface AccountRule { verifier: string; keyData: Uint8Array }
export interface Chain {
  pool(address: string): PoolReader;
  ledger(): Promise<number>;
  /** The network's target close time; five seconds where left out. */
  ledgerMs?(): Promise<number>;
  time(): Promise<number>;
  /** Refuses unless the pool runs the pinned code with the pinned verifying key and the two test coins. */
  checkPool(address: string, verifyingKey: Uint8Array): Promise<void>;
  account(address: string): Promise<AccountInfo>;
  /** The passkeys a smart account holds a plain rule for. Refuses an account that is not running the pinned code. */
  accountRules(account: string): Promise<AccountRule[]>;
  /** Refuses unless the lending pool runs the pinned code. */
  checkLending(): Promise<void>;
  /** What the address has lent of this token: the pool's own units, and what they are worth now, rounded down. */
  lending(address: string, token: string): Promise<{ supplyTokens: bigint; worth: bigint }>;
  /** Refuses unless the group's three contracts run the reviewed code and name each other. */
  checkGroup(contracts: GroupContracts): Promise<void>;
}

const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unread = () => fail("LEDGER_UNREADABLE");

export function testnetChain(url = NODE_URL): Chain {
  const server = new rpc.Server(url, { timeout: 20_000 });
  let checked: Promise<rpc.Server> | null = null;
  const node = () => checked ??= server.getNetwork().then((n) => n.passphrase === TESTNET_PASSPHRASE ? server : fail("WRONG_NETWORK"))
    .catch((error: unknown) => { checked = null; throw error; });

  async function view(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<xdr.ScVal> {
    const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
    const result = await (await node()).simulateTransaction(tx);
    if (rpc.Api.isSimulationError(result) || !result.result) return unread();
    return result.result.retval;
  }
  const native = async (contract: string, fn: string, args?: xdr.ScVal[]) => scValToNative(await view(contract, fn, args)) as unknown;
  async function instance(contract: string) {
    const data = (await (await node()).getLedgerEntries(new Contract(contract).getFootprint())).entries[0]?.val;
    if (!data || data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return unread();
    const { executable, storage } = data.contractData.val.instance;
    if (executable.type !== "contractExecutableWasm") return unread();
    return { wasmHash: hex(executable.wasmHash.toXdr()), storage: storage ?? [] };
  }
  const time = async () => Number((await (await node()).getLatestLedger()).closeTime);
  async function account(address: string): Promise<AccountInfo> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));
    const found = (await (await node()).getLedgerEntries(key)).entries[0]?.val;
    if (!found) return { exists: false, xlmAtoms: 0n, masterWeight: 1, mediumThreshold: 0 };
    if (found.type !== "account") return unread();
    const thresholds = new Uint8Array((found.account.thresholds as unknown as { toBytes?: () => Uint8Array }).toBytes?.() ?? found.account.thresholds as unknown as Uint8Array);
    return { exists: true, xlmAtoms: BigInt(found.account.balance.toString()), masterWeight: thresholds[0]!, mediumThreshold: thresholds[2]! };
  }

  return {
    checkGroup: verifyAssetContractsOnChain,
    pool: (address) => poolReaderOver({ read: (fn, args) => native(address, fn, args), time }),
    ledger: async () => (await (await node()).getLatestLedger()).sequence,
    time,
    account,
    // A way out of the pool is not held up for this setting: five seconds stands where it cannot be read.
    ledgerMs: () => ledgerTargetMs().catch(() => DEFAULT_LEDGER_MS),
    async checkPool(address, verifyingKey) {
      const { wasmHash, storage } = await instance(address);
      if (wasmHash !== POOL_WASM_SHA256) return fail("WRONG_POOL");
      const entry = (name: string) => storage.find((e) => {
        const key = e.key.type === "scvVec" ? e.key.vec?.[0] : undefined;
        return key?.type === "scvSymbol" && key.sym.toString() === name;
      })?.val;
      if (entry("Verifier")?.toXdr("base64") !== verifyingKeyToScVal(verifyingKey).toXdr("base64")) return fail("WRONG_POOL");
      const config = await native(address, "config") as { config?: { tokens?: unknown[] } };
      const tokens = config.config?.tokens?.map(String);
      if (tokens?.join() !== ASSETS.map((a) => a.contract).join()) return fail("WRONG_POOL");
    },
    async accountRules(address) {
      if ((await instance(address)).wasmHash !== ACCOUNT_WASM_SHA256) return unread();
        const count = Number(await native(address, "get_context_rules_count"));
      const rules: AccountRule[] = [];
      for (let id = 0, seen = 0; seen < count && id < 256; id++) {
        let value: { context_type?: unknown[]; signers?: unknown[][]; policies?: unknown[]; valid_until?: unknown };
        try {
          value = await native(address, "get_context_rule", [xdr.ScVal.scvU32(id)]) as typeof value;
        } catch {
          continue;
        }
        seen++;
        const signer = value.signers?.length === 1 && value.signers[0]![0] === "External" ? value.signers[0]! : null;
        if (value.context_type?.[0] === "Default" && signer && value.policies?.length === 0 && value.valid_until == null) {
          rules.push({ verifier: String(signer[1]), keyData: new Uint8Array(signer[2] as Uint8Array) });
        }
      }
      return rules;
    },
    async checkLending() {
      if ((await instance(LENDING.pool)).wasmHash !== LENDING.codeHash) return fail("WRONG_POOL");
    },
    async lending(address, token) {
      const [reserve, positions] = await Promise.all([
        native(LENDING.pool, "get_reserve", [Address.fromString(token).toScVal()]) as Promise<{ config?: { index?: number }; data?: { b_rate?: bigint } }>,
        native(LENDING.pool, "get_positions", [Address.fromString(address).toScVal()]) as Promise<{ supply?: Record<string, bigint> }>,
      ]);
      const index = reserve.config?.index, rate = reserve.data?.b_rate;
      if (typeof index !== "number" || typeof rate !== "bigint" || !positions.supply) return unread();
      const supplyTokens = positions.supply[String(index)] ?? 0n;
      return { supplyTokens, worth: supplyTokens * rate / 1_000_000_000_000n };
    },
  };
}
