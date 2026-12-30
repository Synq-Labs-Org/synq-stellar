/**
 * The component book: every component of the app on its own, over made-up data. Nothing here is built into the app.
 * Nothing leaves this computer: telemetry and notices are off, and the server process refuses any outside address.
 */
import type { StorybookConfig } from "@storybook/react-vite";

// Storybook has no switch for every call it makes (its "what's new" read is one), so the process refuses them all.
const reach = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { hostname, protocol } = new URL(input instanceof Request ? input.url : String(input));
  if (protocol === "data:" || protocol === "file:" || ["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return reach(input, init);
  return Promise.reject(new Error(`The component book calls nothing outside this computer (${hostname}).`));
};

const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.stories.tsx"],
  addons: ["@storybook/addon-docs", "@storybook/addon-a11y", "@storybook/addon-vitest"],
  core: { disableTelemetry: true, disableWhatsNewNotifications: true, enableCrashReports: false },
  features: { sidebarOnboardingChecklist: false, backgrounds: false },
  async viteFinal(vite) {
    // The app's dev server forwards these to a running API. The book never talks to one.
    if (vite.server) delete vite.server.proxy;
    if (vite.preview) delete vite.preview.proxy;
    return vite;
  },
};

export default config;
