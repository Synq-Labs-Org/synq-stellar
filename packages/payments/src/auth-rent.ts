/**
 * What a passkey account's own authorisation check may pay in rent. The pinned account code keeps each context rule and
 * its signer in persistent entries, and a check of a signature extends them to thirty days when less than twenty-nine
 * are left: always at an account's first payment (entries start with seven), and after that at most once a day. A
 * simulation without a signature never runs the check, so a quote made from it alone leaves this rent out.
 *
 * The rent is the node's own figure for extending exactly those entries, from the ledger's current settings. The code
 * and the two numbers are of the account code pinned by hash; `verifyDeployment` refuses any other.
 */
import { Account, Address, Contract, Operation, rpc, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { ChainClient, RpcPort } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

const DAY_LEDGERS = 17_280;
export const ACCOUNT_TTL_LEDGERS = 30 * DAY_LEDGERS;
const ACCOUNT_TTL_THRESHOLD = ACCOUNT_TTL_LEDGERS - DAY_LEDGERS;
/** An account's rule IDs are never reused; the binding check refuses more than this. */
const MAX_RULE_ID = 150;
/** An account with one passkey and its recovery has IDs below this. */
const USUAL_IDS = 3;

const dataKey = (contract: string, name: string, id: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Address(contract).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvU32(id)]),
  durability: xdr.ContractDataDurability.persistent,
}));

async function entries(server: RpcPort, keys: xdr.LedgerKey[]) {
  if (!keys.length) return { latestLedger: 0, find: () => undefined };
  const answer = await server.getLedgerEntries(...keys).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
  const found = new Map(answer.entries.map((e) => [e.key?.toXdr("base64"), e]));
  return { latestLedger: answer.latestLedger, find: (key: xdr.LedgerKey) => found.get(key.toXdr("base64")) };
}

const fieldsOf = (entry: rpc.Api.LedgerEntryResult | undefined): Record<string, unknown> | null =>
  entry?.val.type === "contractData" ? scValToNative(entry.val.contractData.val) as Record<string, unknown> : null;

/**
 * Stroops of rent that `account` checking a signature within the next `withinLedgers` may add to a transaction. Zero for
 * an address with no rules of this kind: a classic account, an account not yet created, or one whose entries were all
 * just extended. With several passkeys, the rule that would cost most stands for whichever signs.
 */
export async function authRent(client: ChainClient, source: string, account: string, withinLedgers: number): Promise<bigint> {
  if (!account.startsWith("C")) return 0n;
  const server = await client.rpc();
  const instanceKey = new Contract(account).getFootprint();
  const ruleKey = (id: number) => dataKey(account, "ContextRuleData", id);
  const signerKey = (id: number) => dataKey(account, "SignerData", id);
  // What an account usually has, in one request. An account that has had more passkeys is asked for the rest.
  const usual = Array.from({ length: USUAL_IDS }, (_, id) => id);
  const look = await entries(server, [instanceKey, ...usual.map(ruleKey), ...usual.map(signerKey)]);
  const instance = look.find(instanceKey)?.val;
  const value = instance?.type === "contractData" ? instance.contractData.val : undefined;
  const nextId = value?.type === "scvContractInstance"
    ? (value.instance.storage ?? []).map((e) => [(scValToNative(e.key) as unknown[] | null)?.[0], scValToNative(e.val) as unknown]).find(([name]) => name === "NextId")?.[1]
    : undefined;
  if (typeof nextId !== "number" || nextId < 1 || nextId > MAX_RULE_ID) return 0n;
  const ruleKeys = Array.from({ length: nextId }, (_, id) => ruleKey(id));
  const rules = nextId <= USUAL_IDS ? look : await entries(server, ruleKeys);
  const held = ruleKeys.flatMap((key) => {
    const entry = rules.find(key);
    const signers = fieldsOf(entry)?.signer_ids;
    return entry && Array.isArray(signers) ? [{ key, entry, signers: signers.filter((s): s is number => typeof s === "number") }] : [];
  });
  const signerIds = [...new Set(held.flatMap((r) => r.signers))];
  const signers = rules === look && signerIds.every((id) => id < USUAL_IDS) ? look : await entries(server, signerIds.map(signerKey));
  const due = (entry: rpc.Api.LedgerEntryResult | undefined) =>
    entry?.liveUntilLedgerSeq !== undefined && entry.liveUntilLedgerSeq - signers.latestLedger - withinLedgers < ACCOUNT_TTL_THRESHOLD;
  const dueByRule = held.map((rule) => [
    ...(due(rule.entry) ? [rule.key] : []),
    ...rule.signers.map((id) => dataKey(account, "SignerData", id)).filter((key) => due(signers.find(key))),
  ]).filter((keys) => keys.length);
  if (!dueByRule.length) return 0n;

  // A simulation does not look at the sequence number, so none is read for it.
  const costs = await Promise.all(dueByRule.map(async (keys) => {
    const tx = new TransactionBuilder(new Account(source, "0"), { fee: "1000", networkPassphrase: client.network.passphrase })
      .addOperation(Operation.extendFootprintTtl({ extendTo: ACCOUNT_TTL_LEDGERS }))
      .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
      .setTimeout(60).build();
    const found = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(found)) throw new Refusal("READ_UNAVAILABLE");
    return BigInt(found.minResourceFee);
  }));
  return costs.reduce((most, cost) => (cost > most ? cost : most), 0n);
}
