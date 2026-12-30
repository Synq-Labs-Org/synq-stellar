import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { Unsent } from "./Conversation.tsx";

const meta = {
  title: "UI/Unsent",
  component: Unsent,
  parameters: { docs: { description: { component:
    "Messages the server has not confirmed yet, at the end of a chat. Retry uses the same key, so a message cannot be posted twice." } } },
  decorators: [(Story) => <ul className="messages"><Story /></ul>],
  args: { outbox: [{ key: "a", text: "Yours is in.", error: null }], onRetry: fn() },
} satisfies Meta<typeof Unsent>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysAMessageIsBeingSent: Story = {
  name: "Says a message is being sent",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Sending…")).toBeVisible()); },
};
export const NotConfirmed: Story = {
  args: { outbox: [{ key: "a", text: "Yours is in.", error: "No answer from the server." }] },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }));
    await expect(args.onRetry).toHaveBeenCalledWith(args.outbox[0]);
  },
};
export const NothingWaiting: Story = { args: { outbox: [] } };
