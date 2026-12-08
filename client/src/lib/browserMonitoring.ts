/**
 * New Relic browser monitoring: how long pages take to load in real browsers,
 * script errors, and how long the page's own requests take.
 *
 * Off unless VITE_NR_BROWSER_LICENSE_KEY is set when the client is built.
 * main.tsx loads this file only in that case, so an unconfigured build does
 * not even download the agent.
 *
 * Only the modules listed in `features` are included. Deliberately left out:
 * session replay (a recording of the screen), session traces, click and
 * keystroke tracking (generic events, page actions) and log forwarding. No
 * cookies are set, and no tracing headers are added to the app's requests.
 * Strings are rewritten by OBFUSCATE_RULES before they are sent.
 *
 * The application and account IDs identify where the data goes and are not
 * secret. The license key is a browser key, sent to every visitor by design;
 * it is kept out of the repository only so it can be changed without a commit.
 */
import { Agent } from "@newrelic/browser-agent/loaders/agent";
import { Ajax } from "@newrelic/browser-agent/features/ajax";
import { JSErrors } from "@newrelic/browser-agent/features/jserrors";
import { Metrics } from "@newrelic/browser-agent/features/metrics";
import { PageViewEvent } from "@newrelic/browser-agent/features/page_view_event";
import { PageViewTiming } from "@newrelic/browser-agent/features/page_view_timing";
import { SoftNav } from "@newrelic/browser-agent/features/soft_navigations";
import { OBFUSCATE_RULES } from "./browserMonitoringRules";

const ACCOUNT_ID = "8807934";
const APPLICATION_ID = "1431977399";   // "GoodShift (browser)" in New Relic
const BEACON = "bam.nr-data.net";

export function startBrowserMonitoring(licenseKey: string): void {
  try {
    new Agent({
      info: { beacon: BEACON, errorBeacon: BEACON, licenseKey, applicationID: APPLICATION_ID, sa: 1 },
      loader_config: { accountID: ACCOUNT_ID, trustKey: ACCOUNT_ID, agentID: APPLICATION_ID, licenseKey, applicationID: APPLICATION_ID },
      init: {
        privacy: { cookies_enabled: false },
        distributed_tracing: { enabled: false },
        ajax: { deny_list: [BEACON] },
        session_replay: { enabled: false },
        session_trace: { enabled: false },
        obfuscate: OBFUSCATE_RULES,
      },
      features: [PageViewEvent, PageViewTiming, JSErrors, Ajax, Metrics, SoftNav],
    });
  } catch {
    // Monitoring must never be the reason the app fails to start.
  }
}
