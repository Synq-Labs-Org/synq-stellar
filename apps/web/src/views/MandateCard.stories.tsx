import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { mandate } from "../../test/helpers.ts";
import { page } from "../../.storybook/frames.tsx";
import { MandateCard } from "./Mandates.tsx";

const DEADLINE = 1_830_000_000_000;
const open = mandate(DEADLINE);
const before = { ...open, version: 2, params: { ...open.params, maxAction: "500000000", minLiquidBps: 3000 } };

const meta = {
  title: "Groups/MandateCard",
  component: MandateCard,
  args: { mandate: open, previous: null, now: DEADLINE - 3_600_000, onApprove: fn(), onPropose: fn(), onActivate: fn() },
  argTypes: { mandate: { control: "object" }, previous: { control: "object" } },
  parameters: { docs: { description: { component: "One version of a group's mandate with every term, and what changed from the last. Approving opens the signing review; nothing is signed here." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof MandateCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensTheApproval: Story = {
  name: "Opens the approval",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Review and approve" }));
    await expect(args.onApprove).toHaveBeenCalled();
  },
};
export const ChangedTerms: Story = { args: { previous: before } };
export const Draft: Story = { args: { mandate: mandate(DEADLINE, "DRAFT") } };
export const Approved: Story = { args: { mandate: mandate(DEADLINE, "APPROVED") } };
export const InForce: Story = { args: { mandate: mandate(DEADLINE, "ACTIVE") } };
export const Paused: Story = { args: { mandate: mandate(DEADLINE, "PAUSED") } };
export const DeadlinePassed: Story = { args: { now: DEADLINE + 1000 } };
