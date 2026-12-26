// Sandbox for published pages. One policy, applied in two places: the viewer's
// <iframe sandbox> and the CSP `sandbox` directive on /p/:slug/raw. The CSP
// copy is what covers a raw page opened directly, outside the viewer.
//
// Never add `allow-same-origin`. Published pages are user content and must not
// share an origin with htmlbin's own pages.
export const DROP_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-downloads";

// Popups are allowed on a raw page so its target="_blank" links keep working.
// The new tab gets its own origin, so the page can't reach into it.
export const RAW_CSP = [
  `sandbox ${DROP_SANDBOX} allow-popups allow-popups-to-escape-sandbox`,
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'self' https:",
].join("; ");
