import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../.storybook/frames.tsx";
import { Roles, ROLES_ORDER } from "./parts.tsx";
import "../../styles/business.css";

const meta = {
  title: "Business/Roles",
  component: Roles,
  args: { roles: ["OWNER", "BILLING"] },
  argTypes: { roles: { control: "check", options: ROLES_ORDER } },
  parameters: { docs: { description: { component: "A member's roles in a business, as tags. Roles never hold keys or move money." } } },
  decorators: [width(420)],
} satisfies Meta<typeof Roles>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const All: Story = { args: { roles: ROLES_ORDER } };
export const None: Story = { args: { roles: [] } };
