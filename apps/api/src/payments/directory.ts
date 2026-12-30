/**
 * What the server itself knows about the parties of a payment: whether a payee can give money back, which vault of ours
 * a group has, and the passkey an account that does not exist yet will be made from. Nothing here comes from a request.
 */
import { createHash, randomBytes } from "node:crypto";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { keyData, TESTNET_SMART_ACCOUNT, listCredentials } from "@sync-stellar/identity";
import { assertWiring, readActive, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { predictedAccountAddress, type Terms } from "@sync-stellar/payments";
import { requireAsset, USDC } from "@sync-stellar/registry";
import { readValuation } from "../chain-reads.ts";

export const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** A deposit may mint this much less than the preview before it is refused. */
const DEPOSIT_SLIPPAGE_BPS = 50n;
const DEPOSIT_SECONDS = 600;

export interface NewAccount { readonly credentialId: string; readonly keyData: string; readonly address: string }
export interface GroupVault { readonly groupId: string; readonly vault: string; readonly name: string; readonly mandateHash: string }

export function directory({ pool, client, factory, pins }: { pool: Pool; client: ChainClient; factory: string; pins: WasmPins | null }) {
  const networkId = client.network.networkId;

  const accountOf = async (userId: string): Promise<string | null> =>
    (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1 AND network_id = $2", [userId, networkId])).rows[0]?.smart_account ?? null;
  const memberAt = async (address: string): Promise<{ id: string; name: string } | null> =>
    (await pool.query<{ id: string; name: string }>("SELECT id, display_name AS name FROM users WHERE smart_account = $1 AND network_id = $2", [address, networkId])).rows[0] ?? null;

  async function isContact(userId: string, other: string): Promise<boolean> {
    if (!UUID.test(other) || other === userId) return false;
    const { rowCount } = await pool.query(
      `SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, $2::uuid) AND c.b = greatest($1::uuid, $2::uuid)
         AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker = $1 AND x.blocked = $2) OR (x.blocker = $2 AND x.blocked = $1))`, [userId, other]);
    return rowCount === 1;
  }

  /** The address the factory would give this key. Throws unless the chain and this server derive the same one. */
  async function derived(data: string): Promise<string> {
    let address: string;
    try {
      address = predictedAccountAddress(factory, data, client.network.passphrase);
    } catch {
      // Not a point of P-256: an account made from it could never be spent from.
      throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "PASSKEY_KEY" });
    }
    const read = await readContract(client, factory, "address_of", [xdr.ScVal.scvBytes(Buffer.from(data, "hex"))]);
    if (read.value !== address) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "ADDRESS_MISMATCH" });
    return address;
  }

  /**
   * The passkey of a member without an account, and the address it gives. Once shown it stays: the first owner passkey
   * is written down, and if that one is later removed there is no address to show rather than another one.
   */
  async function newAccount(userId: string): Promise<NewAccount> {
    const credentials = await listCredentials(pool, userId);
    const kept = (await pool.query<{ factory: string; credential_id: string; key_data: string; address: string }>(
      "SELECT factory, credential_id, key_data, address FROM payment_new_accounts WHERE user_id = $1", [userId])).rows[0];
    const usable = credentials.find((c) => c.active && c.role === "OWNER" && (!kept || c.credentialId === kept.credential_id));
    if (!usable || (kept && kept.factory !== factory)) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "PASSKEY_REMOVED" });
    if (kept) return { credentialId: kept.credential_id, keyData: kept.key_data, address: await derived(kept.key_data) };
    const data = keyData(usable).toString("hex");
    const address = await derived(data);
    await pool.query(
      "INSERT INTO payment_new_accounts (user_id, factory, credential_id, key_data, address) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id) DO NOTHING",
      [userId, factory, usable.credentialId, data, address]);
    return newAccount(userId);
  }

  /**
   * Records an account the factory has created for this member, after reading that the contract at the derived address
   * runs the pinned account code. Never replaces an account a member already has.
   */
  async function adopt(userId: string): Promise<string | null> {
    const existing = await accountOf(userId);
    if (existing) return existing;
    const { rows } = await pool.query<{ address: string }>("SELECT address FROM payment_new_accounts WHERE user_id = $1", [userId]);
    if (!rows[0]) return null;
    const identity = await readContractIdentity(client, rows[0].address).catch((error: unknown) => {
      if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return null;
      throw error;
    });
    if (identity?.wasmHash !== TESTNET_SMART_ACCOUNT.accountWasmHash) return null;
    await pool.query("UPDATE users SET smart_account = $2 WHERE id = $1 AND smart_account IS NULL", [userId, rows[0].address]);
    return accountOf(userId);
  }

  /**
   * The group's vault, only if this app deployed it: recorded contracts, running the pinned code, the vault naming that
   * mandate and authority, and the mandate in force naming that vault and authority back. For members only.
   */
  async function groupVault(userId: string, groupId: string): Promise<GroupVault> {
    if (!UUID.test(groupId)) throw new Refusal("GROUP_NOT_FOUND");
    const { rows } = await pool.query<{ name: string }>(
      "SELECT g.name FROM memberships m JOIN groups g ON g.id = m.group_id WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE'", [groupId, userId]);
    if (!rows[0]) throw new Refusal("GROUP_NOT_FOUND");
    if (!pins) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "payments.deposits" });
    const found = await verifiedContracts(pool, client, pins, groupId);
    // Money is about to go in: the three contracts must name each other now.
    await assertWiring(client, pins, found);
    const active = await readActive(client, found.mandate);
    if (!active || active.params.vault !== found.vault || active.params.authority !== found.authority || found.asset !== requireAsset(USDC.id).contract) {
      throw new Refusal("NOT_DEPLOYED");
    }
    return { groupId, vault: found.vault, name: rows[0].name, mandateHash: Buffer.from(active.hash).toString("hex") };
  }

  /** What a deposit's terms need beyond what the member chose. */
  async function depositTerms(vault: GroupVault, amountAtoms: string) {
    const value = await readValuation(client, vault.vault);
    const shares = (await readContract(client, vault.vault, "preview_deposit", [nativeToScVal(BigInt(amountAtoms), { type: "i128" })])).value as bigint;
    const quote = nativeToScVal(
      { ledger: value.ledger, liabilities: value.debt, total_shares: value.total_shares },
      { type: { ledger: ["symbol", "u32"], liabilities: ["symbol", "i128"], total_shares: ["symbol", "i128"] } });
    const latest = await (await client.rpc()).getLatestLedger();
    return {
      groupId: vault.groupId, minSharesAtoms: ((shares * (10_000n - DEPOSIT_SLIPPAGE_BPS)) / 10_000n).toString(),
      depositKey: randomBytes(32).toString("hex"), mandateHash: vault.mandateHash,
      deadline: Number(latest.closeTime) + DEPOSIT_SECONDS, navQuote: quote.toXdr("base64"),
    };
  }

  /** The routing facts. `canReceive` is false for every contract that is not a member's verified account. */
  async function facts(userId: string, terms: Terms) {
    const account = await accountOf(userId);
    let payer: "SYNC_ACCOUNT" | "LINKED_WALLET" | "NEW_ACCOUNT" | "UNVERIFIED" = "UNVERIFIED";
    if (terms.kind === "CREATE_AND_PAY") {
      if (!account && terms.payer.address === (await newAccount(userId)).address) payer = "NEW_ACCOUNT";
    } else if (terms.payer.kind === "CLASSIC_G") payer = "LINKED_WALLET";
    else if (terms.payer.address === account) payer = "SYNC_ACCOUNT";

    let vault = null;
    let recipient: { bindingVersion: number | null; canReceive: boolean };
    if (terms.kind === "VAULT_DEPOSIT" || terms.kind === "FUNDED_DEPOSIT") {
      const found = await groupVault(userId, terms.deposit.groupId);
      const ours = found.vault === terms.recipient.address;
      vault = ours ? { assetId: USDC.id, groupId: found.groupId, mandateHash: found.mandateHash } : null;
      recipient = { bindingVersion: ours ? 1 : null, canReceive: ours };
    } else {
      // Version 1 is a contact paid by name, 0 an address given as it is.
      const member = terms.recipient.kind === "CONTRACT_C" ? await memberAt(terms.recipient.address) : null;
      const named = terms.recipient.bindingVersion === 1;
      const bindingVersion = !named ? 0 : member && await isContact(userId, member.id) ? 1 : null;
      recipient = { bindingVersion, canReceive: terms.recipient.kind === "CLASSIC_G" || member !== null };
    }
    const member = "member" in terms ? terms.member.address : null;
    return { payer, recipient, memberIsActorAccount: member !== null && member === account, vault };
  }

  /** A stable name for an account activation, one per member. */
  const activationKey = (userId: string) => createHash("sha256").update(`sync-stellar/activation/${userId}`).digest("hex");

  return { accountOf, memberAt, isContact, newAccount, adopt, groupVault, depositTerms, facts, activationKey };
}
export type Directory = ReturnType<typeof directory>;
