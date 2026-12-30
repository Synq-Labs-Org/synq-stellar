import type { Meta, StoryObj } from "@storybook/react-vite";
import data from "../../../.storybook/fixtures/from-chain.json" with { type: "json" };
import { width } from "../../../.storybook/frames.tsx";
import type { Kept } from "../../lib/fromChain.ts";
import { ChainWaiting } from "./ChainWaiting.tsx";

const kept = { v: 1, id: data.quote.id, atoms: "250000000", phase: "calls", at: data.now, quote: data.quote, calls: data.burn, from: null, approveHash: null, approved: false, burnHash: null } as unknown as Kept;

const meta = {
  title: "Wallet and payments/From another chain waiting",
  component: ChainWaiting,
  args: { current: { kind: "kept", kept, server: null }, onOpen: () => {} },
  decorators: [width(520)],
} satisfies Meta<typeof ChainWaiting>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NotKnownIfSent: Story = { args: { current: { kind: "kept", kept: { ...kept, phase: "sending" }, server: null } } };
export const OnItsWay: Story = { args: { current: { kind: "kept", kept: { ...kept, phase: "sent" }, server: null } } };
export const NotRead: Story = { args: { current: { kind: "unreadable" } } };
