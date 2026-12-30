import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { Faces } from "./faces.tsx";
import { LONG_NAME, sixteen } from "./stories.data.ts";
import "./start.css";

const meta = {
  title: "Groups/Getting started/Faces",
  component: Faces,
  args: { label: "Founders", people: [{ userId: sixteen[0]!.userId, name: "You", note: "Made it" }, { userId: sixteen[2]!.userId, name: "Ravi Example" }] },
  parameters: { docs: { description: { component: "People as faces, with what their ring shows written under each." } } },
  decorators: [width(520)],
} satisfies Meta<typeof Faces>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Founders: Story = {};
export const Signatures: Story = { args: { label: "Who has signed", people: [
  { userId: sixteen[0]!.userId, name: "You", signed: true, note: "Signed" }, { userId: sixteen[2]!.userId, name: "Ravi Example", signed: false, note: "Not yet" },
] } };
export const InvitedAndNoWallet: Story = { args: { people: [
  { userId: sixteen[0]!.userId, name: "You", note: "No wallet yet", amber: true }, { userId: sixteen[2]!.userId, name: "Noor Example", note: "Invited", dim: true },
] } };
export const SixteenWithALongName: Story = { args: { people: sixteen.map((m, i) => ({ userId: m.userId, name: i === 1 ? LONG_NAME : m.displayName })) } };
