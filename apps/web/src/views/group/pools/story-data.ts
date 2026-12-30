/**
 * Made-up groups with lending pools, for the stories of the pools. The rules are real signed bytes naming the build's
 * own pool addresses, so the app reads them as it would; the amounts are invented. Only story files import it.
 */
import type { AssetPoolFacts, AssetTermsDto, ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { json, ok, refused } from "../../../../.storybook/example.ts";
import type { Reply } from "../../../../.storybook/world.ts";
import { setReviewedPools } from "../../../lib/asset-groups-terms.ts";
import { TOKENS } from "../../../lib/pins.ts";
import { ADA, BYTES, group, GROUP, holders, inForce, NOW, PEOPLE, pin, RAVI, terms, view } from "../decisions-tab/story-data.ts";
import POOL_BYTES from "./story-bytes.json" with { type: "json" };

export { ADA, GROUP, NOW, PEOPLE };
export const { main: MAIN, own: OWN } = POOL_BYTES;
const CODE = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";
const usdc = (whole: number): string => String(BigInt(whole) * 10_000_000n);

const named = (pool: string, maxExposureBps: number) => ({ pool, asset: "USDC" as const, maxExposureBps, wasmHash: CODE });
const ONE = { hash: POOL_BYTES.one.hash, paramsXdr: POOL_BYTES.one.paramsXdr, pools: [named(MAIN, 9000)] };
const TWO = { hash: POOL_BYTES.two.hash, paramsXdr: POOL_BYTES.two.paramsXdr, pools: [named(MAIN, 5000), named(OWN, 5000)] };

export const oneInForce = () => inForce("lending40", ONE);
export const twoInForce = () => inForce("lending40", { ...TWO, version: 2 });
export const toTwo = (signed: readonly string[] = [BYTES.other], over: Partial<AssetTermsDto> = {}): AssetTermsDto =>
  terms("lending40", signed, { ...TWO, version: 2, ...over });
export const ME = BYTES.me;

/** The builds' own list of pools, so that they are called by their names. */
export function pinPools(): void {
  pin();
  setReviewedPools(null);
}

/** Cash, and what each pool holds. Null: that pool did not answer. */
export interface Held { cash: number; main: number; own?: number | null }
const facts = ({ cash, main, own }: Held): AssetPoolFacts => {
  const pool = (address: string, held: number | null) => ({
    pool: address, asset: "USDC" as const, state: "NOT_KNOWN" as const,
    positionAtoms: held === null ? null : usdc(held), freeAtoms: held === null ? null : usdc(held), partAtoms: null,
  });
  return {
    groupId: GROUP, ledger: 1234, time: new Date(NOW).toISOString(), totalShares: "1000000000",
    me: { sharesAtoms: "400000000", lockedSharesAtoms: "0" },
    coins: [{ asset: "USDC", cashAtoms: usdc(cash), reservedExitAtoms: "0" }],
    pools: [pool(MAIN, main), ...(own === undefined || own === 0 ? [] : [pool(OWN, own)])],
  };
};

const balances = ({ cash, main, own }: Held) => ({
  groupId: GROUP, ledger: 1234, mode: "USDC_ONLY", baseAsset: "USDC", totalShares: "1000000000", lockedShares: "0",
  assets: [{ asset: "USDC", heldAtoms: usdc(cash + main + (own ?? 0)), cashAtoms: usdc(cash), reservedExitAtoms: "0", inPoolsAtoms: usdc(main + (own ?? 0)) }],
  positions: [{ pool: MAIN, asset: "USDC" }],
  me: { sharesAtoms: "400000000", lockedSharesAtoms: "0", claim: { usdcAtoms: usdc(328), xlmAtoms: "0" } },
  value: { status: "OK", asset: "USDC", lowAtoms: usdc(cash + main + (own ?? 0)), highAtoms: usdc(cash + main + (own ?? 0)), prices: [] },
});

export const split: ProposeAssetTermsRequest = {
  memberIds: [ADA, RAVI], limits: {}, pools: [{ pool: MAIN, asset: "USDC", maxExposureBps: 5000 }, { pool: OWN, asset: "USDC", maxExposureBps: 5000 }],
  periodSeconds: 86_400, approvalDays: 7, expiresDays: 300,
};

export function replies({ held, active = oneInForce(), proposal = null, draft = "none" }: {
  held: Held; active?: ReturnType<typeof inForce>; proposal?: AssetTermsDto | null; draft?: "offer" | "no-room" | "none";
}): Reply[] {
  return [
    ok(/\/asset-vault$/, group({ mode: "USDC_ONLY", assets: [{ asset: "USDC", contract: TOKENS.USDC }] })),
    ok(new RegExp(`/v1/groups/${GROUP}$`), {
      group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Lisbon trip", createdBy: ADA },
      members: PEOPLE.map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR" })),
    }),
    // A pool that does not answer takes the vault's own figure with it: the balances cannot be read then.
    held.own === null ? refused(/\/balances$/, "READ_UNAVAILABLE", 503) : ok(/\/balances$/, balances(held)),
    ok(/\/pool-facts/, facts(held)),
    ok(/\/terms$/, view(active, proposal)),
    ok(/\/holders$/, holders([{ sharesAtoms: "400000000" }, { address: BYTES.other, userId: RAVI, sharesAtoms: "600000000" }])),
    ok(/\/withdrawals$/, { withdrawals: [] }),
    draft === "offer" ? ok(/\/split-draft$/, split)
      : [/\/split-draft$/, () => json({ error: { code: "CAPABILITY_UNAVAILABLE", requestId: "r", field: draft === "no-room" ? "pool_limit" : "second_pool" } }, 409)],
    refused(/./),
  ];
}
