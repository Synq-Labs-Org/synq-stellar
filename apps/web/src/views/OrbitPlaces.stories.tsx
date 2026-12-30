import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { GROUP } from "../../.storybook/example.ts";
import { geometry, model, money } from "../../.storybook/map.ts";
import { layoutOrbit } from "../lib/orbit.ts";
import { orbitItems, OrbitPlaces } from "./Map.tsx";
import "../styles/orbit.css";

const meta = {
  title: "Groups/OrbitPlaces",
  component: OrbitPlaces,
  args: { groupId: GROUP, money: money(model()), layout: layoutOrbit(orbitItems(money(model())), geometry), picked: null, onPick: fn() },
  argTypes: { money: { control: false }, layout: { control: false } },
  parameters: { docs: { description: { component: "Each place a group's money is held, as an orb around the group's own, and what is proposed as a dashed circle. It only draws what it is given." } } },
  decorators: [(Story) => <div className="room" data-state="open" data-still="" style={{ position: "relative", width: 1140, height: 900 }}><Story /></div>],
} satisfies Meta<typeof OrbitPlaces>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const PicksAPlaceWithTheKeyboard: Story = {
  name: "Picks a place with the keyboard",
  play: async ({ args, canvas, userEvent }) => {
    const places = canvas.getByRole("list", { name: "Where the money is held" });
    const first = places.querySelector("button")!;
    first.focus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onPick).toHaveBeenCalled();
  },
};
export const ValueNotKnown: Story = {
  args: { money: money(model(null)), layout: layoutOrbit(orbitItems(money(model(null))), geometry) },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: /^Idle cash: 300 USDC\..* Shown as 300\.00\. Show details$/ })).toHaveTextContent("300.00"); },
};
