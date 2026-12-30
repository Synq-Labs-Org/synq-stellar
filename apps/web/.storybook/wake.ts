/**
 * Made-up answers for waking old data, with bytes that are right: a restore for a wallet and a payment for an account,
 * so that the app's own checks of what would be signed really run.
 */
import { Account, Address, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import type { WakePayment, WakeQuote, WakeWallet } from "@sync-stellar/schemas";
import { TOKENS } from "../src/lib/pins.ts";
import { authDigest, decodeEntry, toBase64Url } from "../src/lib/signing.ts";
import { ahead, HASH, json, ok } from "./example.ts";
import type { Reply } from "./world.ts";

export const OPERATION = "0e4b8a52-6d1c-4f0e-9a57-0b7c5f0f3a11";
export const WALLET = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(7) as never).publicKey();
const RECIPIENT = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(8) as never).publicKey();
/** A real address, unlike the fixtures' stand-ins: the bytes below are built from it. */
export const ACCOUNT = StrKey.encodeContract(new Uint8Array(32).fill(3) as never);

const key = (n: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(StrKey.encodeContract(new Uint8Array(32).fill(9) as never)).toScAddress(), key: xdr.ScVal.scvU32(n), durability: xdr.ContractDataDurability.persistent,
}));
const keys = [key(0), key(1)].map((k) => k.toXdr("base64"));

export const quote = (over: Partial<WakeQuote> = {}): WakeQuote => ({
  needed: true, aboutStroops: "65928", accountStroops: "715928", maxStroops: "15000000", keys, wallet: null, passkey: true, pending: null,
  accountStroopsHeld: "150000", ...over,
});

/** A restore of the two made-up entries from the made-up wallet, bidding 0.00011 XLM. */
export function walletRestore(): WakeWallet {
  const data = new SorobanDataBuilder().setReadWrite([key(0), key(1)]).setResourceFee(1000n);
  const transaction = new TransactionBuilder(new Account(WALLET, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.restoreFootprint({})).setSorobanData(data.build()).setTimeout(300).build().toXdr();
  return { transaction, keys, aboutStroops: "1100", maxStroops: "15000000" };
}

/** A transfer of `atoms` XLM from the made-up account, the one thing its passkey is asked to approve. */
export async function accountPayment(atoms = "715928"): Promise<WakePayment> {
  const args = [new Address(ACCOUNT).toScVal(), new Address(RECIPIENT).toScVal(), new XdrLargeInt("i128", BigInt(atoms)).toScVal()];
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(ACCOUNT).toScAddress(), nonce: 5n, signatureExpirationLedger: 1000, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(TOKENS.XLM).toScAddress(), functionName: "transfer", args,
      })),
      subInvocations: [],
    }),
  }).toXdr("base64");
  return {
    operationId: OPERATION, payStroops: atoms, payAsset: "XLM", payAtoms: atoms, maxStroops: "15000000", recipient: RECIPIENT, keys,
    signingPayload: toBase64Url(await authDigest(decodeEntry(entry), [0])), credentialId: "Y3JlZA", expiresAt: ahead(10),
    rpId: "localhost", allowCredentials: [{ type: "public-key", id: "Y3JlZA" }],
    authorization: { unsignedEntry: entry, networkPassphrase: Networks.TESTNET, contextRuleIds: [0] },
  };
}

interface Server { asked?: Partial<WakeQuote>; atoms?: string; result?: "AWAKE" | "PENDING" | "FAILED" }
/** The wake routes of a server, for an account that can pay. */
export function wakeReplies({ asked = {}, atoms = "715928", result = "AWAKE" }: Server = {}): Reply[] {
  return [
    ok(/\/v1\/wake\/[^/]+$/, quote(asked)),
    ok(/\/v1\/account$/, { smartAccount: ACCOUNT, passkeys: [], deployment: null }),
    [/\/v1\/wake\/[^/]+\/payment$/, async () => json(await accountPayment(atoms))],
    ok(/\/v1\/wake\/[^/]+\/payment\/submit$/, { status: result, txHash: HASH }),
    ok(/\/v1\/wake\/[^/]+\/wallet$/, walletRestore()),
    ok(/\/v1\/wake\/[^/]+\/wallet\/submit$/, { status: result, txHash: HASH }),
  ];
}
