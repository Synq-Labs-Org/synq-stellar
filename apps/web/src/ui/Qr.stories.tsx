import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { contract } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { Qr } from "./Qr.tsx";

const meta = {
  title: "UI/Qr",
  component: Qr,
  parameters: { docs: { description: { component:
    "An address as a QR code, drawn here, black on white so any camera reads it. The address is always written beside it; do not use it for a secret." } } },
  decorators: [width(260)],
  args: { value: contract("A"), label: "QR code of your address" },
} satisfies Meta<typeof Qr>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NamesTheCodeItShows: Story = {
  name: "Names the code it shows",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("img", { name: "QR code of your address" })).toBeVisible()); },
};
export const LongLink: Story = { args: { value: `https://example.test/#/invite/${"k".repeat(43)}`, label: "QR code of your invite link" } };
