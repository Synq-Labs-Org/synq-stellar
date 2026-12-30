/** The screens with example data, for looking at them in a browser. Never part of the app build. */
import "@fontsource-variable/geist";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { StrategyConsent } from "../../src/ui/strategies/consent.tsx";
import { Strategies } from "../../src/views/strategies/Strategies.tsx";
import * as f from "./fixtures.ts";

const view = new URLSearchParams(location.search).get("view");
const known = new Map([[f.contract("A"), { kind: "STRATEGY" as const, name: "Spectra principal token" }]]);

createRoot(document.getElementById("root")!).render(
  <main>
    <header className="page-head"><h1>Strategies</h1><span className="badge">Testnet</span></header>
    <StrategyConsent pools={[f.contract("A")]} kinds={known} />
    {view === "empty" ? <Strategies now={f.NOW} />
      : view === "unpriced" ? <Strategies now={f.NOW} {...f.all} holdings={f.ready(f.unpriced)} />
      : <Strategies now={f.NOW} {...f.all} />}
  </main>,
);
