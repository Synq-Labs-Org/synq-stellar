/**
 * The made-up world of the Money tab's stories: a group of both coins with rules in force. Amounts and people are made
 * up. The signed bytes are real ones for these made-up contracts (make.ts), so that the app's checks run.
 */
import type { Decorator } from "@storybook/react-vite";
import { useRef } from "react";
import type { AssetBalances, AssetGroupDto, AssetTermsView, AssetWithdrawalDto } from "@sync-stellar/schemas";
import { setAssetPins, assetPins } from "../../../../lib/asset-groups-check.ts";
import { NODE_URL } from "../../../../lib/chain-read.ts";
import type { Where } from "../../../../lib/asset-groups-operation.ts";
import { setAgentPublicKey, TOKENS } from "../../../../lib/pins.ts";
import { ADA, ago, ahead, json, ok, onePasskey, RAVI, refused } from "../../../../../.storybook/example.ts";
import type { Reply, World } from "../../../../../.storybook/world.ts";
import { OrbStage } from "../../orb.tsx";
import { GroupReadsProvider } from "../../reads.tsx";
import signed from "./signed.json" with { type: "json" };

export { signed, ADA };
export const PEOPLE = [{ userId: ADA, displayName: "Ada Example", smartAccount: signed.member }, { userId: RAVI, displayName: "Ravi Example", smartAccount: signed.holder }];

export const group = (over: Partial<AssetGroupDto> = {}): AssetGroupDto => ({
  groupId: signed.group, status: "READY", newDepositsEnabled: true, mode: "MIXED", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
  assets: [{ asset: "USDC", contract: TOKENS.USDC }, { asset: "XLM", contract: TOKENS.XLM }], founders: [signed.member, signed.holder],
  pricedDepositDeployed: false, contracts: signed.contracts as AssetGroupDto["contracts"], ...over,
});
export const where = (over: Partial<AssetGroupDto> = {}): Where => ({ groupId: signed.group, group: group(over), member: signed.member });

type Position = AssetBalances["assets"][number];
const asset = (coin: "USDC" | "XLM", cash: string, lent: string, held: string): Position =>
  ({ asset: coin, heldAtoms: held, cashAtoms: cash, reservedExitAtoms: "0", inPoolsAtoms: lent });

/** 480 USDC, 300 in cash and 180 lent; 1,200 XLM; the reader holds 40%. */
export const balances = (over: Partial<AssetBalances> = {}): AssetBalances => ({
  groupId: signed.group, ledger: 1234, mode: "MIXED", baseAsset: "USDC", totalShares: "1000000000", lockedShares: "0",
  assets: [asset("USDC", "3000000000", "1800000000", "4800000000"), asset("XLM", "12000000000", "0", "12000000000")],
  positions: [{ pool: signed.pool, asset: "USDC" }],
  me: { sharesAtoms: "400000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } },
  value: { status: "OK", asset: "USDC", lowAtoms: "6240000000", highAtoms: "6240000000",
    prices: [{ source: "REFLECTOR", pair: "XLM/USD", contract: signed.contracts[0]!.address, time: new Date(signed.now - 120_000).toISOString() }] },
  ...over,
});
export const empty = (): AssetBalances => balances({
  totalShares: "0", positions: [], assets: [asset("USDC", "0", "0", "0"), asset("XLM", "0", "0", "0")],
  me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } },
  value: { status: "OK", asset: "USDC", lowAtoms: "0", highAtoms: "0", prices: [] },
});

type Active = NonNullable<AssetTermsView["active"]>;
export const active = (over: Partial<Active> = {}): Active => ({
  hash: signed.rules.hash, paramsXdr: signed.rules.paramsXdr, version: 1, mode: "MIXED",
  members: [{ address: signed.member, userId: ADA, approved: true }, { address: signed.holder, userId: RAVI, approved: true }],
  limits: {}, pools: [], expensePayee: null, price: { pricedDeposit: false }, periodSeconds: 86_400, agent: signed.agent,
  approvalDeadline: new Date(signed.now + 1e9).toISOString(), expiresAt: new Date(signed.now + 3e10).toISOString(), agentExpiresAt: new Date(signed.now + 3e10).toISOString(), termsText: null, summary: "Example",
  changes: null, paused: false, agentRevoked: false, epoch: 1, activeSince: new Date(signed.now - 86_400_000).toISOString(), ...over,
} as Active);
export const terms = (over: Partial<Active> = {}): AssetTermsView => ({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: active(over), proposal: null } as AssetTermsView);

export const waiting = (over: Partial<AssetWithdrawalDto> = {}): AssetWithdrawalDto => ({
  requestId: "a".repeat(64), member: signed.member, mine: true, state: "OPEN", reason: "WAITING_FOR_LIQUIDITY", sharesAtoms: "200000000",
  minUsdcAtoms: "950400000", minXlmAtoms: "2376000000", deadline: ahead(6 * 1440), setAside: null, txHash: null, updatedAt: ago(5),
  amounts: [{ asset: "USDC", status: "WAITING", atoms: "960000000" }, { asset: "XLM", status: "WAITING", atoms: "2400000000" }], ...over,
});

const transaction = (finality: "PENDING" | "CONFIRMED" | "FAILED") => ({
  finality, state: finality === "PENDING" ? "SUBMITTED" : finality, txHash: "55".repeat(32), ...(finality === "CONFIRMED" ? { ledger: 9 } : {}),
});
const sent = { operationId: signed.exit.operationId, groupId: signed.group, executionId: "77777777-7777-4777-8777-777777777777" };

/** What the server says of what was sent. */
export const outcome = (finality: "PENDING" | "CONFIRMED" | "FAILED"): Reply[] => [
  ok(/\/signature$/, { ...sent, transaction: transaction(finality) }),
  ok(/\/executions\//, { ...sent, kind: "X", transaction: transaction(finality), denialCode: null, effect: null, updatedAt: ago(0) }),
];

export interface Over {
  balances?: AssetBalances; terms?: AssetTermsView; withdrawals?: AssetWithdrawalDto[]; first?: Reply[];
}
/** Every answer the tab asks for. `first` answers before the rest. */
export const world = ({ balances: held = balances(), terms: rules = terms(), withdrawals = [], first = [] }: Over = {}, extra: Partial<World> = {}): World => ({
  now: signed.now,
  replies: [
    ...first,
    ok(/\/asset-vault\/balances$/, held),
    ok(/\/asset-vault\/terms$/, rules),
    ok(/\/asset-vault\/holders$/, { holders: [{ address: signed.member, userId: ADA, sharesAtoms: held.me.sharesAtoms, member: true, approved: true, payableAt: null }] }),
    ok(/\/asset-vault\/withdrawals$/, { withdrawals }),
    ok(/\/exit-preview/, { sharesAtoms: "200000000", claim: { usdcAtoms: "960000000", xlmAtoms: "2400000000" } }),
    ok(/\/deposit-preview/, signed.quote),
    ok(/\/asset-vault\/exits$/, signed.exit),
    ok(/\/asset-vault\/deposits$/, signed.deposit),
    ok(/\/healthz$/, { status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" }, feeAccount: "OK" }),
    [new RegExp(NODE_URL.replace(/[.]/g, "\\.")), () => json(signed.nodeEntries)],
    onePasskey,
    ...outcome("PENDING"),
    refused(/\/v1\//),
  ],
  ...extra,
});

/** The made-up contracts are the reviewed ones for the length of a story. */
export const pinned = (): (() => void) => {
  const before = assetPins();
  setAssetPins(signed.pins);
  setAgentPublicKey(signed.agent);
  return () => { setAssetPins(before); setAgentPublicKey(null); };
};

function Framed({ children }: { children: React.ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  return (
    <div className="shell book-page" data-tab="vault" data-group=""><main id="main">
      <div className="group-frame" data-view="section" ref={frame}>
        <OrbStage groupId={signed.group} frame={frame}>
          <GroupReadsProvider groupId={signed.group}>{children}</GroupReadsProvider>
        </OrbStage>
      </div>
    </main></div>
  );
}
/** The page as the group's frame holds it, with the one orb. */
export const framed: Decorator = (Story) => <Framed><Story /></Framed>;
