import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn, userEvent, waitFor } from "storybook/test";
import { json, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { useAvailability } from "../lib/useAvailability.ts";
import { UsernameField } from "./UsernameField.tsx";

const CHECK = /\/v1\/usernames\//;
const server = { replies: [[CHECK, ({ path }: { path: string }) => json({ status: path.endsWith("/rahul") ? "TAKEN" : path.endsWith("/admin") ? "RESERVED" : path.endsWith("/soon") ? "WAIT" : "AVAILABLE" })] as const] };

const meta = {
  title: "UI/UsernameField",
  component: UsernameField,
  parameters: { ...view(server, 220), layout: "padded", docs: { story: { inline: false, iframeHeight: 220 }, description: { component:
    "A username being typed, with what the server says about it, announced politely. Use it only to choose a username, not to search for one." } } },
  args: { value: "", name: "", availability: { state: "empty" }, onChange: fn(), onRecheck: fn() },
  argTypes: { availability: { control: "object" } },
} satisfies Meta<typeof UsernameField>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Wired to the app's own checking, against the stand-in server: try rahul (taken), admin (reserved) or soon (wait). */
export const Default: Story = { render: function Checked(args) {
    const [value, setValue] = useState(args.value);
    const { availability, recheck } = useAvailability(value.toLowerCase());
    return <UsernameField value={value} name={value.toLowerCase()} availability={availability} onRecheck={recheck}
      onChange={(typed) => { setValue(typed); args.onChange(typed); }} />;
  } };
export const SaysATakenNameIsTaken: Story = {
  ...Default,
  name: "Says a taken name is taken",
  play: async ({ canvas }) => {
    const field = canvas.getByRole("textbox", { name: "Username" });
    await userEvent.type(field, "@ada");
    await expect(field).toHaveValue("ada");
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("@ada is available."), { timeout: 3000 });
    await expect(asked.filter((a) => CHECK.test(a.path))).toHaveLength(1);
    await userEvent.clear(field);
    await userEvent.type(field, "rahul");
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("@rahul is taken."), { timeout: 3000 });
    await expect(field).toHaveAttribute("aria-invalid", "true");
  },
};
const shown = (state: "checking" | "available" | "taken" | "reserved" | "wait", name = "rahul") => ({ args: { value: name, name, availability: { state } } });
export const Empty: Story = {};
export const Checking: Story = shown("checking");
export const Available: Story = shown("available", "ada");
export const Taken: Story = shown("taken");
export const Reserved: Story = shown("reserved", "admin");
export const UseAgainLater: Story = {
  ...shown("wait"),
  play: async ({ args, canvas }) => { await userEvent.click(canvas.getByRole("button", { name: "Check again" })); await expect(args.onRecheck).toHaveBeenCalled(); },
};
export const NotAllowed: Story = { args: { value: "1a", name: "1a", availability: { state: "invalid", reason: "Start with a letter." } } };
export const CouldNotCheck: Story = { args: { value: "ada", name: "ada", availability: { state: "unchecked", reason: "Too many requests. Wait a moment." } } };
export const ServerRefusesTheCheck: Story = {
  ...Default,
  parameters: { world: { replies: [refused(CHECK, "RATE_LIMITED", 429)] } },
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByRole("textbox"), "ada");
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("Could not check."), { timeout: 3000 });
  },
};
export const LongestName: Story = { args: { value: "a_very_long_name_20c", name: "a_very_long_name_20c", availability: { state: "available" } } };
