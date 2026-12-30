import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { VaultAddressWarning } from "./VaultAddressWarning.tsx";

const meta = {
  title: "UI/VaultAddressWarning",
  component: VaultAddressWarning,
  parameters: { docs: { description: { component:
    "Said wherever a group vault's own address can be read or copied: money sent straight to it is not counted and cannot be had back. Do not use it for a personal account's address." } } },
  args: { use: "Deposit" },
  argTypes: { use: { control: "inline-radio", options: ["Deposit", "Add money"] } },
} satisfies Meta<typeof VaultAddressWarning>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const TellsPeopleToUseDeposit: Story = {
  name: "Tells people to use Deposit",
  play: async ({ canvas }) => { await expect(canvas.getByText(/Do not send money straight to this address/)).toHaveTextContent("Use Deposit."); },
};
export const AddMoney: Story = { args: { use: "Add money" } };
