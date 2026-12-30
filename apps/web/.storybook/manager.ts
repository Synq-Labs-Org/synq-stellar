import { addons } from "storybook/manager-api";
import { create } from "storybook/theming/create";

/** Only the dark theme exists. The warning is the book's name, so it is in the frame of every page. */
addons.setConfig({
  theme: create({ base: "dark", brandTitle: "<span>Sync components<small>Example data. No real money, no real passkey.</small></span>" }),
});
