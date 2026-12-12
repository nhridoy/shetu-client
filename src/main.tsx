import React from "react";
import ReactDOM from "react-dom/client";
import App from "@/App";
import { installLogForwarding } from "@/lib/logging/logging";
// Terminal fonts offered in Settings; bundled so they work without being installed.
// shortcut: fontsource CSS also ships unused .woff copies (~4.8 MB); hand-written woff2-only
// @font-face rules if app size matters.
import "@fontsource/cascadia-code/400.css";
import "@fontsource/cascadia-code/700.css";
import "@fontsource/fira-code/400.css";
import "@fontsource/fira-code/700.css";
import "@fontsource/iosevka/400.css";
import "@fontsource/iosevka/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import "@fontsource/source-code-pro/400.css";
import "@fontsource/source-code-pro/700.css";
import "@fontsource/ubuntu-mono/400.css";
import "@fontsource/ubuntu-mono/700.css";
import "@fontsource/victor-mono/400.css";
import "@fontsource/victor-mono/700.css";
import "./index.css";

installLogForwarding();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
