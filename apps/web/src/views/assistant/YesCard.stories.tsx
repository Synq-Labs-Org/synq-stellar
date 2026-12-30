import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { NOTICE_LINES, OWN_NOTICE_LINES } from "../../../.storybook/assistant.ts";
import { YesCard } from "./YesCard.tsx";

const meta = {
  title: "Sync/Your yes",
  component: YesCard,
  args: { lines: NOTICE_LINES, onYes: fn(), onNo: fn() },
  parameters: { docs: { description: { component: "A member's own yes. The lines are the server's notice and are never rewritten by the page." } } },
  decorators: [width(520)],
} satisfies Meta<typeof YesCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ args, canvas, userEvent }) => {
    for (const text of NOTICE_LINES) await expect(canvas.getByText(text)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "No" }));
    await expect(args.onNo).toHaveBeenCalled();
    await expect(args.onYes).not.toHaveBeenCalled();
  },
};
export const TurnOnOwnSwitch: Story = {
  args: { kind: "own", lines: OWN_NOTICE_LINES },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("heading", { name: "Turn on your own switch for Sync?" })).toBeVisible();
    await expect(canvas.getByText(/opens private questions and gives no group a yes/i)).toBeVisible();
    for (const text of OWN_NOTICE_LINES) await expect(canvas.getByText(text)).toBeVisible();
  },
};
export const NoticeChanged: Story = {
  args: { changed: true, newLines: [NOTICE_LINES[2]!, NOTICE_LINES[4]!] },
};
export const MissingNotice: Story = {
  args: { lines: [] },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole("button", { name: "Yes" })).toBeNull();
  },
};
export const LoadingNotice: Story = { args: { lines: [], loading: true } };
export const Offline: Story = { args: { error: "You're offline. Nothing was saved." } };
export const Saving: Story = { args: { busy: true } };
export const NotTaken: Story = { args: { error: "Sync did not take this. Ask again." } };
