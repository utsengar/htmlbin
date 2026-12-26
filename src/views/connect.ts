import type { Bindings } from "../types";
import type { ConnectConfig } from "../connectors";
import type { McpTool } from "../mcp";
import { escapeHtml as esc, wrapPage } from "./verify";

// /connect/:code — a one-time page where the owner connects a server or types
// a key. Same document chrome as /verify. It exists only while a link from the
// owner's agent is open: there is no list of connections and no settings here.

type State = {
  step: "github" | "key" | "connect" | "leave" | "review" | "saved" | "connected" | "declined";
  code: string;
  login: string;
  config: ConnectConfig;
  tools: McpTool[];
  authorizeUrl?: string;
};

const page = (env: Bindings, re: string, verb: string, body: string) =>
  // No scripts: nothing may watch a page where a key is typed.
  wrapPage(env, `${re} · htmlbin`, re, verb, "/connect", body + STYLE, { scripts: false });

export function connectErrorPage(env: Bindings, message: string): string {
  return page(env, "not connected", "GET", /* html */ `<div class="error">${esc(message)}</div>`);
}

export function connectPage(env: Bindings, s: State): string {
  const action = (step: string) => `/connect/${esc(s.code)}/${step}`;
  const isKey = !!s.config.host;
  const host = isKey ? s.config.host! : new URL(s.config.url!).hostname;
  const what = /* html */ `
    <div class="field readonly">
      <span class="lbl">${isKey ? "key for" : "server"}</span>
      <code class="code">${esc(isKey ? host : s.config.url!)}</code>
    </div>
    <div class="field readonly">
      <span class="lbl">${isKey ? "saved as" : "your pages will call it"}</span>
      <code class="code">${esc(s.config.name)}</code>
    </div>`;

  switch (s.step) {
    case "github":
      return page(env, isKey ? "add a key" : "connect a server", "GET", /* html */ `
        <p class="lede">
          An agent on <strong>@${esc(s.login)}</strong>'s account wants to use
          <strong>${esc(host)}</strong> in the pages it publishes. First, show us it's you.
        </p>
        <div class="form">
          ${what}
          <a href="${action("github")}" class="primary">Sign in with GitHub</a>
          <p class="fineprint">
            Didn't ask for this? Close the page. Nothing is connected until you
            finish, and only @${esc(s.login)} can.
          </p>
        </div>`);

    case "key":
      return page(env, "add a key", "GET", /* html */ `
        <p class="lede">
          Paste your key for <strong>${esc(host)}</strong>. Your agent never sees it.
        </p>
        <form class="form" method="post" action="${action("key")}" autocomplete="off">
          ${what}
          <div class="field">
            <label class="lbl" for="value">key</label>
            <input id="value" name="value" type="text" class="masked" required minlength="8" maxlength="4096"
              autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" autofocus />
          </div>
          <button class="primary">Save key</button>
          <p class="fineprint">
            Stored encrypted and only ever sent to ${esc(host)}. If the service
            offers read-only keys, use one: anyone who can open a page sees the
            data it shows, and your agent decides what that is.
          </p>
        </form>`);

    case "connect":
      return page(env, "connect a server", "GET", /* html */ `
        <p class="lede">
          Next we'll contact <strong>${esc(host)}</strong> and see what it offers.
          You choose what your pages may use before anything is saved.
        </p>
        <form class="form" method="post" action="${action("start")}">
          ${what}
          <button class="primary">Continue</button>
        </form>`);

    case "leave": {
      const to = new URL(s.authorizeUrl!).hostname;
      const related = site(to) === site(host);
      return page(env, "sign in to the server", "POST", /* html */ `
        <p class="lede">You'll sign in at <strong>${esc(to)}</strong>, then come back here.</p>
        ${
          related
            ? ""
            : /* html */ `<div class="error">
          ${esc(host)} and ${esc(to)} are different sites. That can be normal,
          but continue only if you trust ${esc(host)}: it will be able to use
          whatever you approve.
        </div>`
        }
        <div class="form">
          ${what}
          <a href="${esc(s.authorizeUrl!)}" class="primary" rel="noreferrer">Sign in at ${esc(to)}</a>
        </div>`);
    }

    case "review": {
      const asked = s.config.tools;
      const offered = s.tools.filter((t) => !asked || asked.includes(t.name));
      const missing = (asked ?? []).filter((n) => !s.tools.some((t) => t.name === n));
      return page(env, "choose what pages may use", "GET", /* html */ `
        <p class="lede">
          Your agent can put anything these tools return on a page. Tick only
          what it needs.
        </p>
        <form class="form tools" method="post" action="${action("approve")}">
          ${what}
          <fieldset>
            <legend class="lbl">tools</legend>
            ${offered
              .map(
                (t) => /* html */ `<label class="offer">
              <input type="checkbox" name="tool" value="${esc(t.name)}"${asked && t.read_only ? " checked" : ""} />
              <span><code>${esc(t.name)}</code>
                <em class="${t.read_only ? "reads" : "changes"}">${t.read_only ? "reads" : "may change things"}</em>
                ${t.description ? `<small>${esc(t.description)}</small>` : ""}</span>
            </label>`
              )
              .join("")}
            ${offered.length ? "" : "<p>The server doesn't offer any tool your agent asked for.</p>"}
          </fieldset>
          ${missing.length ? `<p class="fineprint">Not offered by this server: ${esc(missing.join(", "))}.</p>` : ""}
          <div class="actions">
            ${offered.length ? `<button class="primary" name="decision" value="approve">Approve</button>` : ""}
            <button class="decline" name="decision" value="decline">Decline</button>
          </div>
          <p class="fineprint">
            "Reads" and "may change things" come from the server itself. Your
            agent can run any tool you approve, now or on a schedule. Visitors
            can never set off one that may change things.
          </p>
        </form>`);
    }

    case "saved":
      return page(env, "key saved", "POST", /* html */ `
        <p class="lede">Saved. Your agent can use this key for ${esc(host)} without seeing it.</p>
        <p>To remove it later, ask your agent to delete <code>${esc(s.config.name)}</code>. You can close this page.</p>`);

    case "connected":
      return page(env, "connected", "POST", /* html */ `
        <p class="lede">Connected. Your pages can now use ${s.tools.length === 1 ? "one tool" : `${s.tools.length} tools`} on ${esc(host)}.</p>
        <p>
          To disconnect, ask your agent to delete <code>${esc(s.config.name)}</code>, and remove
          htmlbin in your ${esc(host)} account settings. You can close this page.
        </p>`);

    case "declined":
      return page(env, "declined", "POST", `<p class="lede">Declined. Nothing was saved.</p>`);
  }
}

// Last two labels: enough to spot an unrelated sign-in host.
const site = (host: string) => host.split(".").slice(-2).join(".");

const STYLE = /* html */ `<style>
  .field.readonly { gap: 6px; }
  .field.readonly .code {
    font: 500 14px/1.3 var(--mono); color: var(--ink); background: var(--bg-2);
    border: 1px solid var(--rule); padding: 8px 10px; border-radius: 4px;
    align-self: flex-start; max-width: 100%; overflow-wrap: anywhere;
  }
  a.primary { text-decoration: none; width: fit-content; }
  .masked { -webkit-text-security: disc; }
  .form.tools { max-width: 560px; }
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  fieldset .lbl {
    font: 500 11px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase;
    color: var(--ink-soft); padding: 0; margin-bottom: 8px;
  }
  .offer { display: flex; gap: 12px; align-items: flex-start; padding: 12px 0; border-top: 1px solid var(--rule); cursor: pointer; }
  .offer input { width: 18px; height: 18px; margin: 2px 0 0; flex: none; accent-color: var(--red); }
  .offer span { min-width: 0; overflow-wrap: anywhere; }
  .offer code { font: 500 14px/1.4 var(--mono); color: var(--ink); }
  .offer em { font: 500 11px/1 var(--mono); font-style: normal; margin-left: 8px; color: var(--ink-soft); white-space: nowrap; }
  .offer em.changes { color: var(--red); }
  .offer small { display: block; font-size: 14px; line-height: 1.5; color: var(--ink-soft); margin-top: 4px; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; }
  button.decline {
    background: none; color: var(--ink); border: 1px solid var(--rule); border-radius: var(--r-sm);
    font: 500 12px/1 var(--mono); letter-spacing: 0.04em; text-transform: uppercase; padding: 12px 20px; cursor: pointer;
  }
  button.decline:hover { border-color: var(--ink); }
</style>`;
