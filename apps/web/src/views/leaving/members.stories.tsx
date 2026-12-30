import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";
import { ADA, GROUP, MEI, RAVI } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { GroupPageContext, type GroupPageState } from "../group/context.ts";
import type { Entry } from "../members-tab/model.ts";
import { People } from "../members-tab/People.tsx";
import * as made from "./made-up.ts";

const members = [
  { userId: ADA, displayName: "Ada Example", role: "CREATOR" as const, smartAccount: null },
  { userId: RAVI, displayName: "Ravi Example", role: "MEMBER" as const, smartAccount: null },
  { userId: MEI, displayName: "Mei Example", role: "MEMBER" as const, smartAccount: null },
];
const entries: Entry[] = members.map((m, i) => ({
  key: m.userId, userId: m.userId, name: m.displayName, you: i === 0, standing: "member", role: m.role, part: { kind: "none" }, address: null, chatId: null,
}));
const state = {
  groupId: GROUP, tab: "members", me: ADA, name: "Lisbon trip fund", members, names: () => "Ada Example", colours: new Map(), events: [], stream: "live",
  people: undefined, isCreator: true, detail: { data: null, error: null, loading: false }, revision: () => "0", choice: null, held: false,
} as unknown as GroupPageState;

const meta = {
  title: "Leaving/On the members page",
  component: People,
  args: { groupId: GROUP, members, entries, isCreator: true },
  parameters: { ...view({ replies: [made.check(made.free), made.members] }, 760), docs: { description: { component: "The quiet line under the list, and the buttons in a person's sheet." } } },
  decorators: [(Story) => <GroupPageContext.Provider value={state}><Story /></GroupPageContext.Provider>, page("members")],
} satisfies Meta<typeof People>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TheList: Story = { play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Leave group" })).toBeVisible(); } };
export const OnesOwnSheet: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: /You|Ada/ })); await expect(await screen.findByRole("dialog")).toHaveTextContent("Leave group"); } };
export const AnotherMembersSheet: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: /Ravi/ })); await expect(await screen.findByRole("dialog")).toHaveTextContent("Remove from group"); } };
export const RemovingFromTheSheet: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Ravi/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Remove from group" }));
    await expect(await screen.findByRole("dialog", { name: "Remove Ravi Example?" })).toBeVisible();
  },
};
