import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { Notice } from "./components.tsx";

const meta = {
  title: "UI/Notice",
  component: Notice,
  parameters: { docs: { description: { component:
    "Something a person must know, said in words. Use `error` only for what is wrong now (it is announced at once); do not use a notice for help text under a field." } } },
  args: { tone: "info", children: "Your permission is saved. Nothing has moved yet." },
  argTypes: { tone: { control: "inline-radio", options: ["info", "warn", "error"] }, children: { control: "text" } },
} satisfies Meta<typeof Notice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsReadOutAsAStatus: Story = {
  name: "Is read out as a status",
  play: async ({ canvas }) => { await expect(canvas.getByRole("status")).toHaveTextContent("Nothing has moved yet"); },
};
export const Warning: Story = { args: { tone: "warn", children: "You are offline. Nothing can be approved until the connection is back." } };
export const Error: Story = {
  args: { tone: "error", children: "Signing is blocked." },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("alert")).toBeVisible()); },
};
