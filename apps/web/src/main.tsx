import "./lib/csp-setup.ts";
import "@fontsource-variable/geist";
// The shared styles come first: each area's file is imported by its component and builds on them.
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { framed } from "./lib/framed.ts";

createRoot(document.getElementById("root")!).render(framed()
  ? <p className="pad" role="alert">Sync does not work inside another page. <a href={location.href} target="_blank" rel="noopener noreferrer">Open it in its own tab.</a></p>
  : <StrictMode><App /></StrictMode>);
