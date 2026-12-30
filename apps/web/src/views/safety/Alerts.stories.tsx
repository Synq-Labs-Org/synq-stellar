import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { page } from "../../../.storybook/frames.tsx";
import { AlertsView } from "./AlertsPage.tsx";

const preferences = { money: true, votes: true, goals: true, messages: false };
const meta = {
  title: "Safety/Alerts",
  component: AlertsView,
  args: { state: "off", preferences, busy: false, note: null, onTurnOn: fn(), onToggle: fn(), onTest: fn(), onCheck: fn() },
  decorators: [page("account")],
} satisfies Meta<typeof AlertsView>;

export default meta;
type Story = StoryObj<typeof meta>;
const says = (text: string): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(canvas.getByText(text, { exact: false })).toBeVisible(); };

export const Off: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await expect(canvas.getAllByRole("switch").every((s) => (s as HTMLInputElement).disabled)).toBe(true);
    await userEvent.click(canvas.getByRole("button", { name: "Turn on alerts" }));
    await expect(args.onTurnOn).toHaveBeenCalledTimes(1);
  },
};
export const Reading: Story = { args: { state: "loading" }, play: says("Reading") };
export const Asking: Story = { args: { state: "asking" }, play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Waiting for your answer" })).toBeDisabled(); } };
export const On: Story = {
  args: { state: "on" },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("switch", { name: /Messages/ }));
    await expect(args.onToggle).toHaveBeenCalledWith({ ...preferences, messages: true });
  },
};
export const TestSent: Story = { args: { state: "on", note: "tested" }, play: says("Sent.") };
export const Blocked: Story = { args: { state: "blocked" }, play: says("Alerts are blocked.") };
export const Failed: Story = { args: { note: "failed" }, play: says("Nothing changed.") };
export const Unsupported: Story = { args: { state: "unsupported" }, play: says("cannot show alerts") };
export const NotOnThisServer: Story = { args: { state: "unavailable" }, play: says("does not send alerts") };
