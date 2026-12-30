import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";
import { EVERYTHING, LONG_NAME, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { clearOperations, track } from "../../lib/operations.ts";
import { MoneyAsset, MoneyTab } from "./MoneyTab.tsx";
import { GroupPageContext, type GroupPageState } from "./context.ts";
import * as made from "./money-tab/story-data/world.tsx";
import { exampleOn, examplePrivate } from "../../lib/private/examples.ts";
import { PrivateContext } from "../private/context.ts";

const props = {
  groupId: made.signed.group, group: made.group(), name: "Lisbon trip fund", people: made.PEOPLE, me: made.ADA,
  names: () => "Ada Example", onSetUp: () => {}, part: "money" as const,
};

const meta = {
  title: "Groups/Money",
  component: MoneyAsset,
  subcomponents: { MoneyTab },
  args: props,
  parameters: { ...view({ ...made.world(), hash: `#/g/${made.signed.group}/vault` }, 900), docs: { description: { component: "What the group holds, what part is the reader's, and the two ways to move money." } } },
  decorators: [made.framed],
  beforeEach: () => made.pinned(),
} satisfies Meta<typeof MoneyAsset>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("40%")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Take out" })).toBeEnabled();
  },
};
/** Something signed here took effect after the reading on screen: no figure from before it is shown. */
export const UpdatingAfterAMove: Story = {
  beforeEach: () => {
    track({
      operationId: made.signed.exit.operationId, groupId: made.signed.group, kind: "REDEEM_IN_KIND", subject: "Leave the group's money", executionId: null,
      transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: "55".repeat(32), ledger: 1300 }, at: new Date(made.signed.now).toISOString(),
    });
    return clearOperations;
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("Updating the figures…")).toBeVisible();
    await expect(canvas.queryByText("40%")).toBeNull();
    await expect(canvas.getByRole("button", { name: "Take out" })).toBeEnabled();
  },
};
export const WhereItIsOpened: Story = {
  play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: /USDC cash/ })); },
};
export const WithdrawalWaiting: Story = { parameters: { world: made.world({ withdrawals: [made.waiting()] }) } };
export const EmptyGroup: Story = { parameters: { world: made.world({ balances: made.empty() }) } };
export const Paused: Story = { parameters: { world: made.world({ terms: made.terms({ paused: true }) }) } };
export const EstimateMissing: Story = {
  parameters: { world: made.world({ balances: made.balances({ value: { status: "UNAVAILABLE", reason: "No price can be read right now", prices: [] } }) }) },
};
export const NothingCanBeRead: Story = {
  parameters: { world: { ...made.world(), replies: [refused(EVERYTHING, "READ_UNAVAILABLE", 503)] } },
  play: async ({ canvas }) => {
    await expect((await canvas.findAllByText("Not known")).length).toBeGreaterThan(0);
    await expect(canvas.getByRole("button", { name: "Take out" })).toBeEnabled();
  },
};
export const Reading: Story = { parameters: { world: { ...made.world(), replies: [[EVERYTHING, () => new Promise<Response>(() => {})]] } } };
export const Offline: Story = { parameters: { world: { ...made.world(), offline: true, replies: [refused(EVERYTHING, "UNREACHABLE", 503)] } } };
export const VeryLargeAndVerySmall: Story = {
  parameters: { world: made.world({ balances: made.balances({
    assets: [
      { asset: "USDC", heldAtoms: "123456789012345678", cashAtoms: "123456789012345678", reservedExitAtoms: "0", inPoolsAtoms: "0" },
      { asset: "XLM", heldAtoms: "1", cashAtoms: "1", reservedExitAtoms: "0", inPoolsAtoms: "0" },
    ], positions: [],
  }) }) },
};
export const UsdcOnly: Story = { args: { group: made.group({ mode: "USDC_ONLY" }) } };
export const XlmOnly: Story = { args: { group: made.group({ mode: "XLM_ONLY", baseAsset: "XLM" }) } };
export const LongName: Story = { args: { name: LONG_NAME } };
export const AddingMoneyOpen: Story = {
  args: { part: "add" },
  play: async () => { await expect(await screen.findByRole("dialog", { name: "Add money" })).toBeVisible(); },
};
export const TakingOutOpen: Story = {
  parameters: { world: { ...made.world(), hash: `#/g/${made.signed.group}/vault?leave` } },
  play: async () => { await expect(await screen.findByRole("dialog", { name: "Take out" })).toBeVisible(); },
};

const page = (over: Partial<GroupPageState> = {}): GroupPageState => ({
  groupId: made.signed.group, tab: "vault", me: made.ADA, name: "Lisbon trip fund",
  members: made.PEOPLE.map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR" })) as GroupPageState["members"], names: () => "Ada Example",
  colours: new Map(), events: [], stream: "live", people: undefined, isCreator: true,
  detail: { data: null, error: null, loading: false },
  asset: { group: made.group(), notStarted: false, unmade: false, reading: false, unread: null, reload: () => {} },
  choice: null, held: false, revision: () => "0", ...over,
});
export const TheTabWithLiveUpdatesInterrupted: Story = {
  render: () => <GroupPageContext.Provider value={page({ stream: "reconnecting" })}><MoneyTab /></GroupPageContext.Provider>,
};

/** Where private money is, the Add money sheet asks how: directly, or privately. */
const withPrivate = (Story: React.ComponentType) => <PrivateContext.Provider value={examplePrivate(exampleOn)}><Story /></PrivateContext.Provider>;
const xlmOnly = made.group({ mode: "XLM_ONLY", baseAsset: "XLM" });
const ownAccount = ok(/\/v1\/me\/balances$/, { networkId: "0".repeat(64), account: { address: made.signed.member, deployed: true, balances: null }, wallets: [] });
export const AddDirectlyOrPrivately: Story = {
  args: { part: "add", group: xlmOnly },
  decorators: [withPrivate],
  parameters: { world: { ...made.world({ first: [ownAccount] }), hash: `#/g/${made.signed.group}/funding` } },
  play: async () => { await expect(await screen.findByRole("button", { name: /^Privately/ })).toBeEnabled(); },
};
export const AddWithOtherCoins: Story = {
  args: { part: "add" },
  decorators: [withPrivate],
  parameters: { world: { ...made.world({ first: [ownAccount] }), hash: `#/g/${made.signed.group}/funding` } },
  play: async () => { await expect(await screen.findByRole("button", { name: /Only for groups that hold XLM alone/ })).toBeDisabled(); },
};
/** Known to the group by a private address: the account cannot add, so it goes to private money. */
export const PrivatePartOfTheReader: Story = {
  args: { group: xlmOnly },
  decorators: [withPrivate],
  parameters: { world: made.world({ first: [ok(/\/v1\/me\/balances$/, { networkId: "0".repeat(64), account: { address: made.signed.holder, deployed: true, balances: null }, wallets: [] })] }) },
  play: async ({ canvas }) => { await expect(await canvas.findByText("Yours · private part")).toBeVisible(); },
};
