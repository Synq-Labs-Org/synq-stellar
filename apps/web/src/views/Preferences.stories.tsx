import type { Meta, StoryObj } from "@storybook/react-vite";
import { PREFERENCE_FIELDS } from "@sync-stellar/schemas";
import { expect, waitFor } from "storybook/test";
import { EVERYTHING, GROUP, never, ok, refused } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { Preferences } from "./Preferences.tsx";

const PATH = /\/preferences(\/[a-z]+)?$/;
const values: Record<string, unknown> = { objective: "INCOME", minLiquidBps: 5000, maxExitDays: 7, borrowingAllowed: false };
const record = (status: "CANDIDATE" | "CONFIRMED") => ({
  revision: 3, status, confirmedAt: status === "CONFIRMED" ? "2026-12-23T10:00:00.000Z" : null, extractor: { kind: "rule-based", name: "example" },
  preferences: Object.fromEntries(PREFERENCE_FIELDS.map((name) => [name, name in values
    ? { status: "set", value: values[name], unit: "x", sourceMessageIds: [] }
    : { status: "unresolved", reason: "NOT_STATED", unit: "x", sourceMessageIds: [] }])),
});
const world = (preference: object | null) => ({ replies: [ok(PATH, { preference })] });

const meta = {
  title: "Groups/Preferences",
  component: Preferences,
  args: { groupId: GROUP },
  parameters: { world: world(record("CANDIDATE")), docs: { description: { component: "A member's own limits, read from their messages and confirmed by them. Confirming signs nothing and moves nothing." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Preferences>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Confirmed: Story = { parameters: { world: world(record("CONFIRMED")) } };
export const NoneYet: Story = { parameters: { world: world(null) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(PATH, "INTERNAL", 500)] } } };
export const Confirm: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Confirm these preferences" }));
    await waitFor(() => expect(asked.filter((a) => a.method === "POST")).toHaveLength(1));
  },
};
