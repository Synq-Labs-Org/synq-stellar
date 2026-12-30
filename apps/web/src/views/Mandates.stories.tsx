import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { mandate } from "../../test/helpers.ts";
import { EVERYTHING, GROUP, json, never, refused } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { asked, type World } from "../../.storybook/world.ts";
import { Mandates } from "./Mandates.tsx";

const DEADLINE = 1_830_000_000_000;
const world = (mandates: object[]): World => ({ replies: [
  // One address for reading the versions and for compiling a new one.
  [/\/mandates$/, ({ method }) => json(method === "POST"
    ? { outcome: "CONFLICTS", conflicts: [{ type: "UNRESOLVED_FIELD", field: "minLiquidBps", members: ["11111111-1111-4111-8111-111111111111"] }] }
    : { mandates })],
  refused(EVERYTHING),
] });

const meta = {
  title: "Groups/Mandates",
  component: Mandates,
  args: { groupId: GROUP, names: () => "Ada Example", revision: "1", revoked: [], canDeploy: false },
  argTypes: { names: { control: false } },
  parameters: { world: world([mandate(DEADLINE)]), docs: { description: { component: "A group's rules: every version, the stop controls and making a new one. Compiling executes nothing." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Mandates>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const None: Story = { parameters: { world: world([]) } };
export const InForce: Story = { parameters: { world: world([mandate(DEADLINE, "ACTIVE")]) } };
export const Paused: Story = { parameters: { world: world([mandate(DEADLINE, "PAUSED")]) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const CompileFindsConflicts: Story = {
  parameters: { world: world([]) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Compile from confirmed preferences" }));
    await waitFor(() => expect(asked.some((a) => a.method === "POST")).toBe(true));
    await waitFor(async () => expect(await canvas.findByText("No mandate was made. These need to be settled first.")).toBeVisible());
  },
};
