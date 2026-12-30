import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { peopleLive } from "../../.storybook/people.ts";
import { HUGE, receipt } from "../../.storybook/requests.ts";
import { ReceiptPage } from "./Requests.tsx";

const ONE = /\/v1\/receipts\/[^/]+$/;
const of = (over: Parameters<typeof receipt>[0] = {}) => ({ replies: [ok(ONE, receipt(over))] });

const meta = {
  title: "Wallet and payments/ReceiptPage",
  component: ReceiptPage,
  parameters: { ...view(of(), 760), docs: { story: { inline: false, iframeHeight: 760 }, description: { component: "What the ledger shows of one transfer that happened." } } },
  args: { id: uuid("c"), people: peopleLive() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof ReceiptPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsWhatWasSent: Story = {
  name: "Shows what was sent",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("You sent")).toBeVisible()); },
};
export const Received: Story = { parameters: { world: of({ direction: "RECEIVED", fee: null, requestId: null }) } };
export const LargestAmount: Story = { parameters: { world: of({ amountAtoms: HUGE, personId: null }) } };
export const Reading: Story = { parameters: { world: { replies: [never(ONE)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404)] } } };
export const Phone: Story = { ...LargestAmount, globals: { viewport: { value: "phone", isRotated: false } } };
