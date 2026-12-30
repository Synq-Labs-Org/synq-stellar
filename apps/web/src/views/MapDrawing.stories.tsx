import type { Meta, StoryObj } from "@storybook/react-vite";
import { GROUP } from "../../.storybook/example.ts";
import { geometry, model } from "../../.storybook/map.ts";
import { MapDrawing } from "./Map.tsx";
import "../styles/orbit.css";

const meta = {
  title: "Groups/MapDrawing",
  component: MapDrawing,
  args: { model: model(), groupId: GROUP, geometry },
  argTypes: { model: { control: "object" }, geometry: { control: false } },
  parameters: { docs: { description: { component: "The orbit of a money model at a usual page size, drawn open. The group's page lays it out from its own size." } } },
  decorators: [(Story) => <div className="room" data-state="open" data-still="" style={{ position: "relative", width: 1140, minHeight: 900 }}><Story /></div>],
} satisfies Meta<typeof MapDrawing>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ValueNotKnown: Story = { args: { model: model(null) } };
export const DataNotTrusted: Story = { args: { model: model("3000000000", "STALE") } };
