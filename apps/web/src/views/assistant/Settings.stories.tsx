import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn, within } from "storybook/test";
import { NOTICE_LINES, OWN_NOTICE_LINES } from "../../../.storybook/assistant.ts";
import { Settings } from "./Settings.tsx";

const meta = {
  title: "Sync/Settings",
  component: Settings,
  args: {
    ownSwitch: "ON", consented: true, groupOn: true, allowed: true, statusState: "ok",
    notice: { version: 2, lines: NOTICE_LINES },
    ownNotice: { version: 1, lines: OWN_NOTICE_LINES },
    busy: false, error: null, asking: false, yesKind: "group",
    onClose: fn(), onRead: fn(), onGroup: fn(), onOwnSwitch: fn(), onTurnOnOwnSwitch: fn(), onRetryStatus: fn(), onYes: fn(), onNo: fn(),
    memory: { count: 2, panel: <p className="sync-note">The list stands here.</p> },
  },
  parameters: { layout: "fullscreen", docs: { story: { inline: false, iframeHeight: 680 }, description: { component: "One's own switch, own yes, the group's switch, and what Sync can and cannot do." } } },
} satisfies Meta<typeof Settings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const On: Story = {};
export const NotSet: Story = { args: { ownSwitch: "UNSET" } };
export const OwnSwitchOff: Story = { args: { ownSwitch: "OFF", consented: false } };
export const YesKeptSwitchOff: Story = { args: { ownSwitch: "OFF", consented: true } };
export const NewNoticeNeeded: Story = { args: { ownSwitch: "UNSET", consented: false, noticeChanged: true, newLines: [NOTICE_LINES[2]!, NOTICE_LINES[4]!] } };
export const AskingWithNewNotice: Story = { args: { ownSwitch: "UNSET", consented: false, asking: true, noticeChanged: true, newLines: [NOTICE_LINES[2]!, NOTICE_LINES[4]!] } };
export const StillOnAfterError: Story = { args: { ownSwitch: "ON", consented: true, error: "Couldn't turn it off. Your switch is still on." } };
export const Checking: Story = { args: { ownSwitch: "UNKNOWN", consented: null, groupOn: null, allowed: null, statusState: "loading" } };
export const Offline: Story = { args: { ownSwitch: "UNKNOWN", consented: null, groupOn: null, allowed: null, statusState: "offline" } };
export const LoadError: Story = { args: { ownSwitch: "UNKNOWN", consented: null, groupOn: null, allowed: null, statusState: "error" } };
export const NotKnown: Story = { args: { ownSwitch: "UNKNOWN", consented: null, groupOn: null, allowed: null, statusState: "unknown" } };
export const Remembered: Story = {
  play: async ({ canvasElement, userEvent }) => {
    await userEvent.click(within(canvasElement.ownerDocument.body).getByRole("button", { name: /What Sync remembers/ }));
  },
};
export const NoYesYet: Story = { args: { ownSwitch: "UNSET", consented: false } };
export const OffForTheGroup: Story = { args: { groupOn: false } };
export const NotOpenToTheGroup: Story = { args: { allowed: false, consented: false, groupOn: false } };
export const AskingForTheYes: Story = { args: { ownSwitch: "UNSET", consented: false, asking: true } };
export const AskingForOwnSwitch: Story = { args: { ownSwitch: "UNSET", consented: false, asking: true, yesKind: "own" } };
export const Saving: Story = { args: { busy: true } };
export const NotSaved: Story = { args: { error: "Sync did not take this. Ask again." } };
