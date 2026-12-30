/** Amounts in words. Always with their coin, and every decimal written. */
import { grouped } from "../../lib/amount.ts";
import type { AssetId } from "../../lib/private/pins.ts";

export const coinName = (asset: AssetId): string => (asset === 1 ? "XLM" : "Test dollar");
export const amountWords = (atoms: bigint | string, asset: AssetId): string =>
  `${grouped(atoms)} ${asset === 1 ? "XLM" : BigInt(atoms) === 10_000_000n ? "test dollar" : "test dollars"}`;
export const shortAddress = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;
