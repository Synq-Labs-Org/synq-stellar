import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PaymentRequestDto } from "@sync-stellar/schemas";
import { expect, waitFor } from "storybook/test";
import { uuid } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { peopleLive, resource } from "../../.storybook/people.ts";
import { paidBy, request } from "../../.storybook/requests.ts";
import { ApiFailure } from "../lib/api.ts";
import { OtherRequests } from "./Requests.tsx";

type Requests = { requests: PaymentRequestDto[] };
const list = [
  request({ id: uuid("1"), direction: "OUTGOING" }),
  request({ id: uuid("2"), state: "paid", payments: [paidBy()] }),
  request({ id: uuid("3"), direction: "OUTGOING", state: "expired" }),
];

const meta = {
  title: "Wallet and payments/OtherRequests",
  component: OtherRequests,
  parameters: { docs: { description: { component: "Requests you sent and every one that has ended, kept quiet below what happened. Those waiting for you are not here." } } },
  decorators: [width(520)],
  args: { people: peopleLive(), requests: resource<Requests>({ requests: list }) },
  argTypes: { people: { control: false }, requests: { control: false } },
} satisfies Meta<typeof OtherRequests>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsClosedRequests: Story = {
  name: "Shows closed requests",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("Requests you sent or closed (3)"));
    await waitFor(() => expect(canvas.getByRole("button", { name: /^Cancel request for/ })).toBeVisible());
  },
};
export const NothingThere: Story = { args: { requests: resource<Requests>({ requests: [] }) } };
export const Reading: Story = { args: { requests: resource<Requests>(null, { loading: true }) } };
export const NotRead: Story = { args: { requests: resource<Requests>(null, { error: new Error("no answer") }) } };
export const Unavailable: Story = { args: { requests: resource<Requests>(null, { error: new ApiFailure("CAPABILITY_UNAVAILABLE") }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
