import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { wish } from "../../../.storybook/assistant.ts";
import { Memory } from "./Memory.tsx";

const ME = "cccccccc-1111-4111-8111-cccccccccccc";
const GROUP = "99999999-1111-4111-8111-999999999999";
const mine = [wish(), wish({ id: "eeeeeeee-1111-4111-8111-eeeeeeeeeeee", group: null, words: "saving for a trip in summer" })];
const theirs = wish({ id: "ffffffff-1111-4111-8111-ffffffffffff", owner: { id: "u2", name: "Ravi Example" }, words: "out in a week" });

const meta = {
  title: "Sync/What Sync remembers",
  component: Memory,
  args: {
    groupId: GROUP, me: ME, wishes: { mine, group: [mine[0]!, theirs] }, failed: false, offline: false, forgotten: [], busy: false, note: null, now: Date.parse("2026-12-26T10:00:00.000Z"),
    onRetry: fn(), onChange: fn(async () => true), onKeep: fn(), onForget: fn(), onUndo: fn(), onForgetAll: fn(), onOpenConsent: fn(), onTurnOnOwnSwitch: fn(),
  },
  argTypes: { wishes: { control: false }, forgotten: { control: false } },
  parameters: { docs: { description: { component: "The wishes a person confirmed about themselves, and what they may do about each. It needs no model." } } },
  decorators: [(Story) => <div className="sync-settings"><Story /></div>, width(420)],
} satisfies Meta<typeof Memory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Listed: Story = {};
export const Empty: Story = { args: { wishes: { mine: [], group: [] } } };
export const Reading: Story = { args: { wishes: null } };
export const NotRead: Story = { args: { wishes: null, failed: true } };
export const Offline: Story = { args: { wishes: null, failed: true, offline: true } };
export const Suggested: Story = { args: { wishes: { mine: [wish({ state: "SUGGESTED", readable: false, unreadableReason: "NOT_CONFIRMED" })], group: [] } } };
export const StillTrue: Story = { args: { now: Date.parse("2027-08-01T10:00:00.000Z"), wishes: { mine: [wish({ readable: false, unreadableReason: "EXPIRED" })], group: [] } } };
export const NoConsent: Story = { args: { wishes: { mine: [wish({ readable: false, unreadableReason: "NO_CONSENT" })], group: [] } } };
export const BeforeConsent: Story = { args: { wishes: { mine: [wish({ readable: false, unreadableReason: "BEFORE_CONSENT" })], group: [] } } };
export const OwnSwitchOff: Story = { args: { wishes: { mine: [wish({ group: null, words: "prefer calm choices", readable: false, unreadableReason: "OWN_SWITCH_OFF" })], group: [] } } };
export const SourceGone: Story = { args: { wishes: { mine: [wish({ readable: false, unreadableReason: "SOURCE_GONE" })], group: [] } } };
export const HeldBack: Story = { args: { wishes: { mine: [wish({ readable: false, unreadableReason: "HELD_BACK" })], group: [] } } };
export const OthersHeldBack: Story = { args: { wishes: { mine: [], group: [wish({ owner: { id: "u2", name: "Ravi Example" }, words: "out in a week", readable: false, unreadableReason: "HELD_BACK" })] } } };
export const CannotBeRead: Story = { args: { wishes: { mine: [wish({ group: null, words: null, readable: false, unreadableReason: "OWN_SWITCH_OFF" })], group: [] } } };
export const ForgottenWithUndo: Story = { args: { forgotten: [mine[0]!] } };
export const InAnotherGroup: Story = { args: { wishes: { mine: [wish({ group: { id: "88888888-1111-4111-8111-888888888888", name: "Trip" } })], group: [] } } };
export const Refused: Story = { args: { note: "Sync doesn't keep this." } };
export const Changing: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Change: keep half safe" })); } };
export const ForgetAllAsked: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Forget all" })); } };
