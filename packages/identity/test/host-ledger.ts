/**
 * LOCAL_UNIT FIXTURE. An in-process stand-in that follows the host's authorization nonce rule, so that what two signed
 * entries can do together can be shown: an entry works up to its expiry ledger; its nonce is used only by a transaction
 * that succeeds; a used nonce is remembered until that expiry and at least 720 ledgers from the ledger that used it. Signatures are not verified, no contract
 * runs and nothing here is evidence of on-chain behaviour.
 */
import { randomBytes } from "node:crypto";
import { Address, Account, Keypair, nativeToScVal, Operation, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { createChainClient, credentialsOf, type Invocation, type RpcPort } from "@sync-stellar/chain-stellar";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";

export interface Rule { readonly id: number; readonly verifier: string; readonly keyData: Buffer }

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(key), val });

const invocation = (node: Invocation): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(node.contract).toScAddress(), functionName: node.fn, args: [...node.args],
  })),
  subInvocations: (node.sub ?? []).map(invocation),
});

export class HostLedger {
  ledger = 5000;
  /** How far past the real ledger the node claims to be. */
  ahead = 0;
  private readonly started = Date.now();
  /** The time on our own clock, when every ledger takes the usual 5 s. */
  readonly clock = () => this.started + (this.ledger - 5000) * 5000;
  rules: Rule[] = [];
  /** Nested calls of the next recordings, as the contract would ask for them. */
  sub: Invocation[] = [];
  private readonly sent = new Map<string, { ledger: number; contract: string; fn: string; envelope: xdr.TransactionEnvelope }>();
  /** Event reading fails, finds nothing, or begins only here. */
  events: "OK" | "DOWN" | "SILENT" = "OK";
  oldestLedger = 1;
  /** How far behind the ledger the node that answers entry reads is. */
  readLag = 0;
  /** `account:nonce` to the last ledger it is remembered in. */
  private readonly used = new Map<string, number>();
  /** The names of the calls that took effect, in order. */
  readonly effects: string[] = [];

  /**
   * `wrap`: how a stranger carries the entry. FEE_BUMP puts the transaction inside a fee bump; VIA_CONTRACT invokes
   * another contract, which makes the call the entry authorizes, so the entry is not on the invoked call.
   */
  submit(signed: string, outcome: "SUCCEEDS" | "FAILS" = "SUCCEEDS", wrap?: "FEE_BUMP" | "VIA_CONTRACT"): "TOOK_EFFECT" | "FAILED" | "EXPIRED" | "NONCE_USED" {
    const auth = xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64");
    const { address, nonce, signatureExpirationLedger: expiry } = credentialsOf(auth)!;
    const key = `${Address.fromScAddress(address).toString()}:${nonce}`;
    if (this.ledger > expiry) return "EXPIRED";
    if (this.remembered(key)) return "NONCE_USED";
    if (outcome === "FAILS") return "FAILED";
    this.used.set(key, Math.max(expiry, this.ledger + 719));
    const root = (auth.rootInvocation.function as unknown as { contractFn: xdr.InvokeContractArgs }).contractFn;
    const contract = Address.fromScAddress(root.contractAddress).toString();
    const fn = root.functionName.toString();
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(Operation.invokeContractFunction(wrap === "VIA_CONTRACT"
        ? { contract: fixtureAddress("relay"), function: "relay", args: [], auth: [auth] }
        : { contract, function: fn, args: [...root.args], auth: [auth] })).setTimeout(60).build();
    const sent = wrap === "FEE_BUMP" ? TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "1000", tx, TESTNET_PASSPHRASE) : tx;
    // The events are still the called contract's.
    this.sent.set(Buffer.from(sent.hash()).toString("hex"), { ledger: this.ledger, contract, fn, envelope: sent.toEnvelope() });
    this.effects.push(fn);
    return "TOOK_EFFECT";
  }

  private remembered(key: string) {
    return (this.used.get(key) ?? -1) >= this.ledger;
  }

  /** The hash of the transaction that last took effect. */
  lastHash() {
    return [...this.sent.keys()].at(-1)!;
  }

  client() {
    const port = {
      getHealth: async () => ({ status: "healthy", oldestLedger: this.oldestLedger, latestLedger: this.ledger }),
      getEvents: async (request: { startLedger?: number; filters: { contractIds: string[] }[] }) => {
        if (this.events === "DOWN") throw new Error("FIXTURE events down");
        const events = this.events === "SILENT" ? [] : [...this.sent].filter(([, t]) => request.filters[0]!.contractIds.includes(t.contract)
          && t.ledger >= (request.startLedger ?? this.ledger)).map(([hash, t]) => ({
          id: `${hash}-0`, contractId: t.contract, ledger: t.ledger, txHash: hash, topic: [sym(t.fn)], value: xdr.ScVal.scvVoid(),
        }));
        return { events, cursor: `${BigInt(this.ledger) << 32n}-0`, latestLedger: this.ledger };
      },
      getTransaction: async (hash: string) => (this.sent.has(hash)
        ? { status: "SUCCESS", envelopeXdr: this.sent.get(hash)!.envelope } : { status: "NOT_FOUND" }),
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getAccount: async (id: string) => new Account(id, "1"),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: "0" }),
      simulateTransaction: async (tx: Transaction) => {
        const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
        const contract = Address.fromScAddress(call.contractAddress).toString();
        const fn = call.functionName.toString();
        const ok = (auth: xdr.SorobanAuthorizationEntry[], retval: xdr.ScVal) => ({
          _parsed: true, id: "FIXTURE", latestLedger: this.ledger + this.ahead, events: [], minResourceFee: "1", transactionData: new SorobanDataBuilder(), result: { auth, retval },
        });
        if (fn === "get_context_rules_count") return ok([], nativeToScVal(this.rules.length, { type: "u32" }));
        if (fn === "get_context_rule") {
          const rule = this.rules[Number((call.args[0] as xdr.ScVal & { u32: number }).u32)];
          if (!rule) return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "FIXTURE no rule" };
          return ok([], xdr.ScVal.scvMap([
            entry("context_type", xdr.ScVal.scvVec([sym("Default")])), entry("name", xdr.ScVal.scvString("fixture")), entry("policies", xdr.ScVal.scvVec([])),
            entry("signers", xdr.ScVal.scvVec([xdr.ScVal.scvVec([sym("External"), nativeToScVal(Address.fromString(rule.verifier)), xdr.ScVal.scvBytes(rule.keyData)])])),
            entry("valid_until", xdr.ScVal.scvVoid()),
          ]));
        }
        // The account that must authorize: its own for its rules, otherwise the address named first.
        const signer = fn.endsWith("_context_rule") ? contract : Address.fromScAddress((call.args[0] as xdr.ScVal & { address: xdr.ScAddress }).address).toString();
        return ok([new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
            address: Address.fromString(signer).toScAddress(), nonce: randomBytes(8).readBigInt64BE(), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
          })),
          rootInvocation: invocation({ contract, fn, args: [...call.args], sub: this.sub }),
        })], xdr.ScVal.scvVoid());
      },
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        const data = key.type === "contractData" ? key.contractData : null;
        if (data?.key.type !== "scvLedgerKeyNonce" || data.durability.name !== "temporary") return { entries: [], latestLedger: this.ledger };
        const found = this.remembered(`${Address.fromScAddress(data.contract).toString()}:${data.key.nonceKey.nonce}`);
        const asOf = this.ledger + this.ahead - this.readLag;
        return { latestLedger: asOf, entries: found && this.readLag === 0 ? [{ key }] : [] };
      },
    };
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: port as unknown as RpcPort });
  }
}

export const fixtureAddress = (name: string) => StrKey.encodeContract(Buffer.alloc(32, name));
