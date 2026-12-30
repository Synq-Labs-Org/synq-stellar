import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { LONG_NAME, RAVI } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { ravi } from "../../.storybook/people.ts";
import { keep, said } from "../../test/draft-fixtures.ts";
import { FillNote, Missing, NamedPerson, Said, Wrote } from "./Filled.tsx";

const meta = {
  title: "Sync/Filled from a card",
  component: FillNote,
  subcomponents: { Wrote, Missing, Said, NamedPerson },
  args: { note: { state: "filled" } },
  parameters: { docs: { description: { component:
    "What a form says when it was opened from a card: what became of the filling, the person's own words beside a field, and why a field is empty." } } },
  decorators: [width(520)],
} satisfies Meta<typeof FillNote>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { args: { note: { state: "reading" } } };
export const InPart: Story = { args: { note: { state: "partly" } } };
export const Nothing: Story = { args: { note: { state: "nothing" } } };
export const AlreadyStarted: Story = { args: { note: { state: "started" } } };
export const CouldNotBeFilled: Story = { args: { note: { state: "failed" } } };
export const RulesChangedSince: Story = { args: { note: { state: "changed" } } };
export const RulesChangedWhileOpen: Story = { args: { note: { state: "moved" } } };
export const Over: Story = { args: { note: { state: "gone", sentence: "This has been used. Ask again for a new one." } } };
export const BesideAFilledField: Story = { render: () => <Wrote words="keep 30% in cash" more="Also in Ravi Example's message" /> };
export const BesideAnEmptyField: Story = { render: () => <Missing sentence="Different figures were written. Nothing was chosen for you." /> };
export const WhatSomebodyWrote: Story = {
  render: () => <Said said={said("we said keep thirty, then fifty, then 30% in cash because of the flights", keep(3000), { who: "MEMBER", name: LONG_NAME })} figure="30%" onUse={fn()} />,
};
/** The face, then the name beside it, and everything else under the name. */
const besideTheFace: Story["play"] = async ({ canvasElement }) => {
  const [face, names, ...under] = [...canvasElement.querySelector(".filled-person")!.children].map((part) => part.getBoundingClientRect());
  await expect(names!.left).toBeGreaterThan(face!.right);
  await expect(Math.abs((names!.top + names!.bottom) - (face!.top + face!.bottom)) / 2).toBeLessThan(2);
  for (const line of under) await expect(Math.abs(line.left - names!.left)).toBeLessThan(1);
};
export const NeverPaid: Story = { render: () => <NamedPerson person={ravi} words="@ravi" lastPaidAt={null} onOther={fn()} />, play: besideTheFace };
export const PaidBefore: Story = { render: () => <NamedPerson person={{ ...ravi, userId: RAVI, displayName: LONG_NAME }} words="@ravi" lastPaidAt="2026-12-12T10:00:00.000Z" onOther={fn()} />, play: besideTheFace };
