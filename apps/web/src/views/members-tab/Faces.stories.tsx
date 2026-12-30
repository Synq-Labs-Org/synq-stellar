import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { ADA, LONG_NAME, RAVI, SIXTEEN } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import { Faces } from "./Faces.tsx";
import type { Entry, Part } from "./model.ts";

const part = (shares: bigint): Part => ({ kind: "known", shares, whole: 100n, text: `${shares}%` });
const entry = (key: string, name: string, over: Partial<Entry> = {}): Entry =>
  ({ key, userId: key, name, you: false, standing: "member", part: part(20n), address: null, ...over });
const running: Entry[] = [
  entry(ADA, "Ada Example", { you: true, part: part(40n) }), entry(RAVI, "Ravi Example", { part: part(30n) }), entry("m", "Mei Example"),
  entry("n", "Noor Example", { part: part(10n) }), entry("l", "Lee Example", { standing: "outside", part: part(0n) }),
  entry("s", "Sam Example", { standing: "invited", part: { kind: "none" } }),
];

const meta = {
  title: "Groups/Members/Faces",
  component: Faces,
  args: { entries: running, onOpen: fn() },
  argTypes: { entries: { control: false } },
  parameters: { docs: { description: { component: "A group's people as faces, each with their part as a ring. A part that cannot be read says Not known, never 0." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Faces>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await expect(canvas.getByRole("heading", { name: /Four own it/ })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /Ravi/ }));
    await expect(args.onOpen).toHaveBeenCalledWith(RAVI);
  },
};
export const NothingThereYet: Story = { args: { entries: running.slice(0, 4).map((e) => ({ ...e, part: part(0n) })) } };
export const Reading: Story = { args: { entries: running.slice(0, 4).map((e) => ({ ...e, part: { kind: "reading" as const } })) } };
export const NotKnown: Story = { args: { entries: running.slice(0, 4).map((e) => ({ ...e, part: { kind: "unknown" as const } })) } };
export const LeftOutAndLeft: Story = {
  args: { entries: [...running.slice(0, 2), entry("o", "Omar Example", { standing: "left-out" }), entry("f", "CAAAAA…AAAAAA", { standing: "former" })] },
};
export const LongNames: Story = { args: { entries: [entry(ADA, LONG_NAME, { part: part(99n) }), entry(RAVI, LONG_NAME, { part: part(1n), standing: "left-out" })] } };
export const Sixteen: Story = {
  args: { entries: SIXTEEN.map((m, i) => entry(m.userId, m.displayName, { you: i === 0, part: part(6n) })) },
};
