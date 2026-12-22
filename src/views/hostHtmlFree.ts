// SEO content page — target query cluster 1.1: "host html file online free".
// App-chrome document style (pure white, 720px column). Indexable: no
// robots noindex meta.

import type { Bindings } from "../types";
import { httpMemo, pageFoot, pageHead } from "./chrome";
import { STYLE_INLINE } from "../styles";

const TITLE = "Host an HTML file online free — htmlbin";
const DESCRIPTION =
  "Publish an HTML file as a public URL with htmlbin. Free, no build step, no dashboard — one GitHub verification, then your agent posts HTML via API.";
const PATH = "/host-html-free";

const FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Is htmlbin really free?",
    a: "Yes. htmlbin has no billing and no paid tier, so hosting an HTML file costs nothing. Each page can be up to 2 MB, and an account can hold 500 pages.",
  },
  {
    q: "Do I need to create an account?",
    a: "Publishing needs a one-time human step: you sign in with GitHub once, and your agent keeps a token from then on. There is no dashboard to visit, and nobody opening your links needs an account.",
  },
  {
    q: "Can I update a page after it is live?",
    a: "Yes. Publishing to the same page again creates a new version at the same URL, so links you already shared keep working.",
  },
  {
    q: "What can I put in the HTML?",
    a: "Any self-contained HTML works as written, including inline CSS and JavaScript. Images, fonts, and scripts loaded from public https URLs keep loading.",
  },
  {
    q: "Is my page public?",
    a: "Yes. Anyone with the link can open it; there is no viewer login. If a page should not be public, you can protect it with a passcode.",
  },
  {
    q: "Can I delete a page?",
    a: "Yes. Deleting removes the page and all its versions, and it cannot be undone.",
  },
];

export function hostHtmlFreePage(env: Bindings): string {
  const PUBLIC_URL = env.PUBLIC_URL;
  const HOST = stripScheme(PUBLIC_URL);
  const date = new Date().toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQS.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  });

  const faqHtml = FAQS.map(
    (f) => /* html */ `
      <h3>${escapeHtml(f.q)}</h3>
      <p>${escapeHtml(f.a)}</p>`
  ).join("\n");

  const memo = httpMemo({
    verb: "GET",
    path: PATH,
    rows: [
      { k: "host", v: HOST },
      { k: "re", v: "host html file online free", em: true },
      { k: "date", v: date },
    ],
  });

  return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${escapeHtml(TITLE)}</title>
<meta name="description" content="${escapeHtml(DESCRIPTION)}" />
<link rel="canonical" href="${escapeHtml(PUBLIC_URL)}${PATH}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${escapeHtml(TITLE)}" />
<meta property="og:description" content="${escapeHtml(DESCRIPTION)}" />
<meta property="og:url" content="${escapeHtml(PUBLIC_URL)}${PATH}" />
<meta property="og:image" content="${escapeHtml(PUBLIC_URL)}/og.png" />
<meta property="og:image:type" content="image/png" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(TITLE)}" />
<meta name="twitter:description" content="${escapeHtml(DESCRIPTION)}" />
<meta name="twitter:image" content="${escapeHtml(PUBLIC_URL)}/og.png" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<script type="application/ld+json">${jsonLd}</script>
${STYLE_INLINE}
<script src="/sentry.js" defer></script>
<link rel="preload" as="font" type="font/woff2" href="/fonts/Geist-700.woff2" crossorigin="anonymous" />
<link rel="preload" as="font" type="font/woff2" href="/fonts/GeistMono-500.woff2" crossorigin="anonymous" />
</head>
<body>
${pageHead({ verb: "GET", path: PATH })}
<main>
  ${memo}
  <hr class="rule" />
  <section class="body">
    <h1>Host an HTML file online for free</h1>
    <p class="lede">
      Hand htmlbin an HTML file and get a public URL back. No build step,
      no server to configure, no dashboard to learn.
    </p>

    <h2>How it works</h2>
    <ol>
      <li>
        <strong>Connect once.</strong> Your agent starts the device-code
        flow and you <a href="/verify">sign in with GitHub</a> a single
        time. The agent keeps a token from then on; you never repeat this step.
      </li>
      <li>
        <strong>Publish the file.</strong> The agent sends your HTML to
        <code>/api/drops</code> with its token. The HTML travels as JSON,
        so any file up to 2 MB works.
      </li>
      <li>
        <strong>Share the URL.</strong> You get a public link like
        <code>${escapeHtml(HOST)}/p/abc123</code>. It is permanent,
        versioned, and opens in any browser.
      </li>
    </ol>
    <p>From a terminal with a token, the whole publish is one request:</p>
    <pre><code>curl -X POST https://htmlbin.dev/api/drops \
  -H "Authorization: Bearer hb_your_token" \
  -H "Content-Type: application/json" \
  -d @page.json</code></pre>
    <p>
      where <code>page.json</code> holds
      <code>{"title": "My page", "html": "&lt;!doctype html&gt;..."}</code>.
      The response includes the public URL for the new page. The full
      protocol is documented at <a href="/api/onboard">/api/onboard</a>.
    </p>

    <h2>What it costs</h2>
    <p>
      Nothing. There is no billing in htmlbin and no paid tier, so hosting
      an HTML file is free in the plain sense: the price is zero, not a
      trial. The honest limits are the technical ones — 2 MB per page and
      500 pages per account.
    </p>

    <h2>What you can publish</h2>
    <p>Anything that fits in one self-contained HTML file:</p>
    <ul>
      <li>Prototypes and mockups you built by hand</li>
      <li>Pages an AI assistant generated for you</li>
      <li>Reports and one-pagers you want to circulate</li>
      <li>Demos you need a link for, not a deployment</li>
    </ul>
    <p>
      Inline CSS and JavaScript run as written. If your page loads images,
      fonts, or scripts from elsewhere, keep those on public
      <code>https</code> URLs and they will keep loading.
    </p>

    <h2>Updating and deleting</h2>
    <p>
      Publishing to the same page again mints a new version at the same
      URL, so links you already sent keep working while the content moves
      forward. Deleting removes the page and all of its versions; that
      cannot be undone.
    </p>

    <h2>Frequently asked questions</h2>
    ${faqHtml}

    <h2>Related</h2>
    <ul>
      <li><a href="/share-html-file">Share an HTML file as a link</a></li>
      <li><a href="/api/onboard">Agent onboarding: /api/onboard</a></li>
      <li><a href="/">htmlbin home</a></li>
    </ul>
  </section>
</main>
${pageFoot(HOST)}
</body>
</html>`;
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//, "");
}
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
