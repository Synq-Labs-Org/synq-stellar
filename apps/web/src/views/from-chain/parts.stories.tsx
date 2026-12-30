import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../.storybook/frames.tsx";
import { Amount, ChainList, Steps, Waiting } from "./parts.tsx";
import "../../styles/from-chain.css";

const meta = {
  title: "Wallet and payments/Between chains, pieces",
  component: Steps,
  subcomponents: { Amount, ChainList, Waiting },
  args: {
    stages: [
      { label: "Approved in your wallet", state: "done" }, { label: "Sent from Base", state: "done" },
      { label: "Circle confirms", state: "now", note: "Usually 16 min" }, { label: "In your account", state: "todo" },
    ],
  },
  decorators: [width(390)],
} satisfies Meta<typeof Steps>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OnItsWay: Story = {};
export const Late: Story = { args: { stages: [{ label: "Sent from Base", state: "done" }, { label: "Circle confirms", state: "late", note: "Taking longer than usual" }, { label: "In your account", state: "todo" }] } };
export const Stopped: Story = { args: { stages: [{ label: "Arrived", state: "done" }, { label: "It couldn't join", state: "stopped", note: "25 USDC is in your own account" }] } };
export const Glass: Story = { render: () => <Amount atoms="250000000" /> };
export const GlassNotKnown: Story = { render: () => <Amount atoms={null} /> };
export const Chains: Story = {
  render: () => <ChainList title="From which chain?" action="Continue" picked={6} onPick={() => {}} onGo={() => {}}
    chains={[{ domain: 6, says: "Usually 16 min" }, { domain: 0, says: "Usually 16 min" }, { domain: 3, says: "Usually 21 min" }, { domain: 2, says: "Usually 26 min" }, { domain: 26, says: "Usually 1 min" }]} />,
};
export const Asking: Story = { render: () => <Waiting says="Confirm in your wallet." button="Waiting for your wallet" /> };
