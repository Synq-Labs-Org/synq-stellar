import type { Meta, StoryObj } from "@storybook/react-vite";
import { Columns, Section } from "./components.tsx";

const meta = {
  title: "UI/Columns",
  component: Columns,
  parameters: { docs: { description: { component:
    "Two columns that fold into one on a narrow screen: what is read, and beside it what can be done. Not for two things of equal weight that must be compared." } } },
  args: {
    main: <Section title="Vault"><p>What the group holds.</p></Section>,
    side: <Section title="Withdraw" card><p>Take out your share.</p></Section>,
  },
  argTypes: { main: { control: false }, side: { control: false } },
} satisfies Meta<typeof Columns>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
