import { createHash } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import type { AssetGroupMode, GroupAsset } from "@sync-stellar/schemas";

export type { AssetGroupMode, GroupAsset };

/** What the recorded contracts are. A later design is a new number; a call is never chosen by guessing. */
export const INTERFACE_VERSION = 1;
export const ROLES = ["mandate", "authority", "vault"] as const;
export type Role = (typeof ROLES)[number];
export type CodeHashes = Readonly<Record<Role, string>>;

export const ASSET_INDEX = { USDC: 0, XLM: 1 } as const;
export const assetOfIndex = (index: number): GroupAsset => (index === 0 ? "USDC" : "XLM");
export const assetsOf = (mode: AssetGroupMode): readonly GroupAsset[] =>
  mode === "USDC_ONLY" ? ["USDC"] : mode === "XLM_ONLY" ? ["XLM"] : ["USDC", "XLM"];
export const baseAssetOf = (mode: AssetGroupMode): GroupAsset => (mode === "XLM_ONLY" ? "XLM" : "USDC");
/** Checked before anything is prepared. There is no conversion. */
export function requireAsset(mode: AssetGroupMode, asset: GroupAsset): void {
  if (!assetsOf(mode).includes(asset)) throw new Refusal("ASSET_MISMATCH", { field: "asset" });
}

export interface AssetGroup {
  readonly groupId: string;
  readonly chainGroupId: string;
  readonly mode: AssetGroupMode;
  readonly interfaceVersion: number;
  readonly registryVersion: number;
  readonly usdc: string;
  readonly xlm: string;
  readonly founders: readonly string[];
  readonly pricedAllowed: boolean;
  readonly addresses: Readonly<Record<Role, string>>;
  readonly hashes: CodeHashes;
  readonly ready: boolean;
}

export const tokenOf = (g: { usdc: string; xlm: string }, asset: GroupAsset): string => (asset === "USDC" ? g.usdc : g.xlm);

/** The vault accepts an operation ID once, so a repeated request under one idempotency key can take effect once. */
export const operationIdFor = (userId: string, groupId: string, key: string): string =>
  createHash("sha256").update(`sync-stellar/asset-op|${userId}|${groupId}|${key}`).digest("hex");
