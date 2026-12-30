import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ComponentProps } from "react";
import { expect, fn, waitFor } from "storybook/test";
import { ACCOUNT } from "../../../.storybook/money.ts";
import { HASH, LONG_GROUP, never, ok, refused } from "../../../.storybook/example.ts";
import { view, width } from "../../../.storybook/frames.tsx";
import type { Reply } from "../../../.storybook/world.ts";
import { EuroAdd, FROZEN } from "./EuroAdd.tsx";

const UNIT = 10_000_000n;
const BALANCES = /\/v1\/me\/balances$/;
/** The person's own account; null is an account that could not be read. */
const own = (euro: number | null): Reply => ok(BALANCES, {
  networkId: HASH, wallets: [],
  account: { address: ACCOUNT, deployed: true, balances: euro === null ? null : [{ asset: "EURC", atoms: String(BigInt(euro) * UNIT) }] },
});
const having = (reply: Reply) => view({ replies: [reply] }, 700);

/** The field holds what is typed, as `AddMoney` holds it in the app. */
function Typed(props: ComponentProps<typeof EuroAdd>) {
  const [value, setValue] = useState(props.value);
  return <EuroAdd {...props} value={value} onChange={(text) => { setValue(text); props.onChange(text); }} />;
}

const meta = {
  title: "Groups/Money/Euro add",
  component: EuroAdd,
  args: { name: "Porto house", value: "", onChange: fn(), held: 420n * UNIT, closed: null, frozen: false, ready: true, onSubmit: fn() },
  parameters: { ...having(own(95)), docs: { description: { component: "The Add money form of a euro vault. It only draws; the deposit and its approval belong to AddMoney." } } },
  decorators: [width(420)],
  render: (args) => <Typed {...args} />,
} satisfies Meta<typeof EuroAdd>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AddsWhatWasTyped: Story = {
  name: "Adds what was typed",
  play: async ({ args, canvas, userEvent }) => {
    await waitFor(() => expect(canvas.getByText("You have").parentElement).toHaveTextContent("€95"));
    await userEvent.type(canvas.getByRole("textbox", { name: "Amount in EURC" }), "60");
    await expect(canvas.getByText("Vault after").parentElement).toHaveTextContent("€480");
    await userEvent.click(canvas.getByRole("button", { name: "Add €60" }));
    await expect(args.onSubmit).toHaveBeenCalledTimes(1);
    await expect(canvas.queryByText(/\$|USDC/)).toBeNull();
  },
};
export const MoreThanYouHave: Story = {
  args: { value: "120" },
  play: async ({ args, canvas, userEvent }) => {
    await expect(await canvas.findByRole("alert")).toHaveTextContent("You have less than that.");
    await expect(canvas.getByRole("button", { name: "Add €120" })).toBeDisabled();
    await userEvent.type(canvas.getByRole("textbox", { name: "Amount in EURC" }), "{Enter}");
    await expect(args.onSubmit).not.toHaveBeenCalled();
  },
};
export const NotANumber: Story = {
  args: { value: "1,5" },
  play: async ({ canvas }) => { await expect(canvas.getByRole("alert")).toHaveTextContent("Use digits and a point"); },
};
export const NotReady: Story = {
  args: { value: "60", ready: false, note: <p role="status">Looking at the vault…</p> },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Add €60" })).toBeDisabled(); },
};
export const OwnEurosBeingRead: Story = {
  parameters: having(never(BALANCES)),
  play: async ({ canvas }) => { await expect(canvas.getByText("You have").parentElement).toHaveTextContent("…"); },
};
const notKnown: NonNullable<Story["play"]> = async ({ canvas }) => {
  await waitFor(() => expect(canvas.getByText("You have").parentElement).toHaveTextContent("Not known"));
  await expect(canvas.queryByText("You have no EURC.")).toBeNull();
};
export const OwnEurosNotKnown: Story = { parameters: having(own(null)), play: notKnown };
export const BalancesRefused: Story = { parameters: having(refused(BALANCES, "INTERNAL", 500)), play: notKnown };
export const VaultNotKnown: Story = {
  args: { held: null },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Vault after").parentElement).toHaveTextContent("Not known")); },
};
export const NoEuros: Story = {
  parameters: having(own(0)),
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("You have no EURC.")).toBeVisible();
    await expect(canvas.queryByRole("textbox")).toBeNull();
  },
};
export const Closed: Story = {
  args: { closed: "The group is paused. Nothing can be added for now." },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/The group is paused/)).toBeVisible();
    await expect(canvas.queryByRole("textbox")).toBeNull();
  },
};
export const Frozen: Story = {
  args: { frozen: true },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(FROZEN)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Add money" })).toBeDisabled();
  },
};
export const LongVaultName: Story = { args: { name: LONG_GROUP } };
export const VaultNameNotKnown: Story = { args: { name: undefined }, play: async ({ canvas }) => { await expect(canvas.getByRole("heading")).toHaveTextContent("To this vault"); } };
export const OnPhone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
