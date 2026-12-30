/**
 * The deployed payment router (contracts/payment-router): what each call moves and who authorises it, its receipts and
 * the transfers of a transaction. The contract IDs and code hashes are configuration, checked against the chain.
 */
import { Address, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { routerArguments, ROUTER_FUNCTIONS, type Arg, type Node, type RouterPort, type Transfer } from "./authorisation.ts";
import type { ReceiptSource } from "./engine.ts";
import { isSwap } from "./intent.ts";

export interface RouterDeployment {
  readonly router: string;
  readonly routerWasmHash: string;
  readonly accountFactory: string;
  readonly factoryWasmHash: string;
  readonly feeRecipient: string;
}

/** What the contracts allow at most: 1 USDC and 5 XLM. {@link verifyDeployment} reads them back. */
export const FEE_CEILINGS = { XLM: 50_000_000n, USDC: 10_000_000n } as const;

const address = (value: string): Arg => ({ type: "address", value });

export function createRouterPort(deployment: Pick<RouterDeployment, "router" | "accountFactory" | "feeRecipient">): RouterPort {
  const { router: contract, accountFactory, feeRecipient } = deployment;
  return {
    contract, accountFactory, feeRecipient, feeCeilings: FEE_CEILINGS,
    describe(intent) {
      const { terms, fee } = intent;
      const token = requireAsset(terms.inputAssetId).contract;
      const call = { contract, fn: ROUTER_FUNCTIONS[intent.route.id as keyof typeof ROUTER_FUNCTIONS], args: routerArguments(intent) };
      const transfer = (of: string, from: string, to: string, atoms: string): Node =>
        ({ contract: of, fn: "transfer", args: [address(from), address(to), { type: "i128", value: atoms }], sub: [] });
      if (isSwap(intent)) throw new Refusal("AUTHORISATION_INVALID", { reason: "NOT_A_ROUTER_CALL" });
      const paid = transfer(requireAsset(fee.assetId).contract, terms.payer.address, fee.recipient, fee.atoms);
      const entry = (signer: string, sub: Node[]) => ({ signer, root: { ...call, sub } });
      if (terms.kind === "PAYMENT" || terms.kind === "CREATE_AND_PAY") {
        return { call, entries: [entry(terms.payer.address, [transfer(token, terms.payer.address, terms.recipient.address, terms.amountAtoms), paid])] };
      }
      const d = terms.deposit;
      const vault: Node = {
        contract: terms.recipient.address, fn: "deposit",
        args: [
          address(terms.member.address), { type: "i128", value: terms.amountAtoms }, { type: "i128", value: d.minSharesAtoms },
          { type: "bytes32", value: d.depositKey }, { type: "bytes32", value: d.mandateHash }, { type: "u64", value: String(d.deadline) },
          { type: "xdr", value: d.navQuote },
        ],
        sub: [transfer(token, terms.member.address, terms.recipient.address, terms.amountAtoms)],
      };
      if (terms.kind === "VAULT_DEPOSIT") return { call, entries: [entry(terms.member.address, [vault, paid])] };
      return { call, entries: [
        entry(terms.payer.address, [transfer(token, terms.payer.address, terms.member.address, terms.amountAtoms), paid]),
        entry(terms.member.address, [vault]),
      ] };
    },
  };
}

/**
 * Throws unless the configured contracts run the named code and are set up as expected: the router pays fees to the
 * configured account, within the ceilings, and creates accounts with the configured factory, which makes the same
 * account as this server does.
 */
export async function verifyDeployment(client: ChainClient, d: RouterDeployment, account: { accountWasmHash: string; webauthnVerifier: string }): Promise<void> {
  const wrong = (field: string) => new Refusal("ENV_INVALID", { invalid: field });
  if ((await readContractIdentity(client, d.router)).wasmHash !== d.routerWasmHash) throw wrong("PAYMENT_ROUTER_WASM_HASH");
  if ((await readContractIdentity(client, d.accountFactory)).wasmHash !== d.factoryWasmHash) throw wrong("ACCOUNT_FACTORY_WASM_HASH");
  const router = (await readContract(client, d.router, "config")).value as { fee_to: string; fee_caps: Record<string, bigint>; factory: string };
  if (router.factory !== d.accountFactory) throw wrong("ACCOUNT_FACTORY_CONTRACT");
  if (router.fee_to !== d.feeRecipient) throw wrong("PAYMENT_FEE_RECIPIENT");
  if (router.fee_caps[requireAsset(XLM.id).contract] !== FEE_CEILINGS.XLM || router.fee_caps[requireAsset(USDC.id).contract] !== FEE_CEILINGS.USDC) {
    throw wrong("PAYMENT_ROUTER_CONTRACT");
  }
  const factory = (await readContract(client, d.accountFactory, "config")).value as { account_code: Uint8Array; verifier: string };
  if (Buffer.from(factory.account_code).toString("hex") !== account.accountWasmHash || factory.verifier !== account.webauthnVerifier) {
    throw wrong("ACCOUNT_FACTORY_CONTRACT");
  }
}

/** Every `transfer` event of a transaction, whatever contract published it. */
export function transfersOf(events: readonly xdr.ContractEvent[]): Transfer[] {
  const out: Transfer[] = [];
  for (const event of events) {
    if (!event.contractId) continue;
    const { topics, data } = event.body.v0;
    const [name, from, to] = topics.map((t) => scValToNative(t) as unknown);
    if (name !== "transfer" || typeof from !== "string" || typeof to !== "string") continue;
    const value = scValToNative(data) as unknown;
    const amount = typeof value === "bigint" ? value : (value as { amount?: unknown } | null)?.amount;
    if (typeof amount !== "bigint") throw new Refusal("READ_FAILED", { fn: "transfer" });
    out.push({ token: Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString(), from, to, atoms: String(amount) });
  }
  return out;
}

export function createReceiptSource(client: ChainClient): ReceiptSource {
  return {
    async observe({ txHash, returnValue, receipt }) {
      const found = receipt ?? await (await client.rpc()).getTransaction(txHash);
      if (found.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Refusal("READ_FAILED", { fn: "getTransaction" });
      const value: unknown = returnValue === null ? null : scValToNative(xdr.ScVal.fromXdr(returnValue, "base64"));
      return { transfers: transfersOf(found.events.contractEventsXdr.flat()), returnedAtoms: typeof value === "bigint" ? String(value) : null };
    },

    async lookup(intent) {
      const actor = intent.terms.payer.address;
      const id = xdr.ScVal.scvBytes(Buffer.from(intent.intentId, "hex"));
      // An archived receipt asks for a restore, which `readContract` refuses: it never reads as absent. The ledger is
      // the one this very read was made at.
      const read = await readContract(client, intent.route.contract, "receipt", [nativeToScVal(Address.fromString(actor)), id]);
      const value = read.value as { request: Uint8Array; ledger: number; shares: bigint } | null | undefined;
      if (!value) return { asOfLedger: read.ledger, receipt: null, txHash: null };
      const receipt = { request: Buffer.from(value.request).toString("hex"), ledger: value.ledger, sharesAtoms: String(value.shares) };
      return { asOfLedger: read.ledger, receipt, txHash: await writtenBy(intent.route.contract, actor, id, value.ledger) };
    },
  };

  /** The transaction of the receipt's `settled` event, or null when the node no longer keeps that ledger's events. */
  async function writtenBy(router: string, actor: string, id: xdr.ScVal, ledger: number): Promise<string | null> {
    const server = await client.rpc();
    const topics = [[xdr.ScVal.scvSymbol("settled").toXdr("base64"), "*", nativeToScVal(Address.fromString(actor)).toXdr("base64"), id.toXdr("base64")]];
    const found = await server.getEvents({ filters: [{ type: "contract", contractIds: [router], topics }], startLedger: ledger, endLedger: ledger + 1, limit: 1 })
      .catch(() => null);
    return found?.events[0]?.txHash ?? null;
  }
}

