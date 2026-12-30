/**
 * TESTNET only. One member who is a real smart account, as a deposit intent requires. Its passkey is EMULATOR: a
 * software P-256 key from packages/identity/test, with no hardware, browser or user gesture.
 */
import { createPrivateKey, randomBytes, type KeyObject } from "node:crypto";
import { createExecutionStore, type Pool } from "../../../packages/ledger/src/index.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import {
  authDigest, authPayload, createAccountDeployer, createAccounts, createApprovals, createIdentityService, listCredentials,
  lowSSignature, readRules, ruleOf, TESTNET_SMART_ACCOUNT, withSignature,
} from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { Address, Keypair, Operation, TransactionBuilder, rpc, xdr, Transaction } from "../../../packages/identity/test/sdk.ts";
import { direct, json, node, once, PASSPHRASE, readState, writePrivate } from "./lib.ts";

const ORIGIN = "http://localhost:3000";
type Keys = Map<string, { key: KeyObject; counter: number }>;
const keysOf = (d: SoftwareAuthenticator) => (d as unknown as { keys: Keys }).keys;

export interface Member { readonly credentialId: string; readonly publicKey: string; readonly account: string; readonly deployTx: string }
type Stored = Member & { privateJwk: Record<string, unknown> };
export const storedMember = (): Member | null => readState<Stored | null>("member.json", null);

/** Deploys the account once, through the product's own registration and sponsored deployment. */
export async function createMember(pool: Pool, sponsor: Keypair): Promise<Member> {
  const held = storedMember();
  if (held) return held;
  const config = {
    pool, client: direct, ...TESTNET_SMART_ACCOUNT, relyingParty: { rpId: "localhost", rpName: "Sync testnet", origins: [ORIGIN] },
    allowEmulator: true, sponsorAddress: sponsor.publicKey(), approvalTtlSeconds: 900,
  };
  const identity = createIdentityService(config);
  const quota = { maxStroops: 1_000_000_000n, maxOperations: 100 };
  const deployer = createAccountDeployer({ client: direct, store: createExecutionStore(pool), signer: keypairEnvelopeSigner(sponsor), maxFeeStroops: 20_000_000n, quotas: { perSession: quota, perAccount: quota, global: quota } });
  const accounts = createAccounts({ ...config, approvals: createApprovals(config), deployer });
  const device = new SoftwareAuthenticator(ORIGIN);
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: "upstream member (EMULATOR)" }, ORIGIN);
  const attestation = device.register(publicKey);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...attestation } }, ORIGIN);
  const [credential] = await listCredentials(pool, session.user.id);
  const deployed = await accounts.deploy(session.user.id, `session-${session.user.id}`);
  if (!deployed.account) throw new Error(`member account: ${deployed.record.state} ${deployed.record.txHash}`);
  const stored: Stored = {
    credentialId: attestation.credentialId, publicKey: credential!.publicKey.toString("hex"), account: deployed.account, deployTx: deployed.record.txHash!,
    privateJwk: keysOf(device).get(attestation.credentialId)!.key.export({ format: "jwk" }) as Record<string, unknown>,
  };
  writePrivate("member.json", json(stored));
  return stored;
}

/** The member's passkey signature over exactly this invocation. */
async function entry(contract: string, fn: string, args: xdr.ScVal[]): Promise<xdr.SorobanAuthorizationEntry> {
  const m = readState<Stored | null>("member.json", null)!;
  const expiration = (await node.getLatestLedger()).sequence + 600;
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(m.account).toScAddress(), nonce: BigInt(randomBytes(7).readUIntBE(0, 6)), signatureExpirationLedger: expiration, signature: xdr.ScVal.scvVoid() })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args })),
      subInvocations: [] }),
  });
  const passkey = { credentialId: m.credentialId, publicKey: Buffer.from(m.publicKey, "hex") };
  const rule = ruleOf(await readRules(direct, m.account), TESTNET_SMART_ACCOUNT.webauthnVerifier, passkey)!;
  const device = new SoftwareAuthenticator(ORIGIN);
  keysOf(device).set(m.credentialId, { key: createPrivateKey({ key: m.privateJwk, format: "jwk" }), counter: Math.floor(Date.now() / 1000) });
  const assertion = device.get(m.credentialId, authDigest(unsigned, [rule.id], PASSPHRASE).toString("base64url"));
  return withSignature(unsigned, expiration, authPayload(TESTNET_SMART_ACCOUNT.webauthnVerifier, passkey, [rule.id], {
    authenticatorData: Buffer.from(assertion.authenticatorData, "base64url"), clientData: Buffer.from(assertion.clientDataJSON, "base64url"),
    signature: lowSSignature(Buffer.from(assertion.signature, "base64url")),
  }));
}

/** A call the member approves with the passkey; `source` only pays for it. Sent once per label. */
export const memberInvoke = (label: string, source: Keypair, contract: string, fn: string, args: xdr.ScVal[]): Promise<rpc.Api.GetSuccessfulTransactionResponse> =>
  once(label, async () => {
    const built = new TransactionBuilder(await node.getAccount(source.publicKey()), { fee: "2000000", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.invokeContractFunction({ contract, function: fn, args, auth: [await entry(contract, fn, args)] })).setTimeout(90).build();
    const tx = await node.prepareTransaction(built) as Transaction;
    tx.sign(source);
    return tx;
  });
