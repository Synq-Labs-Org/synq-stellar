import type { Meta, StoryObj } from "@storybook/react-vite";
import { Lock, Pearl } from "./Pearl.tsx";

const meta = {
  title: "Sync/Pearl",
  component: Pearl,
  subcomponents: { Lock },
  parameters: { docs: { description: { component: "Sync's mark. Always beside the written name, so it says nothing to a screen reader." } } },
} satisfies Meta<typeof Pearl>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Working: Story = { args: { working: true } };
export const Dim: Story = { args: { dim: true } };
export const OnlyYou: Story = { render: () => <Lock size={24} /> };
