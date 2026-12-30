import "@fontsource-variable/geist";
// The shared styles come first, then every area file. In the app a part gets its styles from the screen that
// holds it; shown alone it would have none, so the book loads them all.
import "../src/styles.css";
import "../src/styles/entry.css";
import "../src/styles/decisions.css";
import "../src/styles/money.css";
import "../src/styles/strategies.css";
import "../src/styles/activity.css";
import "../src/styles/account.css";
import "../src/styles/shell.css";
import "../src/styles/sidebar.css";
import "../src/styles/people.css";
import "../src/styles/chat.css";
import "../src/styles/wallet.css";
import "../src/styles/review.css";
import "../src/styles/setup.css";
import "../src/styles/business.css";
import "../src/styles/orbit.css";
import "../src/views/contacts/contacts.css";
import "../src/views/new-group/new-group.css";
import "./book.css";
import { DocsContainer, type DocsContainerProps } from "@storybook/addon-docs/blocks";
import type { Preview } from "@storybook/react-vite";
import { themes } from "storybook/theming";
import { applyMotion, type Motion } from "./motion.ts";
import { enter, unanswered, type Network, type World } from "./world.ts";

const Warning = () => <p className="book-warning">Example data. No real money, no real passkey.</p>;

const Docs = ({ children, ...props }: DocsContainerProps & { children?: React.ReactNode }) => (
  <DocsContainer {...props} theme={themes.dark}><Warning />{children}</DocsContainer>
);

const preview: Preview = {
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    controls: { expanded: true, matchers: { date: /(At|Date)$/ } },
    options: { storySort: { order: ["UI", "Contacts", "Wallet and payments", "Sign-in and account", "New group", "Business", "Strategies", "Groups", "App"] } },
    docs: { container: Docs, theme: themes.dark },
    // A real accessibility finding fails the test.
    a11y: { test: "error" },
    viewport: {
      options: {
        phone: { name: "Phone (390)", styles: { width: "390px", height: "844px" }, type: "mobile" },
        tablet: { name: "Tablet (1024)", styles: { width: "1024px", height: "768px" }, type: "tablet" },
        desktop: { name: "Desktop (1440)", styles: { width: "1440px", height: "900px" }, type: "desktop" },
      },
    },
  },
  globalTypes: {
    motion: {
      description: "Reduced motion",
      toolbar: { title: "Reduced motion", icon: "lightning", dynamicTitle: true, items: [
        { value: "system", title: "Motion: as the computer says" }, { value: "on", title: "Reduced motion: on" }, { value: "off", title: "Reduced motion: off" },
      ] },
    },
    network: {
      description: "What the stand-in server does",
      toolbar: { title: "Network", icon: "transfer", dynamicTitle: true, items: [
        { value: "normal", title: "Network: normal" }, { value: "slow", title: "Network: slow" }, { value: "failing", title: "Network: failing" },
      ] },
    },
  },
  initialGlobals: { motion: "system", network: "normal" },
  async beforeEach({ parameters, globals }) {
    const leave = enter((parameters.world ?? {}) as World, globals.network as Network);
    const move = applyMotion(globals.motion as Motion);
    await document.fonts.ready;
    return () => { move(); leave(); };
  },
  // A story answers what its component asks: a request left over is a mistake in the story's data.
  afterEach({ globals }) {
    if (globals.network === "normal" && unanswered.length) throw new Error(`No answer in this story for: ${[...new Set(unanswered)].join(", ")}`);
  },
  decorators: [
    (Story, { viewMode }) => (viewMode === "story" ? <><Story /><Warning /></> : <Story />),
  ],
};

export default preview;
