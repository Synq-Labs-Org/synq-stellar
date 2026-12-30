import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { HASH, ok, refused } from "../../.storybook/example.ts";
import { peopleLive } from "../../.storybook/people.ts";
import { HUGE, request } from "../../.storybook/requests.ts";
import { asked } from "../../.storybook/world.ts";
import { RequestRow } from "./RequestCards.tsx";

const PAY = /\/pay$/;

const meta = {
  title: "Wallet and payments/RequestRow",
  component: RequestRow,
  parameters: { world: { replies: [ok(/\/decline$/, request({ state: "declined" }))] }, docs: { description: { component:
    "A request waiting for you, on one line in a list. Pay goes to the review from your own account; another wallet or fee limit is chosen on the request's page." } } },
  decorators: [(Story) => <ul><Story /></ul>],
  args: { request: request(), people: peopleLive(), onChange: fn() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof RequestRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const DeclinesAfterAskingOnce: Story = {
  name: "Declines after asking once",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Decline the request/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(args.onChange).toHaveBeenCalled());
  },
};
/** A lost answer is not a new payment: pressing again sends the same key. */
export const PayRepeatsTheSameKey: Story = {
  parameters: { world: { replies: [[PAY, () => Promise.reject(new TypeError("Failed to fetch"))]] } },
  play: async ({ canvas, userEvent }) => {
    const pay = canvas.getByRole("button", { name: /^Pay 42.5 USDC/ });
    await userEvent.click(pay);
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
    await userEvent.click(pay);
    await waitFor(() => expect(asked.filter((a) => PAY.test(a.path))).toHaveLength(2));
    const [first, second] = asked.filter((a) => PAY.test(a.path));
    await expect(second!.key).toBe(first!.key);
    await expect(second!.body).toEqual(first!.body);
  },
};
export const PayRefused: Story = {
  parameters: { world: { replies: [refused(PAY, "RECIPIENT_NOT_ACTIVATED", 409)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Pay 42.5 USDC/ }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const BeingPaid: Story = { args: { request: request({ state: "paying", intentId: HASH }) } };
export const NoNote: Story = { args: { request: request({ note: null }) } };
export const LargestAmount: Story = { args: { request: request({ amountAtoms: HUGE, note: "w".repeat(140) }) } };
export const Offline: Story = { parameters: { world: { offline: true } } };
export const Phone: Story = { ...LargestAmount, globals: { viewport: { value: "phone", isRotated: false } } };
