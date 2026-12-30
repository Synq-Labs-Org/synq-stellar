import { Account, Address, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import type { ChainClient } from "./client.ts";
import { safeDiagnostic } from "./diagnostic.ts";

/** All-zero account: a simulation source that nobody can sign for. */
const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface ContractRead {
  readonly value: unknown;
  readonly raw: xdr.ScVal;
  readonly ledger: number;
}

/** `archived`: take the simulated answer about archived entries instead of refusing. Never for a balance. */
export async function readContract(
  client: ChainClient, contract: string, fn: string, args: readonly xdr.ScVal[] = [], options: { archived?: boolean } = {},
): Promise<ContractRead> {
  const server = await client.rpc();
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), { fee: "100", networkPassphrase: client.network.passphrase })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const result = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(result)) throw new Refusal("READ_FAILED", { contract, fn, error: safeDiagnostic(result.error) });
  // An archived entry must never read as zero.
  if (!options.archived && rpc.Api.isSimulationRestore(result)) throw new Refusal("RESTORE_REQUIRED", { contract, fn });
  if (!result.result) throw new Refusal("READ_FAILED", { contract, fn, error: "no result" });
  return { value: scValToNative(result.result.retval), raw: result.result.retval, ledger: result.latestLedger };
}

export interface BalanceQuery { readonly token: string; readonly holder: string }
export interface Balance extends BalanceQuery { readonly atoms: bigint; readonly ledger: number }

export async function readBalances(client: ChainClient, queries: readonly BalanceQuery[]): Promise<Balance[]> {
  return Promise.all(queries.map(async (q) => {
    const read = await readContract(client, q.token, "balance", [nativeToScVal(Address.fromString(q.holder))]);
    if (typeof read.value !== "bigint") throw new Refusal("READ_FAILED", { contract: q.token, fn: "balance", error: "not an integer" });
    return { ...q, atoms: read.value, ledger: read.ledger };
  }));
}

export interface BalanceDelta extends BalanceQuery { readonly delta: bigint; readonly fromLedger: number; readonly toLedger: number }

/** Difference of two reads of the same queries. Refuses to compare a read that did not advance past `before`. */
export function balanceDeltas(before: readonly Balance[], after: readonly Balance[]): BalanceDelta[] {
  return before.map((b) => {
    const a = after.find((x) => x.token === b.token && x.holder === b.holder);
    if (!a || a.ledger < b.ledger) throw new Refusal("BALANCE_DELTA_UNAVAILABLE", { token: b.token, holder: b.holder });
    return { token: b.token, holder: b.holder, delta: a.atoms - b.atoms, fromLedger: b.ledger, toLedger: a.ledger };
  });
}
