import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn, within } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { AgentStep, LEND } from "./agent.tsx";
import { GROUP } from "./stories.data.ts";
import "./start.css";

const POOL = "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW";
const meta = {
  title: "Groups/Getting started/What may the agent do",
  component: AgentStep,
  args: { groupId: GROUP, mode: "MIXED", choice: "nothing", lend: LEND, pools: [], onChoice: fn(), onLend: fn(), onContinue: fn() },
  parameters: { docs: { description: { component: "Nothing, lend a little, or every limit one by one. The rest of lending a little is filled in and said." } } },
  decorators: [width(460)],
  render: (args) => {
    const Held = () => {
      const [choice, setChoice] = useState(args.choice);
      const [lend, setLend] = useState(args.lend);
      return <div className="start-column"><AgentStep {...args} choice={choice} lend={lend} onChoice={setChoice} onLend={setLend} /></div>;
    };
    return <Held />;
  },
} satisfies Meta<typeof AgentStep>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Nothing: Story = {};
export const LendWithAKnownPool: Story = { args: { choice: "lend", pools: [{ address: POOL, name: "Blend lending pool" }] } };
export const LendWithNoPoolYet: Story = { args: { choice: "lend" } };
export const PastingAPool: Story = {
  args: { choice: "lend" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Add" }));
    const sheet = within(document.body);
    await userEvent.type(sheet.getByLabelText("Pool address"), "GABC");
    await expect(sheet.getByRole("button", { name: "Use this pool" })).toBeDisabled();
  },
};
export const LetMeSetIt: Story = { args: { choice: "custom" } };
export const XlmOnly: Story = { args: { mode: "XLM_ONLY" } };
