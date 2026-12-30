import type { Meta, StoryObj } from "@storybook/react-vite";
import { useRef } from "react";
import type { Mode } from "../../lib/asset-groups.ts";
import { Orb } from "../../ui/Orb.tsx";
import { Coins } from "./Coins.tsx";
import "./new-group.css";

const HOMES = ["USDC_ONLY-USDC", "XLM_ONLY-XLM", "MIXED-USDC", "MIXED-XLM", "EURC_ONLY-EURC"];

/** The stage the flow gives them: an orb to fly into and a place for each coin to start from. */
function Stage({ mode, moving, narrow }: { mode: Mode | null; moving: boolean; narrow: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLDivElement>(null);
  const glow = useRef<HTMLSpanElement>(null);
  return (
    <div ref={stage} className="new-flow" data-step="holds" style={{ minHeight: 420, height: 420 }}>
      <div ref={orb} style={{ position: "absolute", left: "50%", top: 30, translate: "-50% 0" }}>
        <span ref={glow} /><Orb look="halo" size={170} />
      </div>
      {HOMES.map((key, i) => <span key={key} data-coin-from={key} style={{ position: "absolute", left: `${6 + i * 20}%`, top: 320, width: 56, height: 56 }} />)}
      <Coins stage={stage} orb={orb} glow={glow} mode={mode} moving={moving} narrow={narrow} />
    </div>
  );
}

const meta = {
  title: "New group/Coins",
  component: Coins,
  render: (args) => <Stage mode={args.mode} moving={args.moving} narrow={args.narrow} />,
  args: { stage: { current: null }, orb: { current: null }, glow: { current: null }, mode: null, moving: true, narrow: false },
  argTypes: {
    stage: { table: { disable: true } }, orb: { table: { disable: true } }, glow: { table: { disable: true } },
    mode: { control: "select", options: [null, "USDC_ONLY", "XLM_ONLY", "MIXED", "EURC_ONLY"] },
  },
  parameters: { docs: { description: { component: "The coins of the choices, which leave their card for the orb. Decoration only: every card also writes the coin's name. With reduced motion a coin is simply in its place." } } },
} satisfies Meta<typeof Coins>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const UsdcChosen: Story = { args: { mode: "USDC_ONLY" } };
export const XlmChosen: Story = { args: { mode: "XLM_ONLY" } };
export const BothChosen: Story = { args: { mode: "MIXED" } };
export const EuroChosen: Story = { args: { mode: "EURC_ONLY" } };
export const Narrow: Story = { args: { mode: "MIXED", narrow: true } };
