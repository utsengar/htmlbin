// What error monitoring may see. By default the SDK attaches request headers,
// bodies and full URLs to a sample of requests, and ours carry API tokens,
// passcodes, stored keys and sign-in codes. We keep the method, path, status
// and timing, which is what an error report needs.

import * as Sentry from "@sentry/cloudflare";

const DROP_KEY_RE = /^(url\.query|http\.query|query_string|url\.fragment|http\.fragment|http\.request\.header\..*)$/;

export function monitoringOptions(dsn: string | undefined) {
  return {
    dsn,
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
    integrations: [
      Sentry.httpServerIntegration({ maxRequestBodySize: "none" }),
      Sentry.requestDataIntegration({
        include: { cookies: false, data: false, headers: false, ip: false, query_string: false, url: false },
      }),
    ],
    beforeSend: scrubEvent,
    beforeSendTransaction: scrubEvent,
  };
}

function scrubEvent<T extends Sentry.Event>(event: T): T {
  for (const part of ["request", "contexts", "breadcrumbs", "spans", "extra", "exception"] as const)
    scrub(event[part]);
  if (event.transaction) event.transaction = scrubText(event.transaction);
  if (event.message) event.message = scrubText(event.message);
  return event;
}

function scrub(node: unknown, depth = 0): void {
  if (!node || typeof node !== "object" || depth > 8) return;
  const o = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) {
    if (DROP_KEY_RE.test(k)) delete o[k];
    else if (typeof v === "string") o[k] = scrubText(v);
    else scrub(v, depth + 1);
  }
}

// Drop everything after "?" in an address, and codes that are part of a path.
const scrubText = (s: string) =>
  s
    .replace(/((?:https?:\/\/|(?:^|\s)\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/g, "$1")
    .replace(/(\/connect\/)[A-Za-z0-9]{32}\b/g, "$1:code");
