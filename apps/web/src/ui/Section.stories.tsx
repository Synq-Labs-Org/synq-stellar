import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { Pill, Section } from "./components.tsx";

const meta = {
  title: "UI/Section",
  component: Section,
  parameters: { docs: { description: { component:
    "A titled part of a page. `card` is for one thing that is one object, never a card inside a card; `proposed` (dashed) is only for what is not real yet." } } },
  args: { title: "Vault", card: false, proposed: false, children: <p>Rows with hairlines between them.</p> },
  argTypes: { children: { control: false }, actions: { control: false } },
} satisfies Meta<typeof Section>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsARegionWithItsTitle: Story = {
  name: "Is a region with its title",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("region", { name: "Vault" })).toBeVisible()); },
};
export const Card: Story = { args: { card: true, title: "Withdraw" } };
export const Proposed: Story = { args: { proposed: true, title: "Proposed move", children: <p>Not done yet.</p> } };
export const WithActions: Story = { args: { actions: <Pill kind="sur">Refresh</Pill> } };
