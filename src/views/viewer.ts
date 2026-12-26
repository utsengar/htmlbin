import type { Bindings, Drop, VersionSummary } from "../types";
import { httpMemo, pageHead } from "./chrome";
import { STYLE_INLINE } from "../styles";
import { DROP_SANDBOX } from "../sandbox";
import { LIVE_LIMITS } from "../live";

export function viewerPage(
  env: Bindings,
  drop: Drop,
  state: {
    unlocked: boolean;
    locked: boolean;
    versions: VersionSummary[];
    viewVersion: number;
    authorLogin: string | null;
  }
): string {
  const title = escapeHtml(drop.title);
  const description = escapeHtml(drop.description);
  const slug = escapeHtml(drop.slug);
  const updated = new Date(drop.updated_at).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  if (state.locked && !state.unlocked) {
    return passcodeGatePage(env, drop, { error: null });
  }

  const total = drop.latest_version;
  const current = state.viewVersion;
  const isLatest = current === total;

  // Title format: <title trimmed to 15 words> - <slug> - htmlbin.dev.
  // Used for both the HTML <title> and og:title so social unfurls show
  // the human-meaningful name first, the slug for disambiguation, and
  // the brand last.
  const titleShort = escapeHtml(truncateWords(drop.title, 15));
  const HOST = stripScheme(env.PUBLIC_URL);
  const pageTitle = `${titleShort} - ${slug} - ${HOST}`;
  const currentVersionRow = state.versions.find((v) => v.version === current);
  const contextText = currentVersionRow?.context ?? null;
  const versionsJson = JSON.stringify(
    state.versions.map((v) => ({
      version: v.version,
      created_at: v.created_at,
      has_context: v.has_context,
    }))
  );

  const author = state.authorLogin
    ? `<a href="https://github.com/${escapeHtml(state.authorLogin)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(state.authorLogin)}</a>'s agent`
    : `an agent`;

  const answersNote = drop.responses_enabled
    ? `answers you send on this page go to the author and are kept for up to ${LIVE_LIMITS.response_retention_days} days. never enter passwords or card numbers.`
    : "";

  // The version pill is intentionally subtle — small mono chip in the
  // viewer-bar. Click reveals the picker. Context disclosure sits beside it.
  return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${pageTitle}</title>
<meta name="description" content="${description || `htmlbin drop: ${title}`}" />
<meta name="robots" content="noindex" />
<!-- Open Graph: per-drop card. Slug + version + date in the SVG; title/description here. -->
<meta property="og:type" content="article" />
<meta property="og:title" content="${pageTitle}" />
<meta property="og:description" content="${description || `htmlbin drop · v${total} · updated ${updated}`}" />
<meta property="og:url" content="${escapeHtml(env.PUBLIC_URL)}/p/${slug}" />
<meta property="og:image" content="${escapeHtml(env.PUBLIC_URL)}/p/${slug}/og.png" />
<meta property="og:image:type" content="image/png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="htmlbin drop /p/${slug}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${pageTitle}" />
<meta name="twitter:description" content="${description || `htmlbin drop · v${total} · updated ${updated}`}" />
<meta name="twitter:image" content="${escapeHtml(env.PUBLIC_URL)}/p/${slug}/og.png" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
${STYLE_INLINE}
<script src="/sentry.js" defer></script>
<!-- Self-hosted Geist + Geist Mono. @font-face is inlined in the <style> above. -->
<link rel="preload" as="font" type="font/woff2" href="/fonts/Geist-600.woff2" crossorigin="anonymous" />
<link rel="preload" as="font" type="font/woff2" href="/fonts/GeistMono-500.woff2" crossorigin="anonymous" />
<style>
  /* viewer is full-bleed; override the default body */
  html, body { height: 100%; }
  body { display: flex; flex-direction: column; }

  .viewer-bar { position: relative; z-index: 5; }
  .vchip {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--bg-2); border: 1px solid var(--rule);
    border-radius: 4px;
    padding: 3px 8px;
    font: 500 11.5px/1 var(--mono);
    color: var(--ink-2);
    cursor: pointer;
    transition: border-color 0.12s, color 0.12s;
  }
  .vchip:hover { border-color: var(--red); color: var(--red); }
  .vchip .of { color: var(--ink-softer); margin: 0 1px; }
  /* An old version tints its own number, instead of a banner over the page. */
  .vchip:not(.latest) { background: var(--old-bg); border-color: var(--old-rule); color: var(--old); }
  .vchip:not(.latest) .of { color: inherit; }
  .vchip:not(.latest)::after { content: "old"; }
  .ctx-toggle {
    background: transparent; border: 1px solid var(--rule);
    color: var(--ink-soft);
    padding: 3px 8px; border-radius: 4px;
    font: 500 11.5px/1 var(--mono);
    cursor: pointer;
    text-decoration: none;
    transition: border-color 0.12s, color 0.12s;
  }
  .ctx-toggle:hover { border-color: var(--red); color: var(--red); }
  .ctx-toggle[hidden] { display: none; }

  .vmenu {
    position: absolute; top: calc(100% + 4px); right: 18px;
    max-width: calc(100vw - 28px);
    background: var(--bg);
    border: 1px solid var(--rule);
    border-radius: calc(var(--r-sm) + 6px); /* item radius + padding, so the corners stay parallel */
    box-shadow: 0 8px 24px -8px #00000018;
    min-width: 280px; max-height: 60vh; overflow: auto;
    padding: 6px;
    display: none;
  }
  .vmenu.open { display: block; }
  .vmenu .v-item {
    /* Fixed columns, so dates and tags line up from row to row whether
       or not a version carries both tags. */
    display: grid; grid-template-columns: 4ch 1fr 40px 48px;
    gap: 8px; align-items: center; white-space: nowrap;
    padding: 8px 10px;
    border-radius: var(--r-sm);
    text-decoration: none;
    font-family: var(--mono); font-size: 12px;
    color: var(--ink-2);
  }
  .vmenu .v-item:hover { background: var(--bg-2); }
  .vmenu .v-item.current { background: var(--bg-2); color: var(--ink); }
  .vmenu .v-item .num { color: var(--red); font-weight: 500; }
  .vmenu .v-item .when { color: var(--ink-softer); }
  .vmenu .v-item .latest-tag {
    grid-column: 4; text-align: center; padding: 1px 0;
    background: var(--ink); color: var(--bg);
    border-radius: 3px; font-size: 9.5px; letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .vmenu .v-item .ctx-tag {
    grid-column: 3; text-align: center; padding: 1px 0;
    background: var(--bg-3); color: var(--ink-soft);
    border-radius: 3px; font-size: 9.5px;
  }

  .ctx-panel {
    background: var(--bg-2); border-bottom: 1px solid var(--rule);
    padding: 14px 18px;
    font: 13px/1.6 var(--mono);
    color: var(--ink-2);
    white-space: pre-wrap; word-wrap: break-word;
    max-height: 240px; overflow: auto;
    display: none;
  }
  .ctx-panel.open { display: block; }
  .ctx-panel .ctx-label {
    display: block;
    font: 500 10.5px/1 var(--mono);
    color: var(--ink-soft);
    letter-spacing: 0.08em; text-transform: uppercase;
    margin-bottom: 8px;
  }

  /* UGC note — reinforces htmlbin is the host, not the author. Visible
     but quiet; sits between the viewer-bar and the iframe. */
  .ugc-note {
    padding: 4px 18px;
    background: var(--bg);
    border-bottom: 1px solid var(--rule);
    font: 11.5px/1.4 var(--mono);
    color: var(--ink-softer);
    letter-spacing: 0.01em;
  }
  .ugc-note a {
    color: var(--ink-soft);
    text-decoration: underline;
    text-decoration-color: var(--rule);
    text-underline-offset: 2px;
  }
  .ugc-note a:hover { color: var(--red); text-decoration-color: var(--red); }

  /* .viewer-bar drops to a 14px gutter here; everything stacked with it
     has to follow or the left edge steps in and out. */
  @media (max-width: 720px) {
    .ctx-panel { padding-left: 14px; padding-right: 14px; }
    /* The byline is repeated in the details panel. Where answers go is not:
       people have to see that before they send any. */
    .ugc-note:not(.collects), .ugc-note .by { display: none; }
    .ugc-note { padding-left: 14px; padding-right: 14px; }
  }
</style>
</head>
<body>
<header class="viewer-bar">
  <a href="/" class="wordmark" title="htmlbin home">htmlbin</a>
  <span class="sep">/</span>
  <div class="title">${title}</div>
  ${description ? `<span class="sep desc-sep">·</span><div class="desc">${description}</div>` : ""}
  ${isLatest ? "" : `<button class="old-tag" id="oldTag" type="button" aria-label="Version ${current} is an old version. Show details" aria-controls="details">v${current} old</button>`}
  <button class="more" id="more" type="button" aria-label="Page details" aria-expanded="false" aria-controls="details">
    <svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="4" cy="10" r="1.6"/><circle cx="10" cy="10" r="1.6"/><circle cx="16" cy="10" r="1.6"/></svg>
  </button>
  <!-- Inline controls on desktop, the panel behind #more on phones. -->
  <div class="right" id="details">
    <div class="about">
      <strong>${title}</strong>
      ${description ? `<p>${description}</p>` : ""}
      <p>Content by ${author}, hosted on <a href="/">htmlbin</a>.</p>
    </div>
    ${state.locked ? `<form method="POST" action="/p/${slug}/lock" class="lock-form"><button type="submit" class="lock-pill" aria-label="re-lock this drop"><span class="k">Passcode</span><span class="lock-state">unlocked</span><span class="lock-action">lock</span></button></form>` : ""}
    <span class="updated"><span class="k">Updated</span>${updated}</span>
    <button class="vchip ${isLatest ? "latest" : ""}" id="vchip" aria-haspopup="true">
      <span class="k">Version</span>v${current}<span class="of">/</span>${total}
    </button>
    <div class="vmenu" id="vmenu" role="listbox"></div>
    ${isLatest ? "" : `<a class="to-latest" href="/p/${slug}"><span class="k">Newer version available</span>view latest →</a>`}
    <button class="ctx-toggle" id="ctxToggle" ${
      contextText ? "" : "hidden"
    } title="Show the context this version was built with"><span class="k">Context</span><span class="ctx-word">context</span></button>
    <a href="/p/${slug}/raw${isLatest ? "" : `?v=${current}`}" target="_blank" rel="noreferrer"><span class="k">Source</span>raw →</a>
  </div>
</header>
<div class="ugc-note${answersNote ? " collects" : ""}" title="htmlbin hosts user-authored HTML. Content is authored by an agent, not by htmlbin.">
  <span class="by">content authored by ${author}, hosted on <a href="/">htmlbin</a>.</span>${answersNote ? ` ${answersNote}` : ""}
</div>
<script>
// The frame can load before the script below arrives, so hold its messages.
const early = [];
const holdEarly = (e) => early.push(e);
window.addEventListener('message', holdEarly);
</script>
<iframe class="canvas"
        src="/p/${slug}/raw${isLatest ? "" : `?v=${current}`}"
        title="${title}"
        sandbox="${DROP_SANDBOX}"></iframe>
${
  contextText
    ? /* html */ `<div class="ctx-panel" id="ctxPanel">
    <span class="ctx-label">Context for v${current}</span>${escapeHtml(contextText)}</div>`
    : ""
}

<script>
(function () {
  const versions = ${versionsJson};
  const slug = ${JSON.stringify(slug)};
  const viewing = ${current};

  // --- version picker ---
  const chip = document.getElementById('vchip');
  const menu = document.getElementById('vmenu');
  if (chip && menu) {
    // Built on first click: formatting even one date is slow on old devices.
    const buildMenu = () => versions.forEach(v => {
      const a = document.createElement('a');
      a.href = '/p/' + slug + (v.version === ${total} ? '' : '?v=' + v.version);
      a.className = 'v-item' + (v.version === viewing ? ' current' : '');
      const when = new Date(v.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      a.innerHTML =
        '<span class="num">v' + v.version + '</span>' +
        '<span class="when">' + when + '</span>' +
        (v.has_context ? '<span class="ctx-tag">+ ctx</span>' : '') +
        (v.version === ${total} ? '<span class="latest-tag">latest</span>' : '');
      menu.appendChild(a);
    });
    chip.addEventListener('click', buildMenu, { once: true });
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.classList.toggle('open');
    });
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target)) menu.classList.remove('open');
    });
  }

  // --- live pages ---
  // The page can't call htmlbin itself, so it asks us (see /page.js). We
  // accept two requests, both limited to this drop, and only from the frame.
  const frame = document.querySelector('iframe.canvas');
  const acceptsResponses = ${drop.responses_enabled ? "true" : "false"};
  const onMessage = async (e) => {
    const m = e.data;
    if (e.source !== frame.contentWindow || !m || m.htmlbin !== 1) return;
    const reply = (r) => e.source.postMessage({ htmlbin: 1, id: m.id, ...r }, '*');
    const refuse = (code, message) => reply({ error: { code, message } });
    // A click inside the frame counts as activity here too.
    const active = !navigator.userActivation || navigator.userActivation.isActive;
    const headers = { 'X-Htmlbin-Viewer': '1', 'X-Htmlbin-Active': active ? '1' : '0' };
    try {
      let res;
      if (m.type === 'respond') {
        // Without the notice above, visitors don't know where answers go.
        if (!acceptsResponses) return refuse('responses_disabled', "This page isn't accepting responses.");
        if (!active) return refuse('needs_click', 'Click or type on the page first.');
        res = await fetch('/p/' + slug + '/responses', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: viewing, data: m.data }),
        });
      } else if (m.type === 'data') {
        const qs = new URLSearchParams(m.params || {}).toString();
        res = await fetch('/p/' + slug + '/data/' + encodeURIComponent(String(m.name)) + (qs ? '?' + qs : ''), { headers });
      } else return;
      const body = await res.json();
      reply(res.ok ? { result: body } : { error: body.error });
    } catch {
      refuse('network', 'Could not reach the server. Try again.');
    }
  };
  window.removeEventListener('message', holdEarly);
  window.addEventListener('message', onMessage);
  early.forEach(onMessage);

  // --- details panel (phones) ---
  const bar = document.querySelector('.viewer-bar');
  const more = document.getElementById('more');
  const setDetails = (open) => {
    bar.classList.toggle('open', open);
    more.setAttribute('aria-expanded', String(open));
    if (!open && menu) menu.classList.remove('open');
  };
  more.addEventListener('click', () => setDetails(!bar.classList.contains('open')));
  const oldTag = document.getElementById('oldTag');
  if (oldTag) oldTag.addEventListener('click', () => more.click());
  // Taps inside the drop never reach this document, so while the panel is
  // open the bar's ::after covers the page and those taps land on the bar.
  bar.addEventListener('click', (e) => { if (e.target === bar) setDetails(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !bar.classList.contains('open')) return;
    setDetails(false);
    more.focus();
  });

  // --- context disclosure ---
  const tog = document.getElementById('ctxToggle');
  const pan = document.getElementById('ctxPanel');
  if (tog && pan) {
    // The panel is sent after the iframe so up to 64 KB of context can't
    // delay the drop. On first open it moves above the iframe, where it is
    // shown and read. Never move the iframe: that reloads the drop.
    tog.addEventListener('click', () => {
      document.querySelector('iframe.canvas').before(pan);
    }, { once: true });
    tog.addEventListener('click', () => {
      pan.classList.toggle('open');
      tog.classList.toggle('open');
      setDetails(false);
    });
  }

})();
</script>
</body>
</html>`;
}

export function passcodeGatePage(
  env: Bindings,
  drop: Drop,
  state: { error: string | null }
): string {
  const slug = escapeHtml(drop.slug);
  const title = escapeHtml(drop.title);
  return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${title} · locked · htmlbin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
${STYLE_INLINE}
<script src="/sentry.js" defer></script>
<link rel="preload" as="font" type="font/woff2" href="/fonts/Geist-700.woff2" crossorigin="anonymous" />
<link rel="preload" as="font" type="font/woff2" href="/fonts/GeistMono-500.woff2" crossorigin="anonymous" />
</head>
<body>
${pageHead({ verb: "GET", path: `/p/${slug}` })}
<main>
  ${httpMemo({
    verb: "GET",
    path: `/p/${slug}`,
    rows: [{ k: "re", v: "locked drop", em: true }],
    res: { status: "401 Unauthorized", ok: false, trailing: "www-authenticate: passcode" },
  })}
  <section class="gate">
    <h2 class="gate-title">${title}</h2>
    <p class="gate-sub">locked</p>
    <form method="POST" action="/p/${slug}/unlock" class="gate-form" autocomplete="off">
      <div class="gate-row">
        <input
          type="text"
          id="passcode-input"
          name="passcode"
          class="gate-input"
          placeholder="passcode"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          inputmode="text"
          autofocus
          required
        />
        <button type="button" id="passcode-toggle" class="gate-show" aria-label="show passcode">show</button>
      </div>
      <button type="submit" class="gate-submit">unlock</button>
      ${state.error ? `<p class="gate-error">${escapeHtml(state.error)}</p>` : ""}
    </form>
    <p class="gate-fine">soft gate · not encryption</p>
  </section>
</main>
<script>
(function(){
  var input = document.getElementById('passcode-input');
  var toggle = document.getElementById('passcode-toggle');
  if (!input || !toggle) return;
  toggle.addEventListener('click', function(){
    var showing = input.dataset.show === '1';
    input.dataset.show = showing ? '0' : '1';
    input.style.webkitTextSecurity = showing ? 'disc' : 'none';
    input.style.textSecurity       = showing ? 'disc' : 'none';
    input.style.letterSpacing      = showing ? '0.18em' : '0.04em';
    toggle.textContent             = showing ? 'show' : 'hide';
    toggle.setAttribute('aria-label', showing ? 'show passcode' : 'hide passcode');
  });
})();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

// Trim a string to the first N words. If we cut anything, append "…".
// Whitespace is collapsed so titles with line breaks render cleanly in
// social previews.
function truncateWords(s: string, n: number): string {
  const words = (s ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length <= n) return words.join(" ");
  return words.slice(0, n).join(" ") + "…";
}
