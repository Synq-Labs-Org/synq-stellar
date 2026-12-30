import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { view, page } from "../../../../.storybook/frames.tsx";
import { ok } from "../../../../.storybook/example.ts";
import { money } from "../../../../.storybook/money.ts";
import { exampleOn, exampleSnapshots } from "../../../lib/private/examples.ts";
import type { Snapshot } from "../../../lib/private/types.ts";
import { acting, hashOf, Shown } from "./Group.story-kit.tsx";
import { Lend } from "./Lend.tsx";

const calls: string[] = [];
const ADDRESS = "G".padEnd(56, "A");
const nothing: Snapshot = { ...exampleOn, lending: { address: ADDRESS, worth: 0n, rate: null, idle: 0n } };
const lent: Snapshot = { ...exampleOn, lending: { address: ADDRESS, worth: 600_412_000n, rate: null, idle: 0n } };

const meta = {
  title: "Wallet and payments/Private money/Lending",
  component: Shown,
  subcomponents: { Lend },
  parameters: { ...view({ replies: money() }, 900), docs: { story: { inline: false, iframeHeight: 900 } } },
  decorators: [page("wallet")],
  beforeEach: () => { calls.length = 0; },
} satisfies Meta<typeof Shown>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (at: string, snapshot: Snapshot): Story => ({ args: { at, snapshot, behave: { calls } }, parameters: { world: { replies: money(), hash: hashOf(at) } } });
const phone = (story: Story): Story => ({ ...story, globals: { viewport: { value: "phone", isRotated: false } } });
const heading = (name: string | RegExp): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name })).toBeVisible(); };

export const Start: Story = {
  ...open("lend", nothing),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "60");
    await userEvent.dblClick(canvas.getByRole("button", { name: "Lend 60 XLM" }));
    await waitFor(() => expect(calls.filter((c) => c === "lend")).toHaveLength(1));
  },
};
export const Lent: Story = { ...open("lend", lent), play: heading("Lending") };
export const BringBack: Story = {
  ...open("lend/back", lent),
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Bring back all" }));
    await waitFor(() => expect(calls).toContain("lendBack"));
  },
};
export const WaitsAtTheAddress: Story = { ...open("lend", { ...exampleOn, lending: { address: ADDRESS, worth: 0n, rate: null, idle: 250_000_000n } }), play: heading("Lending") };
export const Reading: Story = open("lend", { ...exampleOn, lending: null });
export const Unread: Story = open("lend", exampleSnapshots.lentUnread);
export const OnTheWay: Story = { ...open("lend", acting("lendIn", "LENDING", {}, nothing)), play: heading("Lending it") };
export const ComingBack: Story = { ...open("lend", acting("lendOut", "WITHDRAWING", {}, lent)), play: heading("Bringing it back") };
export const BroughtBack: Story = { ...open("lend", acting("lendOut", "DONE", {}, nothing)), play: heading("Back in private") };
export const PoolCannotPay: Story = { ...open("lend", acting("lendOut", "FAILED", { error: { code: "LENDING_CANNOT_PAY_NOW" } }, lent)), play: heading("The pool can't pay just now") };
export const SwitchedOff: Story = { ...open("lend", { ...nothing, config: { ...nothing.config!, oneTimeAddressesOn: false } }), play: heading("Lending is off") };
export const OnTheOrbit: Story = {
  ...open("", lent),
  parameters: { world: { replies: [ok(/\/v1\/groups$/, { groups: [] }), ...money()], hash: hashOf("") } },
};
export const StartOnPhone = phone(open("lend", nothing));
export const LentOnPhone = phone(open("lend", lent));
