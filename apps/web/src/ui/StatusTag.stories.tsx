import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { STATUS_LABEL, type Status } from "../lib/status.ts";
import { Ring, StatusTag } from "./components.tsx";

const ALL = Object.keys(STATUS_LABEL) as Status[];

const meta = {
  title: "UI/StatusTag",
  component: StatusTag,
  subcomponents: { Ring },
  parameters: { docs: { description: { component:
    "The state of something that moves money, told by a shape and a word as well as a colour. Only Confirmed means done; never use it for a setting or a count. `Ring` is its mark alone, only where the word stands beside it." } } },
  args: { status: "pending" },
  argTypes: { status: { control: "inline-radio", options: ALL } },
} satisfies Meta<typeof StatusTag>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const EveryState: Story = {
  render: () => <div className="row">{ALL.map((s) => <StatusTag key={s} status={s} />)}</div>,
  play: async ({ canvas }) => { for (const s of ALL) await waitFor(() => expect(canvas.getByText(STATUS_LABEL[s])).toBeVisible()); },
};
export const OwnWords: Story = { args: { status: "unknown", label: "May still go through" } };
export const Marks: Story = {
  render: () => <div className="row">{ALL.map((s) => <Ring key={s} status={s} />)}</div>,
  play: async ({ canvasElement }) => {
    const marks = canvasElement.querySelectorAll("svg");
    await expect(marks).toHaveLength(ALL.length);
    for (const mark of marks) await expect(mark).toHaveAttribute("aria-hidden", "true");
  },
};
