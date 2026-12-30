import type { Meta, StoryObj } from "@storybook/react-vite";
import { geometry, model, money } from "../../.storybook/map.ts";
import { layoutOrbit } from "../lib/orbit.ts";
import { orbitItems, PlaceNotes } from "./Map.tsx";
import "../styles/orbit.css";

const layout = layoutOrbit(orbitItems(money(model())), geometry);
const meta = {
  title: "Groups/PlaceNotes",
  component: PlaceNotes,
  decorators: [(Story) => <div className="room" data-state="open" data-still=""><Story /></div>],
  args: { money: money(model()), layout },
  argTypes: { money: { control: false }, layout: { control: false } },
  parameters: { docs: { description: { component: "What the labels of the orbit could not hold, and every proposal, in words." } } },
} satisfies Meta<typeof PlaceNotes>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Compact: Story = { args: { layout: { ...layout, compact: true } } };
