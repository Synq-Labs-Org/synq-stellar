import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { EVERYTHING, json, never, refused } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { business, LONG_BUSINESS } from "../../../.storybook/invoices.ts";
import { asked, type World } from "../../../.storybook/world.ts";
import { Businesses } from "./Businesses.tsx";

const LIST = /\/v1\/businesses$/;
const world = (businesses: object[]): World => ({ replies: [[LIST, ({ method }) => json(method === "POST" ? business() : { businesses })]] });

const meta = {
  title: "Business/Businesses",
  component: Businesses,
  parameters: { ...view(world([business()]), 800), docs: { description: { component: "The businesses a member has a role in, and where a new one is made. Making one moves no money and verifies nobody." } } },
  decorators: [page("business")],
} satisfies Meta<typeof Businesses>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const None: Story = { parameters: { world: world([]) } };
export const Several: Story = { parameters: { world: world([business(), business({ id: "44444444-4444-4444-8444-444444444444", name: LONG_BUSINESS, roles: ["VIEWER"], receiving: null })]) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(LIST, "INTERNAL", 500)] } } };
export const Offline: Story = { parameters: { world: { ...world([]), offline: true } } };
export const Create: Story = {
  parameters: { world: world([]) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText("Business name"), "Ada Studio{Enter}");
    await waitFor(() => expect(asked.filter((a) => a.method === "POST")).toHaveLength(1));
    await expect(asked.find((a) => a.method === "POST")!.key).toBeTruthy();
  },
};
