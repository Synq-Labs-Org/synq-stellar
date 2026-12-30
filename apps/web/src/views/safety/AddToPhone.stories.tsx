import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { installPrompt, phone } from "../../../.storybook/device.ts";
import { width } from "../../../.storybook/frames.tsx";
import { InstallSheet } from "./InstallSheet.tsx";
import { SafetyActions } from "./SafetyActions.tsx";

/** The account page's two quiet entries, and the sheet for adding Sync to a phone, on each kind of phone and browser. */
const meta = {
  title: "Safety/On this phone",
  component: SafetyActions,
  subcomponents: { InstallSheet },
  parameters: { layout: "fullscreen" },
  decorators: [width(420)],
  beforeEach: () => phone("chrome"),
} satisfies Meta<typeof SafetyActions>;

export default meta;
type Story = StoryObj<typeof meta>;

const onlyAlerts: NonNullable<Story["play"]> = async ({ canvas }) => {
  await expect(canvas.getByRole("link", { name: "Alerts" })).toHaveAttribute("href", "#/alerts");
  await expect(canvas.queryByRole("button", { name: "Add to your phone" })).toBeNull();
};
const opened: NonNullable<Story["play"]> = async ({ canvas, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Add to your phone" }));
  await screen.findByRole("dialog");
};

export const Default: Story = {};
export const AddedOnAndroid: Story = {
  name: "Added on Android",
  play: async (context) => {
    await opened(context);
    await context.userEvent.click(screen.getByRole("button", { name: "Add to phone" }));
    await expect(installPrompt).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Sync is on your phone"));
    await expect(screen.getByRole("link", { name: "Choose alerts" })).toHaveFocus();
  },
};
export const SaidNoToTheBrowser: Story = {
  beforeEach: () => phone("chrome", "dismissed"),
  play: async (context) => {
    await opened(context);
    await context.userEvent.click(screen.getByRole("button", { name: "Add to phone" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(installPrompt).toHaveBeenCalledTimes(1);
  },
};
const twoTaps: NonNullable<Story["play"]> = async (context) => {
  await opened(context);
  await expect(screen.getByRole("dialog")).toHaveTextContent("Tap Add to Home Screen");
  await context.userEvent.click(screen.getByRole("button", { name: "Done" }));
  await expect(screen.queryByRole("dialog")).toBeNull();
};
export const OnAnIPhone: Story = { beforeEach: () => phone("iphone"), play: twoTaps };
export const OnAnIPad: Story = { beforeEach: () => phone("ipad"), play: twoTaps };
export const AlreadyOnThePhone: Story = { beforeEach: () => phone("installed"), play: onlyAlerts };
export const BrowserThatCannot: Story = { beforeEach: () => phone("other"), play: onlyAlerts };

const sheet = (way: "prompt" | "iphone" | "installed"): NonNullable<Story["render"]> => () => <InstallSheet way={way} onClose={fn()} />;
export const SheetOffered: Story = {
  render: sheet("prompt"),
  play: async () => { await expect(await screen.findByRole("button", { name: "Add to phone" })).toHaveFocus(); },
};
export const SheetOnAnIPhone: Story = { beforeEach: () => phone("iphone"), render: sheet("iphone") };
export const SheetOnceAdded: Story = {
  render: sheet("installed"),
  play: async () => { await expect(await screen.findByRole("dialog")).toHaveTextContent("Sync is on your phone"); },
};
