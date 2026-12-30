/** The request's JSON as the wallet package's types, so that one encoder makes the values the pool is called with. A caller's XDR is never taken. */
import { createHash } from "node:crypto";
import { openExitArgs as walletExitArgs, spendToScVal, type Side } from "@sync-stellar/private-wallet";
import type { PrivateOpenExit, PrivateSide, PrivateSpend } from "@sync-stellar/schemas";

export { address, u32, verifyingKeyToScVal as verifyingKeyVal, word } from "@sync-stellar/private-wallet";

export const raw = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));

export const sideOf = (side: PrivateSide): Side => ({ ...side, fee: BigInt(side.fee), sealed: [raw(side.sealed[0]!), raw(side.sealed[1]!)] });

export const spendVal = (spend: PrivateSpend) => spendToScVal({ proof: spend.proof, inputs: spend.inputs, side: sideOf(spend.side) });

export const openExitArgs = (exit: PrivateOpenExit) =>
  walletExitArgs({ ...exit, amount: BigInt(exit.amount), exitPk: raw(exit.exitPk), signature: raw(exit.signature) });

export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
