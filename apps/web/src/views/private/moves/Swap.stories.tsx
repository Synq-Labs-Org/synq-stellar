import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { view, page } from "../../../../.storybook/frames.tsx";
import { money } from "../../../../.storybook/money.ts";
import { exampleOn } from "../../../lib/private/examples.ts";
import type { ActionView, Snapshot, Step } from "../../../lib/private/types.ts";
import { acting, hashOf, Shown } from "./Group.story-kit.tsx";
import { Swap } from "./Swap.tsx";

const calls: string[] = [];
/** The test price as the server gives it: 10 XLM for 1 test dollar. */
const price: Snapshot = { ...exampleOn, config: { ...exampleOn.config!, swap: { ...exampleOn.config!.swap, price: { testDollarAtoms: "1", xlmAtoms: "10" } } } };

const meta = {
  title: "Wallet and payments/Private money/Swap",
  component: Shown,
  subcomponents: { Swap },
  parameters: { ...view({ replies: money() }, 900), docs: { story: { inline: false, iframeHeight: 900 } } },
  decorators: [page("wallet")],
  beforeEach: () => { calls.length = 0; },
} satisfies Meta<typeof Shown>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (snapshot: Snapshot = price): Story => ({
  args: { at: "swap", snapshot, behave: { calls } },
  parameters: { world: { replies: money(), hash: hashOf("swap"), now: (1_800_000_000 - 110) * 1000 } },
});
const phone = (story: Story): Story => ({ ...story, globals: { viewport: { value: "phone", isRotated: false } } });
const heading = (name: string | RegExp): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name })).toBeVisible(); };
const swapping = (step: Step, fields: Partial<ActionView> = {}) => acting("swap", step, fields, price);

export const GiveAndGet: Story = {
  ...open(),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "You give" }), "40");
    await userEvent.dblClick(canvas.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(calls).toEqual(["quote"]));
    await userEvent.click(await canvas.findByRole("button", { name: "Swap" }));
    await waitFor(() => expect(calls).toEqual(["quote", "swap"]));
  },
};
export const Quoted: Story = { ...open(swapping("NEEDS_CONFIRM")), play: heading("Swap?") };
export const PriceRanOut: Story = { ...open(swapping("NEEDS_CONFIRM", { quoteDeadline: 1_799_999_000 })), play: heading("The price ran out") };
export const Proving: Story = { ...open(swapping("PROVING")), play: heading("Keep this open") };
export const NotConfirmed: Story = { ...open(swapping("UNANSWERED")), play: heading("Sent, not confirmed yet") };
export const Swapped: Story = { ...open(swapping("DONE")), play: heading("Swapped") };
export const TraderShort: Story = { ...open(swapping("FAILED", { error: { code: "TRADER_SHORT" } })), play: heading("The test trader can't cover this") };
export const SwitchedOff: Story = { ...open({ ...price, config: { ...price.config!, swap: { ...price.config!.swap, on: false } } }), play: heading("Swapping is off") };
export const Unread: Story = { ...open({ ...price, balances: price.balances.map((b) => ({ ...b, available: null, pending: null })) }), play: heading("Swap") };
export const OnPhone = phone(open());
