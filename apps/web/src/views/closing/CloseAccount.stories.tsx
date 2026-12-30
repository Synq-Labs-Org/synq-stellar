import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, waitFor } from "storybook/test";
import { lost, never, ok, refused } from "../../../.storybook/example.ts";
import { view, width } from "../../../.storybook/frames.tsx";
import { json } from "../../../test/helpers.ts";
import type { Asked } from "../../../.storybook/world.ts";
import { CloseAccount } from "./CloseAccount.tsx";
import * as made from "./made-up.ts";

const STATUS = /\/v1\/me\/closing$/;
const meta = {
  title: "Closing/Close account",
  component: CloseAccount,
  parameters: { ...view({ replies: [ok(STATUS, made.OPEN)] }), docs: { description: { component: "The foot of the security page: close the account, or keep it while the week runs." } } },
  decorators: [width(520)],
} satisfies Meta<typeof CloseAccount>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(STATUS)] } } };
export const NotKnown: Story = { parameters: { world: { replies: [refused(STATUS, "INTERNAL", 500)] } } };
export const SwitchedOff: Story = { parameters: { world: { replies: [ok(STATUS, made.OFF)] } } };
export const Waiting: Story = { parameters: { world: { replies: [ok(STATUS, made.WAITING)] } } };
export const ClosedNothingLastTime: Story = { parameters: { world: { replies: [ok(STATUS, { ...made.OPEN, refused: true })] } } };
export const Offline: Story = { parameters: { world: { offline: true, replies: [ok(STATUS, made.WAITING)] } } };
const answering = (after: (asked: Asked) => Response | Promise<Response>) => ({ world: { replies: [[STATUS, (asked: Asked) => (asked.method === "GET" ? json(made.WAITING) : after(asked))] as const] } });
const press: NonNullable<Story["play"]> = async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "Keep my account" })); };
export const Kept: Story = {
  parameters: answering(() => json(made.OPEN)),
  play: async (context) => { await press(context); await waitFor(() => expect(context.canvas.getByText("Your account stays open.")).toBeVisible()); },
};
export const KeepingAnswerLost: Story = {
  parameters: { world: { replies: [[STATUS, (asked: Asked) => (asked.method === "GET" ? json(made.WAITING) : Promise.reject(new TypeError("Failed to fetch")))]] } },
  play: async (context) => { await press(context); await waitFor(() => expect(context.canvas.getByRole("alert")).toHaveTextContent("could not tell")); },
};
export const KeepingRefused: Story = {
  parameters: { world: { replies: [[STATUS, (asked: Asked) => (asked.method === "GET" ? json(made.WAITING) : json({ error: { code: "RATE_LIMITED", message: "", requestId: "r" } }, 429))]] } },
  play: press,
};
export const Asking: Story = {
  parameters: { world: { replies: [ok(STATUS, made.OPEN), ok(/\/closing\/check$/, made.EMPTY)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Close my account" }));
    await expect(await screen.findByRole("button", { name: "Approve with passkey" })).toBeDisabled();
  },
};
export const Unreachable: Story = { parameters: { world: { replies: [lost(STATUS)] } } };
