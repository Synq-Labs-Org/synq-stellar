import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { LONG_NAME, RAVI, SIXTEEN, uuid } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import type { EuroRow } from "./euro-money.ts";
import { EuroPeople, EuroTop } from "./EuroMoney.tsx";

const UNIT = 10_000_000n;
const row = (userId: string | null, name: string, euro: number | null): EuroRow =>
  ({ address: userId ?? name, userId, name, atoms: euro === null ? null : BigInt(euro) * UNIT });
const rows = [row(uuid("a"), "You", 140), row(RAVI, "Ravi Example", 180), row(uuid("c"), "Mei Example", 100)];

/** The two parts of a euro vault's Money page: the total with its two ways in and out, and each person's part. */
const meta = {
  title: "Groups/Money/Euro vault parts",
  component: EuroTop,
  subcomponents: { EuroPeople },
  args: { held: 420n * UNIT, reading: false, closed: false, addHref: "#/g/example/funding", onTakeOut: fn() },
  decorators: [page("vault")],
} satisfies Meta<typeof EuroTop>;

export default meta;
type Story = StoryObj<typeof meta>;
const figure = (text: string): NonNullable<Story["play"]> => async ({ canvas }) => {
  await expect(canvas.getByText(text)).toBeVisible();
  await expect(canvas.queryByText(/\$|USDC/)).toBeNull();
};

export const Total: Story = {};
export const TakeOutAndAdd: Story = {
  name: "Takes out, and links to adding",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Take out" }));
    await expect(args.onTakeOut).toHaveBeenCalledTimes(1);
    await expect(canvas.getByRole("link", { name: "Add money" })).toHaveAttribute("href", "#/g/example/funding");
  },
};
export const Nothing: Story = { args: { held: 0n }, play: figure("€0") };
export const BeingRead: Story = { args: { held: null, reading: true }, play: figure("…") };
export const NotKnown: Story = { args: { held: null }, play: figure("Not known") };
export const AVeryLargeFigure: Story = { args: { held: 123_456_789_012n * UNIT }, play: figure("€123,456,789,012") };
/** Paused: adding stands back, taking out stays. */
export const ClosedToNewMoney: Story = {
  args: { closed: true },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Take out" }));
    await expect(args.onTakeOut).toHaveBeenCalledTimes(1);
  },
};

const people = (list: readonly EuroRow[], reading = false): NonNullable<Story["render"]> => () => <EuroPeople rows={list} reading={reading} />;
const issuer = "Circle issues EURC. It can freeze it, but not take it back.";
export const EachPersonsPart: Story = { render: people(rows), play: figure(issuer) };
export const PartsBeingRead: Story = {
  render: people(rows.map((r) => ({ ...r, atoms: null })), true),
  play: async ({ canvas }) => { await expect(canvas.getAllByText("…")).toHaveLength(3); },
};
export const PartsNotKnown: Story = {
  render: people([rows[0]!, { ...rows[1]!, atoms: null }, { ...rows[2]!, atoms: null }]),
  play: async ({ canvas }) => { await expect(canvas.getAllByText("Not known")).toHaveLength(2); },
};
export const SomebodyWhoLeft: Story = { render: people([...rows, row(null, "Former member", 12)]), play: figure("Former member") };
export const SixteenAndALongName: Story = {
  render: people(SIXTEEN.map((p, i) => row(p.userId, p.displayName, i * 1000))),
  play: figure(LONG_NAME),
};
export const OnPhone: Story = {
  render: (args) => <><EuroTop {...args} /><EuroPeople rows={rows} reading={false} /></>,
  globals: { viewport: { value: "phone", isRotated: false } },
};
