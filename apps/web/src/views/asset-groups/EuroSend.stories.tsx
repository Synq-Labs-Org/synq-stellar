import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { view } from "../../../.storybook/frames.tsx";
import { accountSend, ASKED } from "../../../test/account-send-fixtures.ts";
import { ApiFailure } from "../../lib/api.ts";
import { EuroSend } from "./EuroSend.tsx";

const prepared = async () => accountSend();
const answered = (state: "CONFIRMED" | "FAILED" | "UNKNOWN" | "EXPIRED") => async () => accountSend({ state, approval: null });
const refusal = (code: string, field: string) => async () => { throw new ApiFailure(code, 409, null, field); };
const never = () => new Promise<never>(() => {});
const calls = (over: object = {}) => ({ prepare: prepared, approve: answered("CONFIRMED"), read: answered("UNKNOWN"), ...over });

const meta = {
  title: "Wallet and payments/Send euros",
  component: EuroSend,
  parameters: { ...view({ replies: [] }, 640), docs: { description: { component:
    "The last step of sending EURC from your own account: what will be signed, the passkey, and what became of it. Sync pays the fee." } } },
  args: { asked: ASKED, to: "Ravi Example", onBack: fn(), calls: calls() },
  argTypes: { calls: { control: false } },
} satisfies Meta<typeof EuroSend>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const press = async ({ canvas, userEvent }: Play) => {
  const button = await canvas.findByRole("button", { name: "Send with passkey" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};

export const Review: Story = {};
export const Preparing: Story = { args: { calls: calls({ prepare: never }) } };
export const NoEuroTrustLine: Story = {
  name: "Recipient cannot take EURC",
  args: { calls: calls({ prepare: refusal("RECIPIENT_CANNOT_RECEIVE", "TRUSTLINE") }) },
  play: async ({ canvas }) => expect(await canvas.findByRole("alert")).toHaveTextContent("does not take EURC yet"),
};
export const NotEnough: Story = { args: { calls: calls({ prepare: refusal("NOT_ENOUGH_FUNDS", "EURC") }) } };
export const WaitingForThePasskey: Story = { args: { calls: calls({ approve: never }) }, play: press };
export const Sent: Story = {
  play: async (play) => {
    await press(play);
    await expect(await play.canvas.findByRole("heading", { name: "Sent" })).toBeVisible();
  },
};
export const DidNotGoThrough: Story = { args: { calls: calls({ approve: answered("FAILED") }) }, play: press };
export const NotKnownYet: Story = {
  name: "We don't know yet",
  args: { calls: calls({ approve: refusal("INTERNAL", "") }) },
  play: async (play) => {
    await press(play);
    await expect(await play.canvas.findByRole("heading", { name: "We don't know yet" })).toBeVisible();
    await expect(play.canvas.queryByRole("button", { name: "Send with passkey" })).toBeNull();
  },
};
export const OldDataToWake: Story = {
  name: "Old data had to be woken",
  args: { calls: calls({ approve: refusal("RESTORE_NEEDED", "") }) },
  play: async (play) => {
    await press(play);
    await expect(await play.canvas.findByText(/Old data had to be woken first/)).toBeVisible();
  },
};
