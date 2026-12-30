/**
 * The app as built, for the browser journey in asset-groups-run.ts only: the group contract code it may sign for is the
 * simulated chain's, handed in by that script, and what the app reads from the network itself is asked of that chain too.
 * Never part of the app build.
 */
import "@fontsource-variable/geist";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App.tsx";
import { NODE_URL } from "../../src/lib/chain-read.ts";
import { setAssetPins, type AssetPins } from "../../src/lib/asset-groups-check.ts";

import { setAgentPublicKey } from "../../src/lib/pins.ts";

setAssetPins(JSON.parse((import.meta as unknown as { env: { VITE_SIMULATED_ASSET_PINS: string } }).env.VITE_SIMULATED_ASSET_PINS) as AssetPins);
const simAgent = (import.meta as unknown as { env: { VITE_AGENT_PUBLIC_KEY?: string } }).env.VITE_AGENT_PUBLIC_KEY;
if (simAgent) setAgentPublicKey(simAgent);
// The script answers this address from the simulated chain; nothing here reaches the real network.
const real = window.fetch.bind(window);
window.fetch = (input, init) => real(input === NODE_URL ? "/sim-node" : input, init);
createRoot(document.getElementById("root")!).render(<App />);
