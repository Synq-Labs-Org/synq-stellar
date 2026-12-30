/**
 * Leaving in kind (`redeem_in_kind`): the member takes their slice of what the vault holds, and no venue, price, agent or
 * live mandate is needed. Every amount shown is what a trial run of that very call returns. Sends nothing.
 */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addressVal, stored } from "@sync-stellar/redemption";
import { addressListXdr, receiptsXdr, type InKind, type RedeemInKindRequest } from "@sync-stellar/schemas";
import { readShares } from "../chain-reads.ts";
import type { OperationRequest } from "../ports.ts";
import { retried } from "../reads.ts";

const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const scval = (base64: string) => xdr.ScVal.fromXdr(base64, "base64");

interface Token { receipt: string; held: bigint }

export function inKind(client: ChainClient) {
  const value = async <T>(contract: string, fn: string, args: xdr.ScVal[] = []) => (await readContract(client, contract, fn, args)).value as T;
  /** Null when the contract refuses the call. A node that does not answer fails the whole read. */
  const trial = <T>(run: () => Promise<T>): Promise<T | null> => run().catch((error: unknown) => {
    if (error instanceof Refusal && error.code === "READ_FAILED") return null;
    throw error;
  });
  const list = (vault: string, name: string) => retried(async () => ((await stored(client, vault, name)) ?? []) as string[]);

  async function holdings(vault: string): Promise<Token[]> {
    const venues = await list(vault, "List");
    return retried(() => Promise.all(venues.map(async (venue) => {
      const p = await value<{ receipt: string; held: bigint }>(vault, "venue_position", [addressVal(venue)]);
      return { receipt: p.receipt, held: p.held };
    })));
  }

  async function owes(vault: string): Promise<boolean> {
    const pools = await list(vault, "Pools");
    const positions = await retried(() => Promise.all(pools.map((pool) => value<{ debt: bigint; foreign_debt: boolean }>(vault, "position", [addressVal(pool)]))));
    return positions.some((p) => p.debt > 0n || p.foreign_debt);
  }

  const free = async (vault: string, account: string) => {
    const [shares, locked] = await retried(() => Promise.all([readShares(client, vault, account), readShares(client, vault, account, "locked")]));
    return { free: shares - locked, locked };
  };

  return {
    async preview(vault: string, account: string): Promise<InKind> {
      const [shares, open, debt] = await Promise.all([free(vault, account), holdings(vault), owes(vault)]);
      // A token's own name and a transfer of one atom of it: what the member will hold, and whether it will move at all.
      const tokens = await Promise.all(open.map(async ({ receipt, held }) => {
        const [symbol, decimals, moved, balance] = await Promise.all([
          trial(() => value<string>(receipt, "symbol")), trial(() => value<number>(receipt, "decimals")),
          trial(async () => { await value(receipt, "transfer", [addressVal(vault), addressVal(account), i128(1n)]); return true; }),
          trial(() => value<bigint>(receipt, "balance", [addressVal(vault)])),
        ]);
        return {
          receipt, symbol: symbol === "native" ? "XLM" : symbol ?? receipt, decimals: Number(decimals ?? 0), movable: moved === true,
          held: balance === null || balance > held ? held : balance,
        };
      }));
      const run = (movable: readonly boolean[]) => trial(() => value<{ base: bigint; receipts: { receipt: string; amount: bigint }[] }>(vault, "redeem_in_kind", [
        addressVal(account), i128(shares.free), i128(0n),
        scval(receiptsXdr(tokens.filter((_, n) => movable[n]).map((t) => ({ receipt: t.receipt, minAtoms: "0" })))),
        scval(addressListXdr(tokens.filter((_, n) => !movable[n]).map((t) => t.receipt))),
      ]));

      let movable = tokens.map((t) => t.movable);
      const blocked = shares.free <= 0n ? "NO_SHARES" : debt ? "DEBT" : null;
      let found = blocked ? null : await run(movable);
      // A token can move an atom and still refuse the member's amount: leave each out in turn, so it cannot trap the rest.
      for (let n = 0; !blocked && !found && n < tokens.length; n++) {
        if (!movable[n]) continue;
        const without = movable.map((m, i) => m && i !== n);
        found = await run(without);
        if (found) movable = without;
      }
      const total = BigInt((await retried(() => stored(client, vault, "TotalShares")) as bigint | null) ?? 0n);
      return {
        vault, account, freeShares: shares.free.toString(), lockedShares: shares.locked.toString(),
        baseAtoms: found?.base.toString() ?? null,
        tokens: tokens.map((t, n) => ({
          receipt: t.receipt, symbol: t.symbol, decimals: t.decimals, movable: movable[n]!,
          // What arrived in the trial run; for a token that stays behind, the slice the member would give up.
          amountAtoms: found?.receipts.find((r) => r.receipt === t.receipt)?.amount.toString()
            ?? (!movable[n] && total > 0n && shares.free > 0n ? ((t.held * shares.free) / total).toString() : null),
        })),
        refused: blocked ?? (found ? null : "REFUSED"),
      };
    },

    async request(groupId: string, vault: string, account: string, input: RedeemInKindRequest): Promise<OperationRequest> {
      const shares = BigInt(input.shares);
      if (shares === 0n) throw new Refusal("ZERO_AMOUNT");
      const [mine, open, debt] = await Promise.all([free(vault, account), holdings(vault), owes(vault)]);
      if (shares > mine.free) throw new Refusal("INSUFFICIENT_SHARES");
      const named = [...input.receipts.map((r) => r.receipt), ...input.forfeit];
      if (named.length !== open.length || open.some((t) => named.filter((n) => n === t.receipt).length !== 1)) {
        throw new Refusal("REQUEST_INVALID", { field: "receipts" });
      }
      if (debt) throw new Refusal("REQUEST_INVALID", { field: "debt" });
      return {
        kind: "REDEEM_IN_KIND", groupId,
        invocation: {
          contract: vault, function: "redeem_in_kind", subInvocations: [],
          args: [
            { name: "member", type: "address", value: account }, { name: "shares", type: "i128", value: input.shares },
            { name: "min_base", type: "i128", value: input.minBaseAtoms },
            { name: "receipts", type: "scval", value: receiptsXdr(input.receipts) },
            { name: "forfeit", type: "scval", value: addressListXdr(input.forfeit) },
          ],
        },
        summary: [
          `Burn ${input.shares} shares of ${account} for a slice of vault ${vault}, without selling anything`,
          `At least ${input.minBaseAtoms} atoms of the group's asset`,
          ...input.receipts.map((r) => `At least ${r.minAtoms} atoms of token ${r.receipt}`),
          ...input.forfeit.map((r) => `GIVEN UP, not received: the whole slice of token ${r}`),
        ].join("\n"),
      };
    },
  };
}
