import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { json, never, refused } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import { business, signed, INVOICE, BUSINESS } from "../../../.storybook/invoices.ts";
import { asked, prompts, type Reply, type World } from "../../../.storybook/world.ts";
import { ASSET_IDS } from "../../lib/requests.ts";
import { IssueInvoice } from "./IssueInvoice.tsx";
import "../../styles/business.css";

const PAYLOAD = /\/signing-payload$/;
const good: Reply = [PAYLOAD, async () => { const made = await signed(); return json({ descriptor: made.descriptor, digest: made.digest }); }];
const altered: Reply = [PAYLOAD, async () => { const made = await signed({ atoms: "999000000" }); return json({ descriptor: made.descriptor, digest: made.digest }); }];
const world = (payload: Reply = good): World => ({ replies: [payload, refused(/\/v1\/account\/passkeys$/)] });
/** The draft the payload belongs to. */
const invoice = {
  id: INVOICE, businessId: BUSINESS, number: 42, revision: 1, replaces: null, title: "Logo design", details: "Two rounds of changes.\nFinal files in PNG and SVG.",
  expiresInSeconds: 604_800, assetId: ASSET_IDS.XLM, amountAtoms: "125000000", createdAt: "2026-12-23T08:55:00.000Z", issuedAt: null, expiresAt: null,
  status: "DRAFT" as const, descriptor: null, descriptorHash: null, reference: null, payments: [], openExceptions: 0, links: [], notice: null, bridgeLateUntil: null,
};

const meta = {
  title: "Business/IssueInvoice",
  component: IssueInvoice,
  args: { invoice, business: business(), onIssued: fn() },
  parameters: { world: world(), docs: { description: { component: "What issuing an invoice signs, recomputed in the browser before the passkey is asked. It blocks signing when anything differs. It moves no money." } } },
  decorators: [width(640)],
} satisfies Meta<typeof IssueInvoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const UnlocksApprovalAfterItsChecks: Story = {
  name: "Unlocks approval after its checks",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("button", { name: "Approve and issue with passkey" })).toBeEnabled()); },
};
export const Preparing: Story = { parameters: { world: world(never(PAYLOAD)) } };
export const PayloadRefused: Story = { parameters: { world: world(refused(PAYLOAD, "INTERNAL", 500)) } };
/** The server prepared another amount: the check blocks it and no passkey is asked. */
export const TheCheckRefuses: Story = {
  parameters: { world: world(altered) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("Signing is blocked.")).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Approve and issue with passkey" })).toBeDisabled();
    await expect(prompts).toHaveLength(0);
  },
};
export const PasskeyRefused: Story = {
  parameters: { world: { ...world(), passkey: "refused" } },
  play: async ({ args, canvas, userEvent }) => {
    const button = canvas.findByRole("button", { name: "Approve and issue with passkey" });
    await waitFor(async () => expect(await button).toBeEnabled());
    await userEvent.click(await button);
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out/)).toBeVisible());
    await expect(asked.some((a) => a.path.endsWith("/issue"))).toBe(false);
    await expect(args.onIssued).not.toHaveBeenCalled();
  },
};
export const Offline: Story = { parameters: { world: { ...world(), offline: true } } };
