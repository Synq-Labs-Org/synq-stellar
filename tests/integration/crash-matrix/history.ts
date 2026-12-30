/** What the record of a testnet run takes from outside the run itself: chain history and the setup journal. */
import { Address, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";

export interface LoggedCall { readonly at: string; readonly pid: number; readonly method: string; readonly txHash: string | null; readonly fn?: string }

interface HorizonTransaction { hash: string; ledger: number; created_at: string; successful: boolean; envelope_xdr: string; paging_token: string }

/** All transactions of `account`, failed ones too, oldest first. */
export async function sourceHistory(account: string, passphrase: string, thisRun: readonly string[]) {
  const all: HorizonTransaction[] = [];
  for (let cursor = ""; ;) {
    const response = await fetch(`https://horizon-testnet.stellar.org/accounts/${account}/transactions?order=asc&limit=200&include_failed=true&cursor=${cursor}`);
    if (!response.ok) throw new Error(`horizon ${response.status}`);
    const page = ((await response.json()) as { _embedded: { records: HorizonTransaction[] } })._embedded.records;
    if (!page.length) break;
    all.push(...page);
    cursor = page.at(-1)!.paging_token;
  }
  return all.map((t) => {
    const tx = TransactionBuilder.fromXdr(t.envelope_xdr, passphrase);
    const calls = ("innerTransaction" in tx ? tx.innerTransaction : tx).operations.map((op) =>
      op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract"
        ? { contract: Address.fromScAddress(op.func.invokeContract.contractAddress).toString(), fn: op.func.invokeContract.functionName.toString() }
        : { contract: "", fn: op.type });
    return { hash: t.hash, ledger: t.ledger, createdAt: t.created_at, successful: t.successful, calls, inThisRun: thisRun.includes(t.hash) };
  });
}

/** Setup transactions sent for one group, as written before each was sent. */
export const journalOf = (journal: Record<string, { hash: string }>, prefix: string) =>
  Object.entries(journal).filter(([label]) => label.startsWith(prefix)).map(([label, entry]) => ({ label, hash: entry.hash }));
