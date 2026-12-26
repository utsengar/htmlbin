// Read-only D1 queries through `cf d1 raw`, shared by stats.mjs and the
// dashboard.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CF_BIN = resolve(REPO_ROOT, "node_modules", ".bin", "cf");
const DB_ID = "63632af3-b786-422b-87bd-bf6e13399ec9";
const LOCAL_ARGS = ["--local", "--persist-to", ".cloudflare/state"];

// Returns one array of row objects per statement, in order. Starting cf costs
// far more than the queries do, so remote sends every statement in one call.
// With --local, cf returns only the last statement's rows, so there it's one
// call each. Don't call this in a loop.
export function runQueries(statements, { local = false } = {}) {
  const flat = statements.map((q) => q.replace(/\s+/g, " ").trim());
  const results = local
    ? flat.flatMap((sql) => runRaw(sql, LOCAL_ARGS))
    : runRaw(flat.join("; "), []);
  if (results.length !== statements.length)
    throw new Error(`expected ${statements.length} result sets, got ${results.length}`);
  return results;
}

function runRaw(sql, args) {
  let out;
  try {
    out = execFileSync(CF_BIN, ["d1", "raw", DB_ID, ...args, `--sql=${sql}`], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
    }).toString();
  } catch (e) {
    const detail = e.stderr?.toString() || e.stdout?.toString() || e.message;
    throw new Error(`cf failed: ${detail.slice(0, 800)}\n  query: ${sql.slice(0, 800)}`);
  }
  const start = out.search(/\[\s*\{/);
  if (start < 0) throw new Error(`unexpected cf output:\n${out.slice(0, 400)}`);
  // Rows come back as arrays beside a column list; zip them into objects.
  return JSON.parse(out.slice(start)).map(({ results }) =>
    (results?.rows ?? []).map((row) =>
      Object.fromEntries(results.columns.map((c, i) => [c, row[i]]))
    )
  );
}
