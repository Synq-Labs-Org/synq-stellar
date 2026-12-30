import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { view, page } from "../../../../.storybook/frames.tsx";
import { money } from "../../../../.storybook/money.ts";
import { exampleOn, exampleSnapshots } from "../../../lib/private/examples.ts";
import type { Snapshot } from "../../../lib/private/types.ts";
import { acting, hashOf, Shown } from "./Group.story-kit.tsx";
import { WayOut } from "./WayOut.tsx";

const calls: string[] = [];
const three: Snapshot = { ...exampleOn, notes: [{ position: 0, asset: 1, amount: 2_000_000_000n }, { position: 4, asset: 2, amount: 350_000_000n }, { position: 7, asset: 1, amount: 400_000_000n }] };
const CALL = { contract: "C".padEnd(56, "A"), fn: "open_exit", args: Array.from({ length: 10 }, () => "AAAAAwAAAAEAAAAAAAAAAAAAAAA=") };

const meta = {
  title: "Wallet and payments/Private money/Without Sync",
  component: Shown,
  subcomponents: { WayOut },
  parameters: { ...view({ replies: money() }, 900), docs: { story: { inline: false, iframeHeight: 900 } } },
  decorators: [page("wallet")],
  beforeEach: () => { calls.length = 0; },
} satisfies Meta<typeof Shown>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (snapshot: Snapshot): Story => ({ args: { at: "way-out", snapshot, behave: { calls } }, parameters: { world: { replies: money(), hash: hashOf("way-out"), clipboard: "works" } } });
const phone = (story: Story): Story => ({ ...story, globals: { viewport: { value: "phone", isRotated: false } } });
const heading = (name: string | RegExp): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name })).toBeVisible(); };

export const Choose: Story = {
  ...open(three),
  play: async ({ canvas }) => {
    const sign = await canvas.findByRole("button", { name: "Sign on this device" });
    await waitFor(() => expect(sign).toBeEnabled());
    await userEvent.dblClick(sign);
    await waitFor(() => expect(calls.filter((c) => c.startsWith("exit"))).toEqual(["exit 0"]));
  },
};
export const OneAmount: Story = { ...open(exampleOn), play: heading("Leave without Sync") };
export const Signed: Story = { ...open(acting("exitNote", "EXPORTED", { call: CALL }, three)), play: heading("Signed") };
export const PaidOut: Story = { ...open(acting("exitNote", "DONE", {}, three)), play: heading("Paid out") };
export const Signing: Story = { ...open(acting("exitNote", "PREPARING", {}, three)), play: heading("Signing") };
export const Nothing: Story = { ...open(exampleSnapshots.empty), play: heading("Leave without Sync") };
export const Failed: Story = { ...open(acting("exitNote", "FAILED", { error: { code: "ADDRESS_BAD" } }, three)), play: heading("That address won't work") };
export const ChooseOnPhone = phone(open(three));
export const SignedOnPhone = phone(open(acting("exitNote", "EXPORTED", { call: CALL }, three)));
