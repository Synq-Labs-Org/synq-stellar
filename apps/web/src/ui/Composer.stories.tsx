import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { Composer } from "./Conversation.tsx";

const meta = {
  title: "UI/Composer",
  component: Composer,
  parameters: { docs: { description: { component:
    "The box one writes a message in: Enter sends, Shift with Enter starts a line, and hidden characters are refused with what was typed kept. Only for chat; a form's text field is Field." } } },
  args: { placeholder: "Message Lisbon trip fund", onSend: fn() },
  argTypes: { lead: { control: false } },
} satisfies Meta<typeof Composer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SendsOnEnterAndBreaksLinesOnShiftEnter: Story = {
  name: "Sends on Enter and breaks lines on Shift Enter",
  play: async ({ args, canvas, userEvent }) => {
    const box = canvas.getByRole("textbox", { name: "Message" });
    const send = canvas.getByRole("button", { name: "Send" });
    await expect(send).toBeDisabled();
    await userEvent.type(box, "Hello{Shift>}{Enter}{/Shift}there");
    await expect(box).toHaveValue("Hello\nthere");
    await userEvent.keyboard("{Enter}");
    await expect(args.onSend).toHaveBeenCalledWith("Hello\nthere");
    await expect(box).toHaveValue("");
  },
};
export const OnlySpaces: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "   {Enter}");
    await expect(args.onSend).not.toHaveBeenCalled();
  },
};
export const HiddenCharactersRefused: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const box = canvas.getByRole("textbox");
    await userEvent.click(box);
    await userEvent.paste("pay \u202Eme");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(canvas.getByRole("alert")).toBeVisible());
    await expect(box).toHaveAttribute("aria-invalid", "true");
    await expect(box).toHaveValue("pay \u202Eme");
    await expect(args.onSend).not.toHaveBeenCalled();
  },
};
export const WithSomethingBefore: Story = { args: { lead: <button type="button">Ask for money</button> } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
