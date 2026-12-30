/**
 * The app as built, for the browser journey in run.ts only: the payment contracts it may sign for are the simulated
 * chain's, handed in by that script. Never part of the app build.
 */
import "@fontsource-variable/geist";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App.tsx";
import { setPaymentPins, type Pins } from "../../src/lib/pins.ts";

setPaymentPins(JSON.parse((import.meta as unknown as { env: { VITE_SIMULATED_PINS: string } }).env.VITE_SIMULATED_PINS) as Pins);
createRoot(document.getElementById("root")!).render(<App />);
