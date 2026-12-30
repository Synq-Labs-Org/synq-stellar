import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent } from "storybook/test";
import { OneOrb, OneOrbProvider } from "./OneOrb.tsx";

/** Two pages that keep the orb in different places, as the Wallet and the Private page do. */
function TwoPages() {
  const [second, setSecond] = useState(false);
  return (
    <OneOrbProvider>
      <button type="button" onClick={() => setSecond((was) => !was)}>Switch</button>
      {second
        ? <div key="private" data-page="private" style={{ width: 296, height: 296, marginTop: 200 }}><OneOrb size={296} /></div>
        : <section key="wallet" data-page="wallet" style={{ width: 340, height: 340 }}><OneOrb size={340} /></section>}
    </OneOrbProvider>
  );
}

const meta = {
  title: "Wallet and payments/One orb",
  component: TwoPages,
  subcomponents: { OneOrb, OneOrbProvider },
  parameters: { docs: { description: { component: "The orb of one's own money is one element: it travels to the next page's place instead of being cut and drawn anew." } } },
} satisfies Meta<typeof TwoPages>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Switching: Story = {
  play: async ({ canvas, canvasElement }) => {
    const orb = canvasElement.querySelector(".one-orb")!;
    await userEvent.click(canvas.getByRole("button", { name: "Switch" }));
    await expect(canvasElement.querySelector("[data-page=private] .one-orb")).toBe(orb);
  },
};
