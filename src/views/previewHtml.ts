// SEO content page — target query cluster 1.4: "preview html online /
// test html online". Tool page: a client-side HTML previewer with a
// "publish as a permanent link" path. App-chrome document style (pure
// white, 720px column). Indexable: no robots noindex meta.

import type { Bindings } from "../types";
import { httpMemo, pageFoot, pageHead } from "./chrome";
import { STYLE_INLINE } from "../styles";

const TITLE = "Preview HTML online — test HTML in your browser";
const DESCRIPTION =
  "Paste HTML and preview it instantly in your browser. Free, no signup, nothing uploaded — then publish the same HTML as a permanent link.";
const PATH = "/preview-html";

const SAMPLE_HTML = `<!doctype html>
<html>
  <head>
    <style>
      body { font-family: sans-serif; padding: 24px; }
      h1 { color: #111; }
    </style>
  </head>
  <body>
    <h1>Hello, preview</h1>
    <p>Edit the HTML on the left and press Render.</p>
  </body>
</html>`;

const FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Does the preview upload my HTML anywhere?",
    a: "No. The preview renders entirely in your browser from the text you paste. Nothing is sent to any server when you press Render.",
  },
  {
    q: "How is this different from other HTML preview tools?",
    a: "The preview is the same, but what happens next is not. Most tools keep your code in the URL, which breaks on large pages. Here you can publish the exact HTML you just previewed as a permanent, versioned link.",
  },
  {
    q: "Can I preview HTML with external images or scripts?",
    a: "Yes. The preview is a real browser document, so anything the file loads from public https URLs will load. Your own browser is the renderer — if it works here, it works when published.",
  },
  {
    q: "Is there a size limit?",
    a: "The preview itself has no real limit beyond your browser's comfort. Publishing caps at 2 MB per page.",
  },
  {
    q: "Do I need an account to preview?",
    a: "No. Previewing is free with no signup and no account. Publishing a permanent link uses the same one-time GitHub verification as the rest of htmlbin.",
  },
  {
    q: "Can I preview HTML someone else sent me?",
    a: "Yes — paste the source and render it. Rendering in a sandboxed frame means scripts cannot reach this page or your tabs.",
  },
];

export function previewHtmlPage(env: Bindings): string {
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
      { k: "re", v: "preview html online", em: true },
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
    <h1>Preview HTML online</h1>
    <p class="lede">
      Paste HTML below and see it rendered instantly. Nothing
      uploads; the preview never leaves your browser.
    </p>

    <h2>The previewer</h2>
    <form id="preview-form">
      <label class="mono" for="html-input">HTML source</label>
      <textarea
        id="html-input"
        class="code-input"
        rows="14"
        spellcheck="false"
        autocomplete="off"
      >${escapeHtml(SAMPLE_HTML)}</textarea>
      <p>
        <button type="submit" class="btn">Render preview</button>
      </p>
    </form>
    <div class="preview-frame-wrap">
      <p class="mono" id="preview-status">Rendered output</p>
      <iframe
        id="preview-frame"
        title="HTML preview"
        sandbox="allow-scripts allow-modals"
        srcdoc="${escapeAttr(SAMPLE_HTML)}"
      ></iframe>
    </div>
    <script>
      (function () {
        var form = document.getElementById("preview-form");
        var input = document.getElementById("html-input");
        var frame = document.getElementById("preview-frame");
        var status = document.getElementById("preview-status");
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          frame.srcdoc = input.value;
          status.textContent =
            "Rendered " +
            input.value.length +
            " bytes, " +
            new Date().toLocaleTimeString();
        });
      })();
    </script>

    <h2>From preview to link</h2>
    <p>
      A preview only exists in your tab. When the page is right, publish
      it and the preview becomes a permanent link — same HTML, now with a
      public URL you can send anyone. Publishing again updates the page
      in place, so the link you already shared keeps working.
    </p>
    <p>
      Your agent publishes through the same path as everything else on
      htmlbin: one GitHub verification, then a token. From a terminal:
    </p>
    <pre><code>curl -X POST https://htmlbin.dev/api/drops \
  -H "Authorization: Bearer hb_your_token" \
  -H "Content-Type: application/json" \
  -d @page.json</code></pre>
    <p>
      The full protocol is documented at
      <a href="/api/onboard">/api/onboard</a>.
    </p>

    <h2>Frequently asked questions</h2>
    ${faqHtml}

    <h2>Related</h2>
    <ul>
      <li><a href="/host-html-free">Host an HTML file online for free</a></li>
      <li><a href="/share-html-file">Share an HTML file as a link</a></li>
      <li><a href="/how-to-share-html">How to share an HTML file</a></li>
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
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/\n/g, "&#10;");
}
