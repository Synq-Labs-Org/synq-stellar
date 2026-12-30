import type { Meta, StoryObj } from "@storybook/react-vite";
import { view } from "../../.storybook/frames.tsx";
import { Frame } from "./SetUpPayments.tsx";

const meta = {
  title: "Sign-in and account/SetUpFrame",
  component: Frame,
  args: { step: "create", orb: true, fill: 0, children: <><h1>Create your wallet</h1><p className="wo-sub">Opens with Touch ID, Face ID or your device lock.</p></> },
  argTypes: { fill: { control: { type: "range", min: 0, max: 1, step: 0.01 } }, children: { control: false }, corner: { control: false } },
  parameters: { ...view({}, 700), docs: { description: { component: "The bare page of the wallet set-up screens: the word mark, the orb that fills with light and one column. Do not use it for pages inside the app's shell." } } },
} satisfies Meta<typeof Frame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const HalfFilled: Story = { args: { step: "making", fill: 0.5 } };
export const Full: Story = { args: { step: "ready", fill: 1 } };
export const WithACorner: Story = { args: { corner: <a className="link" href="#/">Later</a> } };
export const WithoutTheOrb: Story = { args: { orb: false } };
