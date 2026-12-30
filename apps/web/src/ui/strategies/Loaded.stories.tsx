import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { Loaded } from "./parts.tsx";
import type { Resource } from "./types.ts";

const ready = (origin: "TESTNET" | "FIXTURE" | "SERVER", readAt: number | null): Resource<string> =>
  ({ state: "ready", origin, readAt, data: "Two holdings." });

const meta = {
  title: "Strategies/Loaded",
  component: Loaded<string>,
  parameters: { docs: { description: { component:
    "Loading, failure, absence and origin, said the same way on every strategy screen. It draws nothing in place of what it could not read." } } },
  args: { resource: ready("TESTNET", 1_798_200_000), what: "Holdings", onRetry: fn(), children: (data: string) => <p>{data}</p> },
  argTypes: { resource: { control: false }, children: { control: false } },
} satisfies Meta<typeof Loaded<string>>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Loading: Story = { args: { resource: { state: "loading" } } };
export const Failed: Story = {
  args: { resource: { state: "error", message: "No answer from the server." } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(args.onRetry).toHaveBeenCalled();
  },
};
export const Unavailable: Story = { args: { resource: { state: "unavailable", reason: "This server has no strategy service." } } };
export const ExampleData: Story = { args: { resource: ready("FIXTURE", null) } };
export const ReadTimeUnknown: Story = { args: { resource: ready("TESTNET", null) } };
export const ServersList: Story = { args: { resource: ready("SERVER", null) } };
