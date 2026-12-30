/** The decorators stories share: the page the app puts a view in, and parameters for views that talk to the server. */
import type { Decorator, Parameters } from "@storybook/react-vite";
import type { World } from "./world.ts";

/** The tabs of a group, where the app gives the page the whole width and centres its own column. */
const GROUP_TABS = ["vault", "funding", "mandate", "strategies", "activity", "members", "chat", "map"];

/** The `<main>` the app draws a view in, without the sidebar. `tab` picks the app's width for that place. */
export const page = (tab = "home"): Decorator => (Story) => (
  <div className="shell book-page" data-tab={tab} data-group={GROUP_TABS.includes(tab) ? "" : undefined}><main id="main"><Story /></main></div>
);

/** A given width, for a part that sits in a column or a sidebar. */
export const width = (px: number): Decorator => (Story) => <div style={{ maxWidth: px }}><Story /></div>;

/**
 * A view that reads the server, on a docs page: each story in its own frame, so that each has its own stand-in server.
 * Use `parameters: view(world)` on a meta, or `parameters: { world }` on one story to change only the world.
 */
export const view = (world: World, height = 640): Parameters => ({
  world, layout: "fullscreen", docs: { story: { inline: false, iframeHeight: height } },
});
