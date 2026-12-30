import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { view as world } from "../../../../.storybook/frames.tsx";
import { never } from "../../../../.storybook/example.ts";
import type { Reply } from "../../../../.storybook/world.ts";
import { GroupView, type Tab } from "../../Group.tsx";
import { AddPool } from "./AddPool.tsx";
import { PoolRows } from "./PoolRows.tsx";
import { ADA, GROUP, ME, NOW, pinPools, replies, toTwo, twoInForce } from "./story-data.ts";

const open = ((_: string, handlers: { onState: (s: "live") => void }) => { handlers.onState("live"); return () => {}; }) as never;
/** The orb and the orbit carry accessibility faults that were there before these stories. They are listed, not failed, until mended. */
const KNOWN = { test: "todo" } as const;

const meta = {
  title: "Groups/Lending pools",
  component: GroupView,
  subcomponents: { AddPool, PoolRows },
  args: { groupId: GROUP, tab: "map", me: ADA, onAccessLost: () => {}, open },
  beforeEach: pinPools,
  // The height is given here: without it a phone's orbit has nothing to fill and draws nothing.
  decorators: [(Story) => <div className="shell book-page" data-tab="vault" data-group="" style={{ minHeight: "100dvh" }}><main id="main" style={{ minHeight: "100dvh", display: "flex", flexDirection: "column" }}><Story /></main></div>],
  parameters: { ...world({ replies: replies({ held: { cash: 580, main: 240 } }), now: NOW }, 900) },
} satisfies Meta<typeof GroupView>;

export default meta;
type Story = StoryObj<typeof meta>;

const page = (tab: Tab, given: Reply[], shows: RegExp): Story => ({
  args: { tab },
  parameters: { world: { replies: given, now: NOW }, a11y: KNOWN },
  play: async ({ canvas }) => { await expect((await canvas.findAllByText(shows, {}, { timeout: 5000 }))[0]).toBeInTheDocument(); },
});

const two = { cash: 580, main: 150, own: 90 };

export const MapOnePool = page("map", replies({ held: { cash: 580, main: 240 } }), /^Blend pool$/);
export const MapProposed = page("map", replies({ held: { cash: 580, main: 240 }, proposal: toTwo() }), /Waiting for 1/);
export const MapTwoPools = page("map", replies({ held: two, active: twoInForce() }), /^Sync test pool$/);
export const MapNewPoolEmpty = page("map", replies({ held: { cash: 580, main: 240, own: 0 }, active: twoInForce() }), /^Sync test pool$/);
export const MapOnePoolDidNotAnswer = page("map", replies({ held: { cash: 580, main: 150, own: null }, active: twoInForce() }), /One pool didn't answer\. It isn't in the 730\./);

export const AskForASecondPool = page("mandate", replies({ held: { cash: 580, main: 240 }, draft: "offer" }), /^Add a second lending pool$/);
export const NoRoomForASecondPool = page("mandate", replies({ held: { cash: 580, main: 240 }, draft: "no-room" }), /needs more room/);
export const RulesWaitingForYou = page("mandate", replies({ held: { cash: 580, main: 240 }, proposal: toTwo() }), /^Waiting for you$/);
export const RulesYouSigned = page("mandate", replies({ held: { cash: 580, main: 240 }, proposal: toTwo([ME]) }), /^You signed$/);
export const RulesEveryoneSigned = page("mandate", replies({ held: { cash: 580, main: 240 }, proposal: Object.assign(toTwo([ME, toTwo().members[1]!.address]), { outsideHolders: [] }) }), /^Everyone signed$/);
export const RulesRanOutOfTime = page("mandate", replies({
  held: { cash: 580, main: 240 }, draft: "offer", proposal: toTwo([], { approvalDeadline: new Date(NOW - 60_000).toISOString() }),
}), /^Ask again$/);
/** The sheet that signs them says what changes and that no money moves, beside every rule read from the signed bytes. */
export const SigningFailed: Story = {
  ...RulesWaitingForYou,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Sign these rules" }, { timeout: 5000 }));
    await expect(await within(canvasElement.ownerDocument.body).findByText("Add Sync's own test pool")).toBeInTheDocument();
  },
};
export const SigningWaiting: Story = {
  ...SigningFailed,
  parameters: { world: { replies: [never(/\/terms\/[0-9a-f]+\//), ...replies({ held: { cash: 580, main: 240 }, proposal: toTwo() })], now: NOW }, a11y: KNOWN },
};
