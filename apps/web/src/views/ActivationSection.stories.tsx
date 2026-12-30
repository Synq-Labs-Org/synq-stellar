import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ActivationQuote } from "@sync-stellar/schemas";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { ActivationSection } from "./Wallet.tsx";

const ACTIVATE = /\/me\/activation$/;
const granted: ActivationQuote = { status: "GRANTED", grant: { source: "INVITER", maxFeeStroops: "3000000", expiresAt: "2099-01-01T00:00:00.000Z" }, payWithFirstPayment: false };
const answer = (status: "PENDING" | "UNKNOWN" | "FAILED") => ({ status, address: null, txHash: null });

const meta = {
  title: "Wallet and payments/ActivationSection",
  component: ActivationSection,
  parameters: { world: { replies: [ok(ACTIVATE, answer("PENDING"))] }, docs: { description: { component:
    "Creating the member's account on chain: what it costs and who pays, before anything is spent. It is not shown once the account exists." } } },
  decorators: [width(520)],
  args: { quote: granted, onChanged: fn() },
} satisfies Meta<typeof ActivationSection>;

export default meta;
type Story = StoryObj<typeof meta>;

const create: Story["play"] = async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Create my account" })); };

export const Default: Story = {};
export const CreatesTheAccountOnce: Story = {
  name: "Creates the account once",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Create my account" }));
    await waitFor(() => expect(args.onChanged).toHaveBeenCalled());
    await waitFor(() => expect(canvas.getByText(/It is being created/)).toBeVisible());
    await expect(asked.filter((a) => ACTIVATE.test(a.path))).toHaveLength(1);
  },
};
export const OutcomeNotKnown: Story = {
  parameters: { world: { replies: [ok(ACTIVATE, answer("UNKNOWN"))] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Create my account" }));
    await waitFor(async () => expect(await canvas.findByText(/Its outcome is not known yet/)).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Check on it" })).toBeEnabled();
  },
};
export const OneButtonChecksWhileBeingCreated: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Create my account" }));
    await waitFor(() => expect(canvas.getByText(/It is being created/)).toBeVisible());
    const [check, ...more] = canvas.getAllByRole("button");
    await expect(more).toHaveLength(0);
    await expect(check).toHaveAccessibleName("Check on it");
    await userEvent.click(check!);
    await waitFor(() => expect(asked.filter((a) => ACTIVATE.test(a.path))).toHaveLength(2));
  },
};
export const CouldNotBeCreated: Story = { parameters: { world: { replies: [ok(ACTIVATE, answer("FAILED"))] } }, play: create };
export const Asking: Story = { parameters: { world: { replies: [never(ACTIVATE)] } }, play: create };
export const Refused: Story = {
  parameters: { world: { replies: [refused(ACTIVATE, "RATE_LIMITED", 429)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Create my account" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const PaidWithFirstPayment: Story = { args: { quote: { status: "NEEDS_PAYER", grant: null, payWithFirstPayment: true } } };
export const NotAvailable: Story = { args: { quote: { status: "UNAVAILABLE", grant: null, payWithFirstPayment: false } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
