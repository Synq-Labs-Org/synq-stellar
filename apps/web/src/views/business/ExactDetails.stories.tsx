import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { HASH } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import { ExactDetails } from "./parts.tsx";
import "../../styles/business.css";

const meta = {
  title: "Business/ExactDetails",
  component: ExactDetails,
  args: { open: false, children: <p>Digest to sign <code style={{ overflowWrap: "anywhere" }}>{HASH}</code></p> },
  argTypes: { children: { control: false } },
  parameters: { docs: { description: { component: "Addresses and hashes, closed until asked for; it opens itself when a check fails. Do not hide anything here that a person must read before signing." } } },
  decorators: [width(420)],
} satisfies Meta<typeof ExactDetails>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheExactSignedDetails: Story = {
  name: "Shows the exact signed details",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("Exact signed details"));
    await waitFor(() => expect(canvas.getByText("Digest to sign", { exact: false })).toBeVisible());
  },
};
export const Open: Story = { args: { open: true } };
