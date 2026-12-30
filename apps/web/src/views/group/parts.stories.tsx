import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { ADA, LONG_NAME } from "../../../.storybook/example.ts";
import { AmountRows, CoinAmount, Empty, Line, LineList, RingFace } from "./parts.tsx";
import { SectionTitle } from "./title.tsx";

const person = { userId: ADA, displayName: "Ada Example" };

const meta = {
  title: "Groups/Small pieces",
  component: CoinAmount,
  subcomponents: { AmountRows, RingFace, LineList, Line, Empty, SectionTitle },
  args: { coin: "USDC", atoms: "4800000000" },
  parameters: { docs: { description: { component: "Small pieces more than one tab of a group uses. Coins are never added together." } } },
} satisfies Meta<typeof CoinAmount>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Amount: Story = { args: { size: "l" } };
export const Nothing: Story = { args: { atoms: "0" } };
export const NotKnown: Story = { args: { atoms: null }, play: async ({ canvas }) => { await expect(canvas.getByText("Not known")).toBeVisible(); } };
export const Rows: Story = {
  render: () => <AmountRows rows={[["You put in", <CoinAmount key="a" coin="USDC" atoms="1000000000" />], ["Network fee", "Paid for you"], ["Contract", "C".repeat(56)]]} />,
};
export const Faces: Story = {
  render: () => <p><RingFace person={person} part={1n} whole={3n} /> <RingFace person={person} signed /> <RingFace person={person} dim /> Ada Example: a third, signed, not yet.</p>,
};
export const Lines: Story = {
  render: () => (
    <LineList label="Things">
      <Line icon="check" title="Signed" note="Yesterday" end="Done" />
      <Line icon="refresh" title={LONG_NAME} note={LONG_NAME} end="Waiting" />
    </LineList>
  ),
};
export const LineThatOpens: Story = {
  render: () => <LineList label="Things"><Line icon="check" title="Signed" open onToggle={() => {}}><p>What it was.</p></Line></LineList>,
};
export const Nobody: Story = { render: () => <Empty title="Nothing yet" line="What happens here is listed here."><a href="#/">Back to groups</a></Empty> };
export const Title: Story = { render: () => <SectionTitle title="Lisbon trip fund" lead="One line about it." /> };
