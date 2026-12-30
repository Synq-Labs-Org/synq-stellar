import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { EVERYTHING, json, never, ok, refused } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { business, BUSINESS, draft, signed } from "../../../.storybook/invoices.ts";
import { asked, type World } from "../../../.storybook/world.ts";
import { NewInvoice } from "./NewInvoice.tsx";

const ONE = /\/v1\/businesses\/[^/]+$/;
const world = (of = business()): World => ({ replies: [
  ok(ONE, of),
  [/\/invoices$/, async () => json(await draft({}, { details: null }))],
  [/\/signing-payload$/, async () => { const made = await signed({ details: null }); return json({ descriptor: made.descriptor, digest: made.digest }); }],
] });

const meta = {
  title: "Business/NewInvoice",
  component: NewInvoice,
  args: { businessId: BUSINESS },
  parameters: { ...view(world(), 1000), docs: { description: { component: "A draft invoice, then exactly what issuing it will sign. It moves no money; only billing editors can use it." } } },
  decorators: [page("business")],
} satisfies Meta<typeof NewInvoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NotABillingEditor: Story = { parameters: { world: world(business({ roles: ["VIEWER"] })) } };
export const NoReceivingAddress: Story = { parameters: { world: world(business({ receiving: null })) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const Refused: Story = { parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404)] } } };
export const Incomplete: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByLabelText("Title"), "{Enter}");
    await expect(asked.some((a) => a.method === "POST")).toBe(false);
  },
};
