/**
 * Which route fits a payment. A pure function of the terms, facts the server read and the flags: a fixed list in a fixed
 * order, the first route without a reason against it wins, and every other one says why it does not. No model and no
 * guess takes part, and an asset is never swapped or bridged unless asked, and then only to be told it is not available.
 */
import { Refusal } from "@sync-stellar/domain";
import { ASSETS, USDC } from "@sync-stellar/registry";
import { predictedAccountAddress, type Terms } from "./intent.ts";

/** The order is the preference and the tie-break: the fewest moving parts first. */
export const ROUTES = ["CLASSIC_SELF_PAID", "ROUTER_PAY", "ROUTER_CREATE_AND_PAY", "ROUTER_DEPOSIT", "ROUTER_FUNDED_DEPOSIT", "STELLAR_SWAP", "CROSS_CHAIN"] as const;
export type RouteId = (typeof ROUTES)[number];

/** What the server read about the parties. Never taken from the request. */
export interface RoutingFacts {
  readonly networkId: string;
  /**
   * A verified binding of the acting member: their own smart account, or a linked outside wallet. NEW_ACCOUNT: the key
   * data named is an active passkey of theirs and they have no account on chain yet.
   */
  readonly payer: "SYNC_ACCOUNT" | "LINKED_WALLET" | "NEW_ACCOUNT" | "UNVERIFIED";
  readonly recipient: {
    /** The current version of the receiving address, or null when it is no longer this address. */
    readonly bindingVersion: number | null;
    /**
     * A G address with the trustline the asset needs, or a member's verified smart account. Any other contract may have
     * no way to give the money back, and paying a vault directly mints no shares, so none is accepted.
     */
    readonly canReceive: boolean;
  };
  /** For deposits: whether the member named is the actor's own verified smart account. */
  readonly memberIsActorAccount: boolean;
  /** For deposits: the vault named, as this application knows it, or null: its asset, group and current mandate. */
  readonly vault: { readonly assetId: string; readonly groupId: string; readonly mandateHash: string } | null;
  /** The contract of the deployed router, or null while there is none. */
  readonly router: string | null;
  /** The account factory that router is pinned to. */
  readonly accountFactory: string | null;
}

export interface RouteFlags { readonly relayed: boolean }

export interface RouteDecision {
  readonly selected: RouteId | null;
  readonly refused: readonly { readonly route: RouteId; readonly reasons: readonly string[] }[];
}

function reasonsAgainst(route: RouteId, t: Terms, f: RoutingFacts, flags: RouteFlags): string[] {
  const out: string[] = [];
  const no = (when: boolean, reason: string) => { if (when) out.push(reason); };
  const crossChain = t.destinationNetworkId !== t.networkId;
  const swap = !crossChain && t.inputAssetId !== t.outputAssetId;
  no(t.networkId !== f.networkId, "NETWORK_MISMATCH");
  if (route === "CROSS_CHAIN") { out.push(crossChain ? "NOT_AVAILABLE" : "NOT_APPLICABLE"); return out; }
  if (route === "STELLAR_SWAP") { out.push(swap ? "NOT_AVAILABLE" : "NOT_APPLICABLE"); return out; }
  no(crossChain, "OTHER_CHAIN_DESTINATION");
  no(swap, "SWAP_NEEDED");
  no(!ASSETS.some((a) => a.id === t.inputAssetId), "ASSET_NOT_SUPPORTED");
  no(f.payer === "UNVERIFIED", "PAYER_NOT_VERIFIED");
  no((f.payer === "SYNC_ACCOUNT" && t.payer.kind !== "CONTRACT_C") || (f.payer === "NEW_ACCOUNT") !== (t.kind === "CREATE_AND_PAY") || (f.payer === "LINKED_WALLET" && t.payer.kind !== "CLASSIC_G"), "PAYER_KIND");
  no(t.payer.address === t.recipient.address, "SAME_ADDRESS");
  no(f.recipient.bindingVersion !== t.recipient.bindingVersion, "RECIPIENT_CHANGED");
  no(!f.recipient.canReceive, t.recipient.kind === "CONTRACT_C" ? "RECIPIENT_NOT_ACTIVATED" : "RECIPIENT_CANNOT_RECEIVE");

  if (route === "CLASSIC_SELF_PAID") {
    no(t.kind !== "PAYMENT", "NOT_A_PAYMENT");
    no(t.payer.kind !== "CLASSIC_G" || t.recipient.kind !== "CLASSIC_G", "NEEDS_CLASSIC_ACCOUNTS");
    no(t.feeMode !== "SELF_XLM", "FEE_MODE");
    return out;
  }
  no(t.feeMode === "SELF_XLM", "FEE_MODE");
  no(f.router === null, "ROUTER_NOT_DEPLOYED");
  no(!flags.relayed, "ROUTE_DISABLED");
  // The contract refuses these too.
  no(f.router !== null && [t.payer.address, t.recipient.address].includes(f.router), "ROUTER_IS_A_PARTY");
  no(t.recipient.address === f.accountFactory, "FACTORY_IS_A_PARTY");
  if (route === "ROUTER_PAY") {
    no(t.kind !== "PAYMENT", "NOT_A_PAYMENT");
    return out;
  }
  if (route === "ROUTER_CREATE_AND_PAY") {
    if (t.kind !== "CREATE_AND_PAY") out.push("NOT_AN_ACTIVATION");
    else {
      no(t.factory !== f.accountFactory, "FACTORY_NOT_PINNED");
      no(t.payer.kind !== "CONTRACT_C" || predictedAccountAddress(t.factory, t.keyData) !== t.payer.address, "PREDICTED_ADDRESS_MISMATCH");
    }
    return out;
  }
  if (route === "ROUTER_DEPOSIT") no(t.kind !== "VAULT_DEPOSIT", "NOT_A_DEPOSIT");
  else no(t.kind !== "FUNDED_DEPOSIT", "NOT_A_FUNDED_DEPOSIT");
  if (t.kind === "VAULT_DEPOSIT" || t.kind === "FUNDED_DEPOSIT") {
    no(t.recipient.kind !== "CONTRACT_C" || f.vault === null, "VAULT_UNKNOWN");
    no(t.inputAssetId !== USDC.id || f.vault?.assetId !== USDC.id, "VAULT_ASSET");
    // Neither is taken from the request: the group shown and the terms signed are the vault's own.
    no(f.vault !== null && t.deposit.groupId !== f.vault.groupId, "VAULT_GROUP");
    no(f.vault !== null && t.deposit.mandateHash !== f.vault.mandateHash, "VAULT_MANDATE");
    no(t.member.kind !== "CONTRACT_C" || !f.memberIsActorAccount, "MEMBER_NOT_VERIFIED");
    if (route === "ROUTER_DEPOSIT") no(t.payer.address !== t.member.address, "PAYER_IS_NOT_MEMBER");
    else no(t.payer.kind !== "CLASSIC_G" || f.payer !== "LINKED_WALLET", "NEEDS_LINKED_WALLET");
  }
  return out;
}

export function decideRoute(terms: Terms, facts: RoutingFacts, flags: RouteFlags): RouteDecision {
  const all = ROUTES.map((route) => ({ route, reasons: reasonsAgainst(route, terms, facts, flags) }));
  const selected = all.find((r) => r.reasons.length === 0)?.route ?? null;
  return { selected, refused: all.filter((r) => r.route !== selected && r.reasons.length > 0) };
}

/** The selected route, or a typed refusal naming why the one that would have served does not. */
export function requireRoute(terms: Terms, facts: RoutingFacts, flags: RouteFlags): RouteId {
  const { selected, refused } = decideRoute(terms, facts, flags);
  if (selected) return selected;
  const unavailable = refused.find((r) => r.reasons.includes("NOT_AVAILABLE"));
  if (unavailable) throw new Refusal("ROUTE_NOT_AVAILABLE", { route: unavailable.route });
  // The route with the least against it says the most about what to change.
  const closest = [...refused].filter((r) => !r.reasons.includes("NOT_APPLICABLE")).sort((a, b) => a.reasons.length - b.reasons.length)[0]!;
  throw new Refusal("NO_ROUTE", { route: closest.route, reasons: closest.reasons.join(",") });
}
