import type { Meta, StoryObj } from "@storybook/react-vite";
import { contract } from "../../../.storybook/example.ts";
import { RECIPIENT } from "../../../.storybook/invoices.ts";
import { width } from "../../../.storybook/frames.tsx";
import { FullAddress } from "./parts.tsx";
import "../../styles/business.css";

const meta = {
  title: "Business/FullAddress",
  component: FullAddress,
  args: { address: RECIPIENT },
  parameters: { docs: { description: { component: "A whole address, never shortened. Use it where the address decides where money goes." } } },
  decorators: [width(360)],
} satisfies Meta<typeof FullAddress>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Contract: Story = { args: { address: contract("A") } };
