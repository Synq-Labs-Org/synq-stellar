import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ExitCheck } from "@sync-stellar/schemas";
import { expect, userEvent, waitFor } from "storybook/test";
import { view as world } from "../../../.storybook/frames.tsx";
import { ok, refused } from "../../../.storybook/example.ts";
import { ADA, balances, group, GROUP, holders, inForce, NOW, PEOPLE, pin, view } from "../group/decisions-tab/story-data.ts";
import { GroupView } from "../Group.tsx";
import { check } from "./story-data.ts";
import orbitCss from "../../styles/orbit.css?inline";

const members = [PEOPLE[0]!, PEOPLE[1]!].map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR" }));
/** The rehearsal as this group's members would read it. */
const rehearsal = (over: Partial<ExitCheck> = {}): ExitCheck => {
  const data = check({ states: ["could", "could"] }, over);
  return { ...data, result: data.result && { ...data.result, checkedAt: new Date(NOW - 9 * 60_000).toISOString(), members: data.result.members.map((m, i) => ({ ...m, userId: members[i]!.userId })) } };
};
const replies = (answer: ExitCheck) => [
  ok(/\/exit-check$/, answer),
  ok(/\/asset-vault$/, group()),
  ok(new RegExp(`/v1/groups/${GROUP}$`), { group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Lisbon trip fund", createdBy: ADA }, members }),
  ok(/\/balances$/, balances()),
  ok(/\/terms$/, view(inForce())),
  ok(/\/holders$/, holders()),
  ok(/\/withdrawals$/, { withdrawals: [] }),
  refused(/./),
];
const open = ((_: string, handlers: { onState: (s: "live") => void }) => { handlers.onState("live"); return () => {}; }) as never;

const meta = {
  title: "Groups/Exit check in the map",
  component: GroupView,
  args: { groupId: GROUP, tab: "map", me: ADA, onAccessLost: () => {}, open },
  beforeEach: pin,
  decorators: [(Story) => <div className="shell book-page" data-tab="map" data-group="" style={{ height: "100dvh" }}><main id="main"><Story /></main></div>],
  parameters: {
    ...world({ replies: replies(rehearsal()), now: NOW }, 900),
    // The group's chat and orb carry faults that were there before; the exit check's own stories are checked in full.
    a11y: { test: "todo" },
  },
} satisfies Meta<typeof GroupView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Opened: Story = {
  name: "Opens from the pill and comes back",
  play: async ({ canvas, canvasElement }) => {
    // The app loads the orbit's styles after the exit check's, this Storybook before them: the map must step aside either way.
    const late = canvasElement.appendChild(document.createElement("style"));
    late.textContent = orbitCss;
    const map = () => [".bar", ".tray", ".rings"].map((part) => getComputedStyle(canvasElement.querySelector(part)!).visibility);
    await userEvent.click(await canvas.findByRole("button", { name: /^Exit check: Everyone could leave/ }));
    await waitFor(() => expect(map()).toEqual(["hidden", "hidden", "hidden"]));
    await expect(await canvas.findByRole("heading", { name: "Everyone could leave" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: /^You Could leave/ })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(map()).toEqual(["visible", "visible", "visible"]));
  },
};
export const SwitchedOff: Story = { name: "Shows nothing where it is not switched on", parameters: { world: { replies: replies({ status: "OFF", checking: false, canAskAt: null, result: null, notProven: [] }) } } };
