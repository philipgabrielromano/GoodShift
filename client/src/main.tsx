import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(<App />);
rootEl.setAttribute("data-app-mounted", "true");

// Browser monitoring is loaded after the app has started, and only when this
// build was given a key (see lib/browserMonitoring.ts).
const browserMonitoringKey = import.meta.env.VITE_NR_BROWSER_LICENSE_KEY as string | undefined;
if (browserMonitoringKey) {
  void import("./lib/browserMonitoring")
    .then(({ startBrowserMonitoring }) => startBrowserMonitoring(browserMonitoringKey))
    .catch(() => {});
}
