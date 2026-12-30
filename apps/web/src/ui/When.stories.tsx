import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { When } from "./Sidebar.tsx";

const now = new Date("2026-12-25T15:00:00Z");

const meta = {
  title: "UI/When",
  component: When,
  parameters: { docs: { description: { component:
    "A time as short as a list needs: the time today, the day this week, otherwise the date, with the full UTC time as its title. Not for a deadline or anything signed." } } },
  args: { at: "2026-12-25T11:06:00Z", now },
} satisfies Meta<typeof When>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const KeepsTheFullTimeOnHover: Story = {
  name: "Keeps the full time on hover",
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector("time")!.title).toBe("2026-12-25 11:06:00 UTC"); },
};
export const ThisWeek: Story = { args: { at: "2026-12-22T11:06:00Z" } };
export const Earlier: Story = { args: { at: "2026-12-02T11:06:00Z" } };
export const AnotherYear: Story = { args: { at: "2025-06-02T11:06:00Z" } };
export const NotADate: Story = { args: { at: "" }, play: async ({ canvasElement }) => { await expect(canvasElement.querySelector("time")).toBeNull(); } };
