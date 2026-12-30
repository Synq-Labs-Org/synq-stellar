import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { GROUP, OTHER } from "../../.storybook/example.ts";
import { Orb, orbLook, type OrbLook } from "./Orb.tsx";

const LOOKS: OrbLook[] = ["halo", "abyss", "ember", "violet", "sea", "silver"];

const meta = {
  title: "UI/Orb",
  component: Orb,
  parameters: { docs: { description: { component:
    "A group's glass orb, always beside its written name, so it is decorative. A large one may be `live`; do not make small ones live, and do not use an orb to show a state. Silver means idle cash or a person's own wallet, never a group." } } },
  args: { look: "halo", size: 180, spin: false, live: false, zoom: 1 },
  argTypes: {
    look: { control: "inline-radio", options: LOOKS },
    size: { control: { type: "range", min: 24, max: 420, step: 4 } },
    zoom: { control: { type: "range", min: 0.5, max: 2, step: 0.25 } },
    live: { control: "boolean" },
  },
} satisfies Meta<typeof Orb>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LoadsItsPicture: Story = {
  name: "Loads its picture",
  play: async ({ canvasElement }) => {
    const picture = canvasElement.querySelector("img")!;
    await expect(picture).toHaveAttribute("alt", "");
    await waitFor(() => expect(picture.complete && picture.naturalWidth > 0).toBe(true));
  },
};
export const EveryLook: Story = {
  render: (args) => <div className="row">{LOOKS.map((look) => <Orb key={look} {...args} look={look} size={72} />)}</div>,
};
export const Small: Story = { args: { size: 36 } };
export const Turning: Story = { args: { spin: true } };
/** The glass itself moves. The engine draws every live orb of a page with one context and stops when hidden. */
export const Living: Story = {
  args: { live: true, size: 320 },
  globals: { motion: "off" },
  play: async ({ canvasElement }) => {
    const host = canvasElement.querySelector(".orb-live")!;
    await expect(host).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(host.querySelector("canvas")).not.toBeNull(), { timeout: 10_000 });
  },
};
/** With reduced motion nothing is drawn over the picture. */
export const LivingWithReducedMotion: Story = {
  args: { live: true, size: 320 },
  globals: { motion: "on" },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector(".orb-live img")).not.toBeNull();
    await new Promise((done) => setTimeout(done, 300));
    await expect(canvasElement.querySelector(".orb-live canvas")).toBeNull();
  },
};
export const SameGroupSameLook: Story = {
  render: (args) => <div className="row">{[GROUP, OTHER, GROUP].map((id, i) => <Orb key={i} {...args} look={orbLook(id)} size={72} />)}</div>,
  play: async ({ canvasElement }) => {
    const [first, , again] = canvasElement.querySelectorAll("img");
    await expect(first!.getAttribute("src")).toBe(again!.getAttribute("src"));
  },
};
