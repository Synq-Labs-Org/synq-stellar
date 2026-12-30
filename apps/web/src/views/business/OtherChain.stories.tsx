import type { Meta, StoryObj } from "@storybook/react-vite";
import type { CheckoutDto } from "@sync-stellar/invoices/wire";
import { expect, fn, waitFor } from "storybook/test";
import { refused } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import { checkout, RECIPIENT, TOKEN, type Terms } from "../../../.storybook/invoices.ts";
import { asked } from "../../../.storybook/world.ts";
import { SOURCE } from "../../lib/invoiceArrivals.ts";
import { OtherChain } from "./OtherChain.tsx";
import "../../styles/business.css";

const offer = { sourceDomain: SOURCE.domain, sourceName: "Arc testnet", sourceToken: SOURCE.usdc, minutes: 20, maxHours: 24 };
/** The signed checkout is made when the story is drawn, so it is loaded rather than written as a control. */
const made = (over: Partial<CheckoutDto> = {}, terms: Terms = { asset: "USDC" }) => [async () => ({ checkout: await checkout({ arrivals: offer, ...over }, terms) })];

const meta = {
  title: "Business/OtherChain",
  component: OtherChain,
  args: { checkout: null as unknown as CheckoutDto, token: TOKEN, member: false, onUnderway: fn(), onRefused: fn(async () => {}) },
  argTypes: { checkout: { control: false } },
  render: (args, { loaded }) => <OtherChain {...args} checkout={(loaded as { checkout: CheckoutDto }).checkout} />,
  loaders: made(),
  parameters: { world: { replies: [refused(/\/latest$/, "RESOURCE_NOT_FOUND", 404), refused(/\/v1\/me\/balances$/)] },
    docs: { description: { component: "Paying a USDC invoice with USDC from another chain, using the payer's own wallet there. It draws nothing when no such transfer is offered." } } },
  decorators: [width(640)],
} satisfies Meta<typeof OtherChain>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Member: Story = { args: { member: true } };
export const NotOffered: Story = { loaders: made({ arrivals: null }) };
export const XlmInvoice: Story = { loaders: made({}, { asset: "XLM" }) };
export const AnotherSourceChain: Story = { loaders: made({ arrivals: { ...offer, sourceDomain: 1 } }) };
export const Offline: Story = { parameters: { world: { offline: true } } };
export const BadReturnAddress: Story = {
  play: async ({ canvas, userEvent }) => {
    const field = await canvas.findByLabelText("Your Stellar address for money that comes back");
    await userEvent.type(field, "GABC");
    await waitFor(() => expect(canvas.getByText(/not a Stellar account address/)).toBeVisible());
    await expect(canvas.getByRole("button", { name: "See what it would do" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, RECIPIENT);
    await expect(asked.some((a) => a.path.includes("quote"))).toBe(false);
  },
};
