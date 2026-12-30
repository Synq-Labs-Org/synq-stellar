import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { SlimHeader } from "./Shell.tsx";

const meta = {
  title: "UI/SlimHeader",
  component: SlimHeader,
  parameters: { layout: "fullscreen", docs: { description: { component:
    "A phone's header on a page that is neither the list of chats nor a group: the way back, the name and Testnet. Desktop has the sidebar instead." } } },
  globals: { viewport: { value: "phone", isRotated: false } },
  args: { route: { view: "wallet", page: "home", id: null } },
} satisfies Meta<typeof SlimHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const GoesBackToTheChats: Story = {
  name: "Goes back to the chats",
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Back" })).toHaveAttribute("href", "#/"); },
};
export const BackToTheWallet: Story = {
  args: { route: { view: "wallet", page: "send", id: null } },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("link", { name: "Back to Wallet" })).toBeVisible()); },
};
export const BackToAccount: Story = { args: { route: { view: "security" } } };
export const NoWayBack: Story = { args: { route: { view: "invoice", invoiceId: "22222222-2222-4222-8222-222222222222" } } };
