import { appendFileSync } from "node:fs";

/** Debug: when GR_LOG (or the older OPENREWARD_LOG) names a file, each request is appended to it as one JSON line.
 * Keys are never written. */
export function log(row: Record<string, unknown>) {
  const file = process.env.GR_LOG || process.env.OPENREWARD_LOG;
  if (!file) return;
  try {
    appendFileSync(
      file,
      JSON.stringify({ ts: new Date().toISOString(), plugin: "opencode-relic", ...row }) + "\n",
    );
  } catch {}
}
