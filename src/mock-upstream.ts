// A stand-in third-party API for local development and the e2e script, which
// can't reach a real one. safeFetch() only routes here when
// GITHUB_CLIENT_ID is the "dev-mock" sentinel, so production never does.

import { mockMcp } from "./mock-mcp";

export const MOCK_SUFFIX = ".mock.test";

export async function mockUpstream(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.hostname !== "api.mock.test")
    return (await mockMcp(req)) ?? new Response("{}", { status: 404 });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  switch (url.pathname) {
    case "/items":
      return json({
        query: url.searchParams.get("q"),
        fixed: url.searchParams.get("fixed"),
        authorized: req.headers.get("authorization") === "Bearer mock-key-123",
        private_note: "must not reach visitors",
        items: [
          { id: 1, title: "First", owner_email: "private@example.com" },
          { id: 2, title: "Second", owner_email: "private@example.com" },
        ],
      });
    case "/echo":
      return json({ sent: req.headers.get("authorization") });
    case "/redirect":
      return new Response(null, { status: 302, headers: { Location: "https://example.com/" } });
    case "/large":
      return json({ blob: "x".repeat(300 * 1024) });
    case "/text":
      return new Response("not json");
    default:
      return json({ error: "nope" }, 500);
  }
}
