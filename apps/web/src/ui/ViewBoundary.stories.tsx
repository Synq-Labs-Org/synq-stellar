import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ViewBoundary } from "./ViewBoundary.tsx";

let broken = true;
function Fragile(): React.ReactNode {
  if (broken) throw new Error("made up, to show the boundary");
  return <p>The screen is back.</p>;
}

const meta = {
  title: "UI/ViewBoundary",
  component: ViewBoundary,
  parameters: { docs: { description: { component:
    "Keeps one screen's failure from taking the frame and the other screens with it. It catches errors while drawing only, not a failed request." } } },
  args: { at: "#/g/1/vault", children: <p>The screen.</p> },
  argTypes: { children: { control: false } },
} satisfies Meta<typeof ViewBoundary>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ScreenFails: Story = {
  args: { children: <Fragile /> },
  beforeEach: () => { broken = true; },
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent("This screen could not be shown.");
    broken = false;
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(canvas.getByText("The screen is back.")).toBeVisible());
  },
};
