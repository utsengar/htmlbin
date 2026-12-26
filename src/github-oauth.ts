// GitHub OAuth at /verify. Replaces the Turnstile-only checkpoint.
//
// Why GitHub:
//   Turnstile only proves a human is on the page. It does nothing about
//   the same human running the device-code flow over and over to mint
//   fresh tokens. Binding every account to a UNIQUE github_user_id makes
//   "delete token, get new token" reset nothing — the same account is
//   recycled, all quotas stick. Creating a *second* GitHub account has
//   real friction (rate limits, email verification, the slow ramp on a
//   throwaway account's reputation) which is the point.
//
// Flow:
//   1. Human lands on /verify?code=<verify_code>
//   2. Clicks "Sign in with GitHub" → GET /auth/github/start?code=<verify_code>
//   3. Worker redirects to github.com/login/oauth/authorize, state=<verify_code>
//   4. GitHub bounces back to /auth/github/callback?code=<gh_code>&state=<verify_code>
//   5. Worker exchanges gh_code for an access token, fetches /user
//   6. Render the approve screen: which account, which agent, which code
//   7. Human clicks "Approve" → POST /auth/github/approve
//   8. Lookup user by github_user_id; create one if it's the first time
//   9. Mark the verification row verified + attach api_token; render the
//      shared success view. The agent's poll picks up the token (one-time
//      read, same as before).
//
// Why the approve step: signing in only says who the human is. It doesn't
// say they started this request, and GitHub usually skips its own consent
// screen for returning users. No token is minted until they approve.
//
// Dev mock:
//   When GITHUB_CLIENT_ID === "dev-mock", /auth/github/start skips the
//   round-trip to github.com and synthesizes a deterministic github
//   identity from a `mock_login` query param. The e2e script uses this.
//   Production binds the real client id/secret and the mock path is
//   unreachable.

import { Hono } from "hono";
import type { Bindings, Variables } from "./types";
import {
  hashToken,
  newApiToken,
  newUserId,
  signApproval,
  verifyApproval,
} from "./crypto";
import {
  approveVerification,
  createUser,
  declineVerification,
  getUserByGitHubId,
  rateLimit,
  updateUserEmail,
} from "./db";
import { approvePage, declinedPage, verifyPage } from "./views/verify";

const DEV_MOCK = "dev-mock";

// Workers' fetch has no default timeout, so a GitHub that accepts and never
// answers would hang the sign-in page. Per call, covering headers and body.
// GitHub documents ending REST API requests at 10 s; we allow the token
// exchange the same.
const GITHUB_TIMEOUT_MS = 10_000;

export const githubOAuthRoutes = new Hono<{
  Bindings: Bindings;
  Variables: Variables;
}>();

// Start: bounce the human to GitHub (or the dev-mock callback).
githubOAuthRoutes.get("/auth/github/start", async (c) => {
  const code = (c.req.query("code") ?? "").trim().toUpperCase();
  if (!code) {
    return c.html(
      verifyPage(c.env, {
        code: "",
        error: "Missing verification code. Open the link your agent printed.",
      }),
      400
    );
  }

  const verification = await c.env.DB.prepare(
    `SELECT code, status, expires_at FROM verifications WHERE code = ?`
  )
    .bind(code)
    .first<{ code: string; status: string; expires_at: number }>();

  if (!verification) {
    return c.html(
      verifyPage(c.env, {
        code,
        error: `No pending request for "${code}". Did the agent print a different code?`,
      }),
      404
    );
  }
  if (verification.expires_at < Date.now()) {
    return c.html(
      verifyPage(c.env, {
        code,
        error: "This code has expired. Ask your agent to start a new flow.",
      }),
      410
    );
  }
  if (verification.status !== "pending") {
    return c.html(
      verifyPage(c.env, {
        code,
        error: `This code is already ${verification.status}.`,
      }),
      409
    );
  }

  // Dev mock: short-circuit github.com so e2e + offline dev still works.
  if (c.env.GITHUB_CLIENT_ID === DEV_MOCK) {
    const mockLogin = (c.req.query("mock_login") ?? "dev-user").slice(0, 40);
    const cbUrl = new URL(`${c.env.PUBLIC_URL}/auth/github/callback`);
    cbUrl.searchParams.set("state", code);
    cbUrl.searchParams.set("code", "mock");
    cbUrl.searchParams.set("mock_login", mockLogin);
    return c.redirect(cbUrl.toString(), 302);
  }

  const redirectUri = `${c.env.PUBLIC_URL}/auth/github/callback`;
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", c.env.GITHUB_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", redirectUri);
  // user:email lets us read /user/emails for the primary+verified address.
  // Stored on the user row as contact metadata; sign-in still succeeds
  // when it's null (denied scope / no verified email / lookup failed).
  authorize.searchParams.set("scope", "read:user user:email");
  authorize.searchParams.set("state", code);
  authorize.searchParams.set("allow_signup", "true");
  return c.redirect(authorize.toString(), 302);
});

// Callback: exchange the gh code and ask the human to approve. Nothing is
// written here — the token is minted in /auth/github/approve.
githubOAuthRoutes.get("/auth/github/callback", async (c) => {
  const state = (c.req.query("state") ?? "").trim().toUpperCase();
  const ghCode = c.req.query("code") ?? "";
  const ghError = c.req.query("error");

  if (!state) {
    return c.html(
      verifyPage(c.env, {
        code: "",
        error: "OAuth callback missing state. Start the flow again.",
      }),
      400
    );
  }
  if (ghError) {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: `GitHub denied the sign-in (${ghError}). Try again.`,
      }),
      400
    );
  }
  if (!ghCode) {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: "OAuth callback missing code. Start the flow again.",
      }),
      400
    );
  }

  // Re-check the verification (state hasn't been verified/expired in the
  // ~few seconds the human was at github.com).
  const verification = await c.env.DB.prepare(
    `SELECT code, status, label, expires_at FROM verifications WHERE code = ?`
  )
    .bind(state)
    .first<{
      code: string;
      status: string;
      label: string | null;
      expires_at: number;
    }>();

  if (!verification) {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: `No pending request for "${state}". Did the agent print a different code?`,
      }),
      404
    );
  }
  if (verification.expires_at < Date.now()) {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: "This code has expired. Ask your agent to start a new flow.",
      }),
      410
    );
  }
  if (verification.status !== "pending") {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: `This code is already ${verification.status}.`,
      }),
      409
    );
  }

  // Cap callbacks per IP — exchanging codes against github.com is real
  // network spend, and a buggy agent retrying the callback shouldn't
  // hammer it.
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const rl = await rateLimit(c.env.DB, `gh:cb:${ip}`, 20, 60_000);
  if (!rl.ok) {
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: "Too many sign-in attempts. Try again in a minute.",
      }),
      429
    );
  }

  let githubUserId: number;
  let githubLogin: string;
  let githubEmail: string | null = null;
  try {
    if (c.env.GITHUB_CLIENT_ID === DEV_MOCK) {
      githubLogin = (c.req.query("mock_login") ?? "dev-user").slice(0, 40);
      // Deterministic but per-login id, so two different mock_logins
      // create two different accounts. 32-bit space is plenty for tests.
      githubUserId = await stableMockId(githubLogin);
      // .test is a reserved TLD, so the synthetic value can't collide
      // with a real address. Lets the e2e + dashboard exercise the
      // happy path without ever sending mail.
      githubEmail = `${githubLogin}@example.test`;
    } else {
      const exchanged = await exchangeCode(
        ghCode,
        c.env.GITHUB_CLIENT_ID,
        c.env.GITHUB_CLIENT_SECRET,
        `${c.env.PUBLIC_URL}/auth/github/callback`
      );
      const ghUser = await fetchGitHubUser(exchanged.access_token);
      githubUserId = ghUser.id;
      githubLogin = ghUser.login;
      // Optional: if /user/emails fails or returns nothing usable, we
      // log and continue. Sign-in never blocks on email.
      githubEmail = await fetchGitHubPrimaryEmail(exchanged.access_token);
    }
  } catch (e) {
    console.error("github_oauth_failed", String(e));
    return c.html(
      verifyPage(c.env, {
        code: state,
        error: "Couldn't reach GitHub to complete sign-in. Try again.",
      }),
      502
    );
  }

  const approval = {
    code: state,
    githubUserId,
    githubLogin,
    githubEmail,
    expiresAt: verification.expires_at,
  };
  c.header("Cache-Control", "no-store");
  return c.html(
    approvePage(c.env, {
      ...approval,
      label: verification.label,
      signature: await signApproval(approval, c.env.TOKEN_PEPPER),
    })
  );
});

// Approve or decline. The identity fields come back from the form, so the
// signature is what makes them trustworthy. It also blocks cross-site
// posts: another site can't read the signed page to forge one.
githubOAuthRoutes.post("/auth/github/approve", async (c) => {
  c.header("Cache-Control", "no-store");
  const form = await c.req.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  const approval = {
    code: field("code"),
    githubUserId: Number(field("github_user_id")),
    githubLogin: field("github_login"),
    githubEmail: field("github_email") || null,
    expiresAt: Number(field("expires_at")),
  };

  const valid = await verifyApproval(
    approval,
    field("signature"),
    c.env.TOKEN_PEPPER
  );
  if (!valid) {
    return c.html(
      verifyPage(c.env, {
        code: "",
        error: "That approval wasn't valid. Open the link your agent printed.",
      }),
      400
    );
  }

  const { code, githubUserId, githubLogin, githubEmail } = approval;

  if (field("decision") !== "approve") {
    await declineVerification(c.env.DB, code);
    return c.html(declinedPage(c.env));
  }

  // Upsert by github_user_id. An existing identity keeps its user_id and
  // gets a fresh token: the "same human on a new device" path.
  const existing = await getUserByGitHubId(c.env.DB, githubUserId);
  const userId = existing?.id ?? newUserId();
  if (!existing) {
    await createUser(c.env.DB, userId, githubLogin, {
      id: githubUserId,
      login: githubLogin,
      email: githubEmail,
    });
  } else if (githubEmail) {
    // Their primary address may have changed, and accounts from before we
    // asked for it have none yet.
    await updateUserEmail(c.env.DB, userId, githubEmail);
  }

  const apiToken = newApiToken();
  const approved = await approveVerification(c.env.DB, {
    code,
    userId,
    apiToken,
    tokenHash: await hashToken(apiToken, c.env.TOKEN_PEPPER),
  });
  if (!approved) {
    return c.html(
      verifyPage(c.env, {
        code,
        error:
          "This code has expired or was already used. Ask your agent to start a new flow.",
      }),
      409
    );
  }

  return c.html(
    verifyPage(c.env, {
      code,
      success: true,
      linked: !!existing,
      githubLogin,
    })
  );
});

// ---------------------------------------------------------------------------

async function exchangeCode(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string
): Promise<{ access_token: string }> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`github token endpoint returned non-JSON: ${text.slice(0, 200)}`);
  }
  if (json.error) {
    throw new Error(`github token error: ${json.error} ${json.error_description ?? ""}`);
  }
  if (!json.access_token) {
    throw new Error("github token response missing access_token");
  }
  return { access_token: json.access_token };
}

async function fetchGitHubUser(
  accessToken: string
): Promise<{ id: number; login: string }> {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "htmlbin-oauth",
    },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`github /user returned ${res.status}`);
  }
  const json = (await res.json()) as { id?: number; login?: string };
  if (typeof json.id !== "number" || typeof json.login !== "string") {
    throw new Error("github /user response missing id/login");
  }
  return { id: json.id, login: json.login };
}

// Pull the user's primary+verified email from /user/emails. Returns null
// (and only logs) on any failure — the caller treats email as optional.
async function fetchGitHubPrimaryEmail(
  accessToken: string
): Promise<string | null> {
  try {
    const res = await fetch("https://api.github.com/user/emails", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "htmlbin-oauth",
      },
    });
    if (!res.ok) {
      console.warn("github_emails_failed", res.status);
      return null;
    }
    const list = (await res.json()) as Array<{
      email?: string;
      primary?: boolean;
      verified?: boolean;
    }>;
    if (!Array.isArray(list)) return null;
    const primary = list.find(
      (e) => e.primary === true && e.verified === true && typeof e.email === "string"
    );
    return primary?.email ?? null;
  } catch (e) {
    console.warn("github_emails_threw", String(e));
    return null;
  }
}

// Dev-mock id: SHA-256(login) → first 4 bytes → uint32. Same login always
// resolves to the same id, different logins almost certainly don't collide.
async function stableMockId(login: string): Promise<number> {
  const buf = new TextEncoder().encode(login);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  const v = new DataView(hash);
  // Bias the high bit off so the value comfortably fits in a SQLite INTEGER
  // and a JS number — and stays well below any plausible real GitHub id range.
  return v.getUint32(0) >>> 1;
}
