import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { peopleLive } from "../../.storybook/people.ts";
import { request } from "../../.storybook/requests.ts";
import { RequestPage } from "./Requests.tsx";

const ONE = /\/payment-requests\/[^/]+$/;

const meta = {
  title: "Wallet and payments/RequestPage",
  component: RequestPage,
  parameters: { ...view({ replies: [ok(ONE, request())] }), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "One request for money on its own page. It is paid only when it reads Paid." } } },
  args: { id: uuid("b"), people: peopleLive() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof RequestPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OffersToPay: Story = {
  name: "Offers to pay",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("button", { name: "Pay" })).toBeVisible()); },
};
export const Reading: Story = { parameters: { world: { replies: [never(ONE)] } } };
export const NotRead: Story = {
  parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404)] } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("button", { name: "Try again" })).toBeVisible()); },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
