/**
 * FIXTURE ledger: a local JSON-RPC stand-in for Stellar RPC, so the real upstream x402 client, resource server and
 * facilitator code run with no network. It holds one token's transfers and lets an auth nonce execute once, as the
 * Soroban host does. It does not check signatures. Nothing it produces is chain evidence.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Address, Config, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import { readTransfer, type SignedTransfer } from "../src/index.ts";

// A public testnet account's ledger entry, used only so that getAccount parses (ledger 6391375).
const ACCOUNT_ENTRY = "AAAAAAAAAAAe7vHlqoiwEx3KaVJu4t6vK+ftw6y12fOXmqUBw+28SQAAABdIduecAGGGTgAAAAEAAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAADAAAAAABhhk8AAAAAaysBdA==";

// A real testnet ledger header (getLatestLedger), because the SDK refuses a reply without one.
const HEADER = "AAAAHn9HB1tKpoNQJDV1cs6JppBkry/7/rma1TIfEUJpiXppfq8mXMf7GCTFlZ7bg65wngyIzUilkq/aHzREs1CWeHoAAAAAaysCMgAAAAAAAAADAAABoqAAlrgAAAAAtV0Qsrt9KE7VwDpHpeG1kMkPV4NVRxzEUHu+ggTSPIsAAABAX+LvWprFJ8QQFjz9FXQ/emCj6XNfDG1gM3aM5FXzx7fFi43o2V+q1Nuumu2F3khHBxJUo4XCAoPrGgzrVL9eCuyrkxc+0vQ6PHaNni9Bjvdgn0r2lwkHcq5UYnXER7Wah5fCsn++yB99jcJJEQ8M2GTqZR0cJcClFmaD/xsajZwAYYZ1DeC2s6dkAAAAAHPIL87ZfwAAAAAAAAAAABWXsgAAAGQATEtAAAAAyHDk7zgNMO3PqjKuV7LRZLq+yy24ocQvxX39O9OSLjgEZ2BuqoTkZVS3d7Du962XQUF6BptuMl6TLhzf0jjQz93V16RWfairioApXfG8cq5E1GM1joGxnWYPq6rOxdy65NagLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==";
const META = xdr.LedgerCloseMeta.v0(new xdr.LedgerCloseMetaV0({
  ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
    hash: new Uint8Array(32), header: xdr.LedgerHeader.fromXdr(HEADER, "base64"), ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
  }),
  txSet: new xdr.TransactionSet({ previousLedgerHash: new Uint8Array(32), txs: [] }),
  txProcessing: [], upgradesProcessing: [], scpInfo: [],
})).toXDR("base64");

interface Executed extends SignedTransfer { readonly txHash: string; readonly ledger: number; readonly envelope: string }

export async function localLedger() {
  // The upstream client gives no allowHttp option for its RPC; this is the SDK's global, set in tests only.
  Config.setAllowHttp(true);
  const state = { sequence: 1000, executed: [] as Executed[], submissions: 0 };
  const b64 = (v: { toXDR(f: "base64"): string }) => v.toXDR("base64");

  function simulate(envelope: string) {
    const tx = TransactionBuilder.fromXDR(envelope, TESTNET_PASSPHRASE) as Transaction;
    const op = tx.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("unsupported");
    const call = op.func.invokeContract;
    const [from, to, amount] = call.args.map((a) => scValToNative(a) as unknown);
    const signed = readTransfer(tx);
    if (signed && state.executed.some((e) => e.nonce === signed.nonce && e.from === signed.from)) {
      return { error: "HostError: Error(Auth, ExistingValue) nonce already used", latestLedger: state.sequence };
    }
    const auth = op.auth?.length ? op.auth : [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: Address.fromString(from as string).toScAddress(), nonce: BigInt(`0x${randomBytes(7).toString("hex")}`),
        signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
      })),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [],
      }),
    })];
    const contract = call.contractAddress;
    if (contract.type !== "scAddressTypeContract") throw new Error("not a contract");
    const event = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(), contractId: contract.contractId, type: xdr.ContractEventType.contract,
        body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("transfer"), nativeToScVal(Address.fromString(from as string)), nativeToScVal(Address.fromString(to as string))],
          data: nativeToScVal(amount, { type: "i128" }),
        })),
      }),
    });
    return {
      latestLedger: state.sequence, minResourceFee: "100", transactionData: b64(new SorobanDataBuilder().build()),
      events: [b64(event)], results: [{ auth: auth.map(b64), xdr: b64(xdr.ScVal.scvVoid()) }],
    };
  }

  function send(envelope: string) {
    state.submissions++;
    const tx = TransactionBuilder.fromXDR(envelope, TESTNET_PASSPHRASE) as Transaction;
    const signed = readTransfer(tx);
    const txHash = Buffer.from(tx.hash()).toString("hex");
    if (!signed || signed.validUntilLedger < state.sequence || state.executed.some((e) => e.nonce === signed.nonce && e.from === signed.from)) {
      return { status: "ERROR", hash: txHash, latestLedger: state.sequence };
    }
    state.executed.push({ ...signed, txHash, ledger: ++state.sequence, envelope });
    return { status: "PENDING", hash: txHash, latestLedger: state.sequence };
  }

  function getTransaction(hash: string) {
    const found = state.executed.find((e) => e.txHash === hash);
    const base = { latestLedger: state.sequence, latestLedgerCloseTime: "1", oldestLedger: 1, oldestLedgerCloseTime: "1", txHash: hash };
    if (!found) return { ...base, status: "NOT_FOUND" };
    return {
      ...base, status: "SUCCESS", ledger: found.ledger, createdAt: "1", applicationOrder: 1, feeBump: false,
      envelopeXdr: found.envelope,
      resultXdr: b64(new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0() })),
      resultMetaXdr: b64(xdr.TransactionMeta.operations([])),
    };
  }

  function getEvents(startLedger: number) {
    const events = state.executed.filter((e) => e.ledger >= startLedger).map((e, i) => ({
      type: "contract", ledger: e.ledger, ledgerClosedAt: "2026-01-01T00:00:00Z", contractId: e.asset,
      id: `${BigInt(e.ledger) << 32n}-${i}`, txHash: e.txHash, inSuccessfulContractCall: true,
      topic: [b64(xdr.ScVal.scvSymbol("transfer"))], value: b64(nativeToScVal(e.amount, { type: "i128" })),
    }));
    return { events, latestLedger: state.sequence, cursor: `${BigInt(state.sequence) << 32n}-0` };
  }

  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (c: Buffer) => { body += c.toString(); });
    request.on("end", () => {
      if (request.method !== "POST") return void response.writeHead(404).end();
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: { transaction: string; hash: string; keys: string[]; startLedger?: number } };
      const methods: Record<string, () => unknown> = {
        getNetwork: () => ({ passphrase: TESTNET_PASSPHRASE, protocolVersion: "23" }),
        getLatestLedger: () => ({ id: "0".repeat(64), protocolVersion: "23", sequence: state.sequence, closeTime: "1", headerXdr: HEADER, metadataXdr: META }),
        simulateTransaction: () => simulate(params.transaction),
        getLedgerEntries: () => ({ latestLedger: state.sequence, entries: [{ key: params.keys[0], xdr: ACCOUNT_ENTRY, lastModifiedLedgerSeq: 1 }] }),
        sendTransaction: () => send(params.transaction),
        getTransaction: () => getTransaction(params.hash),
        getEvents: () => getEvents(Number(params.startLedger ?? 0)),
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result: methods[method]!() }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** The upstream facilitator, in process, over the fixture ledger. Counts settle requests. */
  function facilitator(secret: string) {
    const upstream = new x402Facilitator().register("stellar:testnet",
      new ExactStellarScheme([createEd25519Signer(secret, "stellar:testnet")], { rpcConfig: { url, horizonUrl: url } }));
    const calls = { settle: 0 };
    const client: FacilitatorClient = {
      verify: (p, r) => upstream.verify(p, r),
      settle: (p, r) => { calls.settle++; return upstream.settle(p, r); },
      getSupported: async () => upstream.getSupported() as Awaited<ReturnType<FacilitatorClient["getSupported"]>>,
    };
    return { client, calls };
  }

  return {
    url, state, facilitator,
    balanceMoved: (to: string) => state.executed.filter((e) => e.to === to).reduce((sum, e) => sum + e.amount, 0n),
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
