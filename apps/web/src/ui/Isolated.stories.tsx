import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Isolated, MemberNames } from "./Isolated.tsx";

const meta = {
  title: "Base/Isolated names",
  component: Isolated,
  args: { children: "Ravi Example added 40 USDC to the group.", names: ["Ravi Example"] },
  parameters: { docs: { description: { component: "A sentence with the names in it kept apart, so that none can rearrange the words around it." } } },
  render: (args) => <p><Isolated {...args} /></p>,
} satisfies Meta<typeof Isolated>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OneName: Story = {
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector("bdi")).toHaveTextContent("Ravi Example"); },
};
/** A name written to turn the writing round stays inside its own box: the amount still reads as written. */
export const NameThatTurnsTheWriting: Story = { args: { children: "Added ‮CDSU 04 added 40 USDC.", names: ["‮CDSU 04"] } };
export const FromTheGroup: Story = {
  args: { children: "New rules add Noor Example and Ravi Example.", names: [] },
  render: (args) => <MemberNames.Provider value={["Noor Example", "Ravi Example"]}><p><Isolated {...args} /></p></MemberNames.Provider>,
};
