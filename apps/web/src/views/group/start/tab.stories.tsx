import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { Pill } from "../../../ui/components.tsx";
import { GroupPageContext, type GroupPageState } from "../context.ts";
import type { Tab } from "../../Group.tsx";
import { GROUP, sixteen } from "./stories.data.ts";
import { TabStart } from "./tab.tsx";
import "./start.css";

/** The mark, the figure and the title need only to know which tab they are on. */
const on = (tab: Tab) => ({ groupId: GROUP, tab, name: "Flat 4B", members: sixteen.slice(0, 4) }) as unknown as GroupPageState;
const meta = {
  title: "Groups/Getting started/On a tab",
  component: TabStart,
  args: { strip: false, mark: 0, phase: "gathering", coins: ["USDC", "XLM"], children: <Pill kind="pri">Set up the group</Pill> },
  parameters: { tab: "vault", docs: { description: { component: "What stands on a tab while the group is not open." } } },
  decorators: [
    (Story, { parameters }) => <GroupPageContext.Provider value={on(parameters.tab as Tab)}><Story /></GroupPageContext.Provider>,
    width(520),
  ],
} satisfies Meta<typeof TabStart>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Money: Story = {};
export const Decisions: Story = { parameters: { tab: "mandate" } };
export const Strategies: Story = { parameters: { tab: "strategies" } };
export const SixteenAroundTheRules: Story = {
  parameters: { tab: "mandate" },
  args: { faces: sixteen.map((m, i) => ({ userId: m.userId, name: m.displayName, signed: i < 9 })), count: "9 of 16 signed", mark: 1, phase: "signing", children: <Pill kind="pri">Sign</Pill> },
};
export const NotKnownAndReading: Story = { args: { mark: 1, phase: "no-rules", figures: [["USDC", null], ["XLM", undefined]] } };
export const VeryLarge: Story = { args: { mark: 2, phase: "empty", figures: [["USDC", "9223372036854775807"], ["XLM", "1"]] } };
export const AsAStrip: Story = { args: { strip: true } };
