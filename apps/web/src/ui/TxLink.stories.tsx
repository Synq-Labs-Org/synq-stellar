import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { TX } from "../../.storybook/example.ts";
import { TxLink } from "./components.tsx";

const meta = {
  title: "UI/TxLink",
  component: TxLink,
  parameters: { docs: { description: { component:
    "A Stellar transaction hash as a link to the testnet explorer. Do not use it for another chain's hash or a made-up one: what is not a Stellar hash is shown as text." } } },
  args: { hash: TX, label: "Transaction" },
} satisfies Meta<typeof TxLink>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensTheExplorerSafely: Story = {
  name: "Opens the explorer safely",
  play: async ({ canvas }) => {
    const link = canvas.getByRole("link");
    await expect(link).toHaveAttribute("href", `https://stellar.expert/explorer/testnet/tx/${TX}`);
    await expect(link).toHaveAttribute("rel", "noreferrer noopener");
  },
};
export const NotAStellarHash: Story = {
  args: { hash: `0x${"ab".repeat(32)}` },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("link")).toBeNull(); },
};
