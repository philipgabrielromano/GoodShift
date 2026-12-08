/**
 * What browser monitoring is allowed to send, kept apart from the agent so it
 * can be tested without a browser.
 *
 * The agent reports page addresses, the addresses of the requests a page
 * makes, and the text of script errors. This app handles employee data, so
 * every string is rewritten with these rules before it leaves the browser:
 * record IDs in addresses, query strings and e-mail addresses are removed.
 * They are a second layer: the agent already drops query strings from page
 * addresses, and no screen contents, clicks or keystrokes are collected at
 * all (see browserMonitoring.ts).
 */
export const OBFUSCATE_RULES: { regex: RegExp; replacement: string }[] = [
  // E-mail addresses, wherever they appear (an error message can quote one).
  { regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, replacement: "[email]" },
  // Query strings on addresses: /api/shifts?employee=42 -> /api/shifts
  { regex: /(https?:\/\/[^\s"'?#]+|\/api\/[^\s"'?#]*)\?[^\s"'#]*/g, replacement: "$1" },
  // UUIDs, then numeric path segments: /api/employees/42/shifts -> /api/employees/:id/shifts
  { regex: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, replacement: ":id" },
  { regex: /\/\d+(?=[/?#\s"']|$)/g, replacement: "/:id" },
];

/** Applies the rules the way the agent does: each one in order, to the whole string. */
export function obfuscate(text: string): string {
  return OBFUSCATE_RULES.reduce((value, rule) => value.replace(rule.regex, rule.replacement), text);
}
