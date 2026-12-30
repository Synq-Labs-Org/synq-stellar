/**
 * TEST ONLY: LOCAL_UNIT stand-in for the Soroban RPC. No network. It keeps just enough contract state for this API's
 * calls and verifies no signature, so nothing it reports is evidence of on-chain behaviour.
 */
import { createHash } from "node:crypto";
import { Account, Address, Asset, nativeToScVal, scValToNative, SorobanDataBuilder, StrKey, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, credentialsOf, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { contractIdFor } from "../../../packages/sponsor/src/index.ts";

export const fixtureContract = (name: string) => StrKey.encodeContract(createHash("sha256").update(name).digest());

interface Rule { id: number; name: string; verifier: string; keyData: Buffer }
interface Deployed { wasmHash: string; rules: Rule[]; nextId: number }

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(key), val });
const signersOf = (value: xdr.ScVal) => (scValToNative(value) as [string, string, Uint8Array][]).map((s) => ({ verifier: s[1], keyData: Buffer.from(s[2]) }));

export class LocalChain {
  /** ACCEPT includes it. LOSE_RESPONSE includes it but the reply is lost. DROP never arrives. */
  send: "ACCEPT" | "LOSE_RESPONSE" | "DROP" = "ACCEPT";
  /** Set to report other code than what was deployed when a contract is read back. */
  readBackWasmHash: string | null = null;
  offsetSeconds = 0;
  /** How far behind the latest ledger simulations answer from. */
  readLag = 0;
  ledger = 1000;
  /** The XLM any account holds, in stroops. Null: the balance cannot be read. */
  xlmStroops: bigint | null = 100_000_000_000n;
  /** Awaited before a contract call is simulated, so a test can hold a request in the middle. */
  onSimulate: ((fn: string, mode: string | undefined) => Promise<void>) | null = null;
  readonly sent: string[] = [];
  /** How many times ledger entries were asked for. */
  reads = 0;
  /** Accounts with state other code wrote: the account check refuses them, and nothing else reads it. */
  readonly foreign = new Set<string>();
  /** Accounts whose rules are archived: a simulated read answers, and says a restore would be needed to send. */
  readonly archived = new Set<string>();
  readonly included = new Set<string>();
  /** `address:nonce` of every authorization in an included transaction. */
  private readonly usedNonces = new Set<string>();
  readonly contracts = new Map<string, Deployed>();

  private now() { return Math.floor(Date.now() / 1000) + this.offsetSeconds; }

  client() {
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.port() });
  }

  protected port(): RpcPort {
    const ok = (auth: xdr.SorobanAuthorizationEntry[], retval: xdr.ScVal) => ({
      _parsed: true, id: "FIXTURE", latestLedger: this.ledger - this.readLag, events: [], minResourceFee: "5000",
      transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval },
    });
    const failed = () => ({ _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "FIXTURE no such contract or rule" });
    const port = {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getAccount: async (id: string) => new Account(id, String(100 + this.included.size)),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: String(this.now()) }),
      simulateTransaction: async (tx: Transaction, _resources: unknown, mode?: string) => {
        const operation = tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
        const func = operation.func;
        if (func.type === "hostFunctionTypeCreateContractV2") {
          const own = new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
            rootInvocation: new xdr.SorobanAuthorizedInvocation({
              function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(func.createContractV2), subInvocations: [],
            }),
          });
          return ok(mode === "record" ? [own] : operation.auth ?? [], xdr.ScVal.scvVoid());
        }
        if (func.type !== "hostFunctionTypeInvokeContract") return failed();
        const call = func.invokeContract;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = call.functionName.toString();
        await this.onSimulate?.(fn, mode);
        const read = (value: xdr.ScVal) => ({
          ...ok([], value),
          ...(this.archived.has(contract) ? { restorePreamble: { minResourceFee: "5000", transactionData: new SorobanDataBuilder() } } : {}),
        });
        if (fn === "balance" && contract === Asset.native().contractId(TESTNET_PASSPHRASE)) {
          return this.xlmStroops === null ? failed() : ok([], nativeToScVal(this.xlmStroops, { type: "i128" }));
        }
        if (fn === "get_context_rules_count") return read(nativeToScVal(this.contracts.get(contract)?.rules.length ?? 0, { type: "u32" }));
        if (fn === "get_context_rule") {
          const rule = this.contracts.get(contract)?.rules.find((r) => r.id === Number(scValToNative(call.args[0]!)));
          if (!rule) return failed();
          return read(xdr.ScVal.scvMap([
            entry("context_type", xdr.ScVal.scvVec([sym("Default")])), entry("name", xdr.ScVal.scvString(rule.name)), entry("policies", xdr.ScVal.scvVec([])),
            entry("signers", xdr.ScVal.scvVec([xdr.ScVal.scvVec([sym("External"), nativeToScVal(Address.fromString(rule.verifier)), xdr.ScVal.scvBytes(rule.keyData)])])),
            entry("valid_until", xdr.ScVal.scvVoid()),
          ]));
        }
        if (mode !== "record") return ok(operation.auth ?? [], xdr.ScVal.scvVoid());
        // Who must authorize: the account for its own rules, otherwise the member named first.
        const signer = fn.endsWith("_context_rule") ? contract : String(scValToNative(call.args[0]!));
        return ok([new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
            address: Address.fromString(signer).toScAddress(), nonce: BigInt(this.ledger++), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
          })),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
        })], xdr.ScVal.scvVoid());
      },
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(hash);
        if (this.send === "DROP") throw new Error("FIXTURE connection reset before the request arrived");
        this.included.add(hash);
        this.apply(tx);
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => ({
        txHash: hash, latestLedger: this.ledger, latestLedgerCloseTime: String(this.now()), oldestLedger: 1, oldestLedgerCloseTime: String(this.now() - 100_000),
        ...(this.included.has(hash) ? { status: "SUCCESS", ledger: this.ledger, resultXdr: { feeCharged: 3000n } } : { status: "NOT_FOUND" }),
      }),
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
        read: this.reads++,
        latestLedger: this.ledger,
        entries: keys.flatMap((key) => {
          const val = this.entry(key);
          return val ? [{ key, val, liveUntilLedgerSeq: this.ledger + 100_000 }] : [];
        }),
      }),
    };
    return port as unknown as RpcPort;
  }

  /** Code, instances, and a smart account's rules and signers as the pinned account code lays them out. */
  protected entry(key: xdr.LedgerKey): unknown {
    if (key.type === "contractCode") return { type: "contractCode" };
    if (key.type !== "contractData") return null;
    const id = Address.fromScAddress(key.contractData.contract).toString();
    if (key.contractData.key.type === "scvLedgerKeyNonce") {
      return this.usedNonces.has(`${id}:${key.contractData.key.nonceKey.nonce}`) ? { type: "contractData" } : null;
    }
    const found = this.contracts.get(id);
    const data = (val: unknown) => ({ type: "contractData", contractData: { val } });
    if (key.contractData.key.type === "scvVec") {
      const [name, at] = key.contractData.key.vec!.map((v) => scValToNative(v) as unknown);
      const rule = found?.rules.find((r) => r.id === at);
      if (!rule) return null;
      if (name === "ContextRuleData") {
        return data(xdr.ScVal.scvMap([
          entry("context_type", xdr.ScVal.scvVec([sym("Default")])), entry("name", xdr.ScVal.scvString(rule.name)), entry("policy_ids", xdr.ScVal.scvVec([])),
          entry("signer_ids", xdr.ScVal.scvVec([xdr.ScVal.scvU32(rule.id)])), entry("valid_until", xdr.ScVal.scvVoid()),
        ]));
      }
      return name === "SignerData" ? data(xdr.ScVal.scvMap([entry("count", xdr.ScVal.scvU32(1)),
        entry("signer", xdr.ScVal.scvVec([sym("External"), nativeToScVal(Address.fromString(rule.verifier)), xdr.ScVal.scvBytes(rule.keyData)]))])) : null;
    }
    const verifier = id === TESTNET_SMART_ACCOUNT.webauthnVerifier;
    if (!found && !verifier) return null;
    const wasm = Buffer.from(verifier ? TESTNET_SMART_ACCOUNT.verifierWasmHash : this.readBackWasmHash ?? found!.wasmHash, "hex");
    const counters: [string, number][] = found?.rules.length ? [["Count", found.rules.length], ["NextId", found.nextId]] : [];
    if (this.foreign.has(id)) counters.push(["Other", 1]);
    const storage = counters.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym(k)]), val: xdr.ScVal.scvU32(v) }));
    return data({ type: "scvContractInstance", instance: {
      executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => wasm } }, storage: storage.length ? storage : this.storageOf(id),
    } });
  }

  /** What a contract keeps in its instance besides a smart account's counters. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a subclass with group contracts answers by address
  protected storageOf(contract: string): xdr.ScMapEntry[] | null { return null; }

  private apply(tx: Transaction) {
    for (const auth of (tx.operations[0] as unknown as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? []) {
      const credentials = credentialsOf(auth);
      if (credentials) this.usedNonces.add(`${Address.fromScAddress(credentials.address).toString()}:${credentials.nonce}`);
    }
    const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
    if (func.type === "hostFunctionTypeCreateContractV2") {
      const create = func.createContractV2;
      const preimage = create.contractIdPreimage as unknown as { fromAddress: { salt: Buffer | { toBytes(): Uint8Array } } };
      const raw = preimage.fromAddress.salt;
      const id = contractIdFor(TESTNET_PASSPHRASE, tx.source, Buffer.from("toBytes" in raw ? raw.toBytes() : raw));
      const executable = create.executable as unknown as { wasmHash: { toXdr(): Uint8Array } };
      const rules = signersOf(create.constructorArgs[0]!).map((s, i) => ({ id: i, name: "owner", ...s }));
      this.contracts.set(id, { wasmHash: Buffer.from(executable.wasmHash.toXdr()).toString("hex"), rules, nextId: rules.length });
    } else if (func.type === "hostFunctionTypeInvokeContract") {
      const call = func.invokeContract;
      const target = this.contracts.get(Address.fromScAddress(call.contractAddress).toString());
      const fn = call.functionName.toString();
      if (target && fn === "add_context_rule") {
        const [signer] = signersOf(call.args[3]!);
        target.rules.push({ id: target.nextId++, name: String(scValToNative(call.args[1]!)), ...signer! });
      } else if (target && fn === "remove_context_rule") {
        target.rules = target.rules.filter((r) => r.id !== Number(scValToNative(call.args[0]!)));
      }
    }
  }
}
