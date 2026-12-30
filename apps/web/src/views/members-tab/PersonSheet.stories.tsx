import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { contract, LONG_NAME, RAVI } from "../../../.storybook/example.ts";
import { Pill } from "../../ui/components.tsx";
import type { Entry } from "./model.ts";
import { PersonSheet } from "./PersonSheet.tsx";

const ravi: Entry = {
  key: RAVI, userId: RAVI, name: "Ravi Example", you: false, standing: "member", role: "MEMBER", address: contract("B"), joined: "2 December 2026",
  part: { kind: "known", shares: 30n, whole: 100n, text: "30%" },
};

const meta = {
  title: "Groups/Members/PersonSheet",
  component: PersonSheet,
  args: { entry: ravi, onClose: fn(), children: <Pill kind="pri" href="#/people">Message</Pill> },
  argTypes: { entry: { control: false }, children: { control: false } },
  parameters: { docs: { description: { component: "One person of a group: their part, when they joined and their account address, folded. What can be done about them is handed in." } } },
} satisfies Meta<typeof PersonSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const sheet = within(canvasElement.ownerDocument.body);
    await userEvent.click(sheet.getByRole("button", { name: "Show" }));
    await expect(sheet.getByText(contract("B"))).toBeVisible();
  },
};
export const Invited: Story = { args: { entry: { ...ravi, standing: "invited", part: { kind: "none" }, address: null, joined: undefined, until: "2099-01-01T00:00:00.000Z" }, children: undefined } };
export const PartNotKnown: Story = { args: { entry: { ...ravi, part: { kind: "unknown" } } } };
export const Reading: Story = { args: { entry: { ...ravi, part: { kind: "reading" } } } };
export const LeftOutOfTheRules: Story = { args: { entry: { ...ravi, standing: "left-out" } } };
export const NoAccount: Story = { args: { entry: { ...ravi, address: null } } };
export const LongName: Story = { args: { entry: { ...ravi, name: LONG_NAME } } };
