import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { me } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { ProfilePhoto } from "./ProfilePhoto.tsx";

const PHOTO = /\/v1\/me\/photo$/;
/** Drawn here: the book uses no picture from anywhere else. */
const picture = async (): Promise<File> => {
  const canvas = document.createElement("canvas");
  canvas.width = 120;
  canvas.height = 90;
  const ink = canvas.getContext("2d")!;
  ink.fillStyle = "#b9a7ff";
  ink.fillRect(0, 0, 120, 90);
  const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/png"));
  return new File([blob], "drawn.png", { type: "image/png" });
};

const meta = {
  title: "Sign-in and account/ProfilePhoto",
  component: ProfilePhoto,
  parameters: { world: { replies: [ok(PHOTO, me)] }, docs: { description: { component: "The member's own photo: pick, crop to a square, save or remove. Only the small square leaves the browser." } } },
  decorators: [width(460)],
  args: { profile: me, onSaved: fn() },
  argTypes: { profile: { control: false } },
} satisfies Meta<typeof ProfilePhoto>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SavesAChosenPhoto: Story = {
  name: "Saves a chosen photo",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.upload(canvas.getByLabelText("Add a photo"), await picture());
    await expect(await canvas.findByRole("img", { name: "Preview of your new photo" })).toHaveFocus();
    await userEvent.click(canvas.getByRole("button", { name: "Save photo" }));
    await waitFor(() => expect(args.onSaved).toHaveBeenCalled());
    await expect((asked.filter((a) => PHOTO.test(a.path))[0]!.body as { image: string }).image.length).toBeGreaterThan(100);
  },
};
export const NotAPicture: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.upload(canvas.getByLabelText("Add a photo"), new File(["hello"], "note.png", { type: "image/png" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const SavingRefused: Story = {
  parameters: { world: { replies: [refused(PHOTO, "RATE_LIMITED", 429)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.upload(canvas.getByLabelText("Add a photo"), await picture());
    await userEvent.click(await canvas.findByRole("button", { name: "Save photo" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const HasAPhoto: Story = { args: { profile: { ...me, photo: 1 } },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Remove photo" })).toHaveTextContent("Remove photo"); },
};
