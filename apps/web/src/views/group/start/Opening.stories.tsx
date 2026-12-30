import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { page, view } from "../../../../.storybook/frames.tsx";
import type { OperationKind } from "@sync-stellar/schemas";
import { clearOperations, track, type TrackedOperation } from "../../../lib/operations.ts";
import { MakingStep, Opening } from "./Opening.tsx";
import { PROPOSE_TITLE, Watch } from "./sent.tsx";
import SIGNED from "./stories.signed.json" with { type: "json" };
import { active, ADA, ada, at, balances, GROUP, group, groupPage, json, never, ok, proposal, RAVI, ravi, refused, serve, withPins, world } from "./stories.data.ts";
import { ThrowAwayOffer, ThrowAwaySheet } from "./ThrowAway.tsx";
import { keep, REF, ruleField, rules, said } from "../../../../test/draft-fixtures.ts";

const meta = {
  title: "Groups/Getting started/Opening",
  component: Opening,
  subcomponents: { MakingStep, ThrowAwayOffer, ThrowAwaySheet, Watch },
  parameters: {
    ...view(world({}, { hash: at("vault") }), 760),
    docs: { description: { component: "From set up to open: the first rules, everyone's signature and the last step." } },
  },
  beforeEach: withPins,
  decorators: [page("vault")],
  render: groupPage("vault"),
} satisfies Meta;

export default meta;
type Story = StoryObj;
const body = () => within(document.body);
const vault = (made: Parameters<typeof world>[0], step?: string) => ({ world: world(made, { hash: at("vault", step) }) });
const decisions = (made: Parameters<typeof world>[0]): Story => ({ render: groupPage("mandate"), parameters: { world: world(made, { hash: at("mandate") }) } });

export const SettingUp: Story = { parameters: vault({ asset: group({ status: "PENDING" }) }, "agent") };
export const SetUpNoRules: Story = {};
export const MakerIsChoosing: Story = decisions({ members: [{ ...ada, role: "MEMBER" }, { ...ravi, role: "CREATOR" }] });
export const AFounderLeft: Story = { parameters: vault({ members: [ada] }) };
export const WhatMayTheAgentDo: Story = { parameters: vault({}, "agent") };
export const LendingWithTheServersPool: Story = {
  parameters: vault({ extra: [ok(/\/reviewed-pools$/, { coins: [{ asset: "USDC", pools: [{
    pool: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW", name: "Blend lending pool", coin: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    codeHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e", takesDeposits: true }] }] })] }, "agent"),
  play: async ({ userEvent }) => {
    await userEvent.click(await body().findByText("Lend a little"));
    await expect(await body().findByText("Blend lending pool")).toBeVisible();
  },
};
export const SettingEveryLimit: Story = { parameters: vault({}, "editor") };
export const YourFirstRules: Story = {
  parameters: vault({}, "agent"),
  play: async ({ userEvent }) => {
    await userEvent.click(await body().findByRole("button", { name: "Continue" }));
    await expect(await body().findByRole("heading", { name: "Your first rules" })).toBeVisible();
  },
};
export const RulesProposedOnDecisions: Story = decisions({ proposal: proposal([RAVI]) });
export const RulesThatCannotBeRead: Story = decisions({ proposal: proposal([RAVI], { paramsXdr: "00" }) });
export const WaitingToOpenOnMoney: Story = { parameters: vault({ proposal: proposal([RAVI]) }) };
export const WaitingForTheOthers: Story = { parameters: vault({ proposal: proposal([ADA]) }, "wait") };
export const YourTurnToSign: Story = { parameters: vault({ proposal: proposal([RAVI]) }, "wait") };
export const TimeToSignRanOut: Story = { parameters: vault({ proposal: proposal([], { approvalDeadline: "2001-01-01T00:00:00.000Z" }) }) };
export const EveryoneSigned: Story = { parameters: vault({ proposal: proposal([ADA, RAVI]) }) };
export const LastStepDidNotGoThrough: Story = {
  parameters: vault({ proposal: proposal([ADA, RAVI]) }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Finish opening" }));
    await expect(await canvas.findByRole("alert")).toBeVisible();
  },
};
/** Seen over Members or Activity: the money tabs go straight to their own page once the group is open. */
export const OpenAndEmpty: Story = { render: groupPage("members"), parameters: { world: world({ active }, { hash: at("members", "wait") }) } };
export const AmountsNotKnown: Story = { parameters: { world: { hash: at("vault"), replies: [refused(/\/balances$/), ...serve()] } } };
export const VeryLargeAmounts: Story = { parameters: vault({ extra: [ok(/\/balances$/, balances("9223372036854775807", "1"))] }) };
export const RulesNotReadable: Story = { parameters: { world: { hash: at("vault"), replies: [refused(/\/terms$/), ...serve()] } } };
export const ReadingTheRules: Story = { parameters: { world: { hash: at("vault"), replies: [never(/\/terms$/), ...serve()] } } };

/* ---- out of time, thrown away, and what is not yet known ---- */
const PAST = { approvalDeadline: "2001-01-01T00:00:00.000Z" };
const TX = "ab".repeat(32);
/** An operation this tab already sent, with what the ledger has said of it. */
const sent = (operationId: string, kind: string, subject: string, finality: "UNKNOWN" | "FAILED" | "CONFIRMED" | null) => () => {
  track({
    operationId, groupId: GROUP, kind: kind as OperationKind, subject, executionId: "22222222-2222-4222-8222-222222222222",
    transaction: finality && { finality, state: finality, txHash: TX } as TrackedOperation["transaction"], at: new Date().toISOString(),
  });
  return () => clearOperations();
};
const waitingForLedger = [never(/\/executions\//)];
const proposed = (finality: "UNKNOWN" | "FAILED" | "CONFIRMED" | null) => sent("made-here", "MANDATE_PROPOSE", PROPOSE_TITLE, finality);
const opening = (finality: "UNKNOWN" | "FAILED") => sent(`open:${SIGNED.hash}`, "MANDATE_ACTIVATE", "Open the group", finality);

export const AnotherFounderMayPropose: Story = { parameters: vault({ members: [{ ...ada, role: "MEMBER" }, { ...ravi, role: "CREATOR" }] }) };
export const ThrowTheseRulesAway: Story = {
  // The request stays being prepared: what is signed is made by the server, which a story has none of.
  parameters: vault({ proposal: proposal([ADA]), extra: [never(/pause/i)] }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Throw these rules away" }));
    await expect(await body().findByRole("heading", { name: "Throw these rules away?" })).toBeVisible();
  },
};
export const EveryoneSignedButTimeRanOut: Story = { parameters: vault({ proposal: proposal([ADA, RAVI], PAST) }) };
export const YourProposalIsOnItsWay: Story = { beforeEach: proposed(null), parameters: vault({ extra: waitingForLedger }) };
export const NotKnownWhetherItWasSent: Story = { beforeEach: proposed("UNKNOWN"), parameters: vault({ extra: waitingForLedger }) };
export const YourProposalDidNotGoThrough: Story = { beforeEach: proposed("FAILED"), parameters: vault({}) };
export const NotTheProposalYouMade: Story = {
  parameters: {
    world: world({ proposal: proposal([]) }, { hash: at("vault", "wait"), session: { [`sync.proposed:${GROUP}`]: JSON.stringify({ operationId: "made-here", hash: "0".repeat(64) }) } }),
  },
};
export const TheLastStepWasRefused: Story = { beforeEach: opening("FAILED"), parameters: vault({ proposal: proposal([ADA, RAVI]) }) };
export const NotKnownWhetherItOpened: Story = { beforeEach: opening("UNKNOWN"), parameters: vault({ proposal: proposal([ADA, RAVI]), extra: waitingForLedger }) };

/* ---- proposals that cross, and names that read the same ---- */
export const YourProposalWasThrownAwayOrReplaced: Story = {
  beforeEach: proposed("CONFIRMED"),
  parameters: { world: world({}, { hash: at("vault"), session: { [`sync.proposed:${GROUP}`]: JSON.stringify({ operationId: "made-here", hash: "0".repeat(64) }) } }) },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("Your proposal was thrown away or replaced.")).toBeVisible();
  },
};
let asked = false;
/** Another founder's proposal lands while yours is being prepared. */
export const AnotherProposalArrivesWhileYouPropose: Story = {
  beforeEach: () => { asked = false; },
  parameters: vault({ extra: [[/\/terms$/, (request) => {
    if (request.method === "POST") { asked = true; return new Promise<Response>(() => {}); }
    return json({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: null, proposal: asked ? proposal([RAVI]) : null });
  }]] }, "agent"),
  play: async ({ userEvent }) => {
    await userEvent.click(await body().findByRole("button", { name: "Continue" }));
    await userEvent.click(await body().findByRole("button", { name: "Propose and sign" }));
    await expect(await body().findByText(/would replace theirs and drop 1 signature/, undefined, { timeout: 12_000 })).toBeVisible();
  },
};
export const TwoMembersWithTheSameName: Story = {
  parameters: vault({ proposal: proposal([RAVI]), members: [{ ...ada, displayName: "Sam" }, { ...ravi, displayName: "Sam" }] }, "wait"),
};

/* A card of the first rules opens the editor filled; for somebody who may not propose them, it says so. */
const fromCard = (made: Parameters<typeof world>[0]): Story => ({
  render: groupPage("mandate"),
  parameters: { world: world({ ...made, extra: [ok(/\/assistant\/drafts\//, rules(GROUP, null, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)]))] }, { hash: `${at("mandate")}?draft=${REF}` }) },
});
export const FirstRulesFromACard: Story = fromCard({});
export const CardNotOpened: Story = fromCard({ proposal: proposal() });
