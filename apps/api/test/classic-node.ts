/** A fixture of the classic ledger beside the payment fixture: accounts, trustlines, one account datum and sent transactions. */
import { Keypair, rpc, SorobanDataBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { USDC } from "../../../packages/registry/src/index.ts";

export interface Held { balance: bigint; sequence: bigint; subentries?: number; sponsoring?: number; sponsored?: number; selling?: bigint; weight?: number; memo?: boolean }
export interface Line { balance: bigint; limit?: bigint; authorised?: boolean; selling?: bigint }

const id = (address: string) => Keypair.fromPublicKey(address).xdrPublicKey();
const asset = () => xdr.TrustLineAsset.assetTypeCreditAlphanum4(new xdr.AlphaNum4({ assetCode: Buffer.from("USDC"), issuer: id(USDC.issuer!) }));

export class ClassicNode {
  readonly accounts = new Map<string, Held>();
  readonly lines = new Map<string, Line>();
  /** Every transaction handed to the node, in order. */
  readonly sent: string[] = [];
  private readonly results = new Map<string, { status: "SUCCESS" | "FAILED"; ledger: number }>();
  /** APPLY answers; LOSE applies and gives no answer; DROP gives no answer and applies nothing. */
  send: "APPLY" | "LOSE" | "DROP" = "APPLY";
  /** What the status of the next applied transaction is. */
  outcome: "SUCCESS" | "FAILED" = "SUCCESS";
  /** Authority a transfer's simulation asks for; the honest answer is the source account alone. */
  auth: xdr.SorobanAuthorizationEntry[] | null = null;
  down = false;
  /** Seconds since the epoch: the ledger's clock. */
  now = Math.floor(Date.now() / 1000);
  /** The close time of the oldest ledger the node still holds. */
  oldest = 0;

  /** The network applies a transaction, whoever sends it. */
  apply(tx: Transaction, status: "SUCCESS" | "FAILED" = "SUCCESS"): void {
    const from = this.accounts.get(tx.source)!;
    from.sequence = BigInt(tx.sequence);
    this.results.set(Buffer.from(tx.hash()).toString("hex"), { status, ledger: 500 });
  }

  private account(address: string, a: Held): xdr.LedgerEntryData {
    const counts = new xdr.AccountEntryExtensionV2({ numSponsored: a.sponsored ?? 0, numSponsoring: a.sponsoring ?? 0, signerSponsoringIDs: [], ext: xdr.AccountEntryExtensionV2Ext.v0() });
    return xdr.LedgerEntryData.account(new xdr.AccountEntry({
      accountId: id(address), balance: a.balance, seqNum: a.sequence, numSubEntries: a.subentries ?? 0, inflationDest: null, flags: 0, homeDomain: "",
      thresholds: new Uint8Array([a.weight ?? 1, 0, 0, 0]), signers: [],
      ext: xdr.AccountEntryExt.v1(new xdr.AccountEntryExtensionV1({
        liabilities: new xdr.Liabilities({ buying: 0n, selling: a.selling ?? 0n }), ext: xdr.AccountEntryExtensionV1Ext.v2(counts),
      })),
    }));
  }

  private entry(key: xdr.LedgerKey): xdr.LedgerEntryData | null | undefined {
    const wanted = key.toXdr("base64");
    for (const [address, a] of this.accounts) {
      if (xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id(address) })).toXdr("base64") === wanted) return this.account(address, a);
      if (xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: id(address), dataName: "config.memo_required" })).toXdr("base64") === wanted) {
        return a.memo ? xdr.LedgerEntryData.data(new xdr.DataEntry({ accountId: id(address), dataName: "config.memo_required", dataValue: Buffer.from("1"), ext: xdr.DataEntryExt.v0() })) : null;
      }
    }
    for (const [address, line] of this.lines) {
      if (xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: id(address), asset: asset() })).toXdr("base64") !== wanted) continue;
      return xdr.LedgerEntryData.trustline(new xdr.TrustLineEntry({
        accountId: id(address), asset: asset(), balance: line.balance, limit: line.limit ?? 10n ** 15n, flags: line.authorised === false ? 0 : 1,
        ext: xdr.TrustLineEntryExt.v1(new xdr.TrustLineEntryV1({
          liabilities: new xdr.Liabilities({ buying: 0n, selling: line.selling ?? 0n }), ext: xdr.TrustLineEntryV1Ext.v0(),
        })),
      }));
    }
    return key.type === "account" || key.type === "trustline" || key.type === "data" ? null : undefined;
  }

  /** The payment fixture's client, with the classic ledger and the sends answered here. */
  over(inner: ChainClient): ChainClient {
    return {
      ...inner,
      rpc: async () => {
        const base = await inner.rpc() as rpc.Server;
        const node = Object.create(base) as rpc.Server;
        return Object.assign(node, {
          getLatestLedger: async () => ({ ...await base.getLatestLedger(), closeTime: String(this.now) }),
          getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
            const own = keys.map((key) => [key, this.entry(key)] as const);
            if (own.every(([, val]) => val !== undefined)) return { entries: own.filter(([, val]) => val).map(([key, val]) => ({ key, val })), latestLedger: 500 };
            return base.getLedgerEntries(...keys);
          },
          simulateTransaction: async (tx: Transaction, resources: unknown, mode: string) => {
            if (tx.operations[0]?.type === "extendFootprintTtl") return base.simulateTransaction(tx, resources as never, mode as never);
            const operation = tx.operations[0] as { func: xdr.HostFunction };
            const call = operation.func.value as xdr.InvokeContractArgs;
            if (!this.accounts.has(tx.source) || String(call.functionName) !== "transfer") return base.simulateTransaction(tx, resources as never, mode as never);
            const honest = new xdr.SorobanAuthorizationEntry({
              credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
              rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
            });
            return {
              _parsed: true, id: "FIXTURE", latestLedger: 500, events: [], minResourceFee: "50000", transactionData: new SorobanDataBuilder(),
              result: { auth: this.auth ?? [honest], retval: xdr.ScVal.scvVoid() },
            };
          },
          sendTransaction: async (tx: Transaction) => {
            if (!this.accounts.has(tx.source)) return base.sendTransaction(tx);
            this.sent.push(tx.toXdr());
            if (this.send !== "DROP") this.apply(tx, this.outcome);
            // A lost answer comes with a node that cannot be asked either.
            if (this.send === "LOSE") this.down = true;
            if (this.send !== "APPLY") throw new Error("FIXTURE no answer");
            return { status: "PENDING" };
          },
          getTransaction: async (hash: string) => {
            if (this.down) throw new Error("FIXTURE node unreachable");
            const found = this.results.get(hash);
            const clock = { latestLedgerCloseTime: this.now, oldestLedgerCloseTime: this.oldest };
            return found ? { ...clock, status: found.status, ledger: found.ledger, createdAt: this.now, resultXdr: { feeCharged: 100n, result: { type: "txBadSeq" } } }
              : { ...clock, status: "NOT_FOUND" };
          },
        });
      },
    } as ChainClient;
  }
}
