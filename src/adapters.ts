// OpenCode tool calls <-> Retro1999 (OpenReward environment) tool calls.
//
// A TypeScript port of the adapters Relic was trained with (enigma `opencode_v2/adapters.py`, vendored from chat-y2k
// `midtraining/opencode_v2/`). OpenCode's built-in tools keep their names and arguments; `toEnv` turns a call into
// the environment's CLIToolset call (shell -> bash, read, write, edit, glob, grep) and `toOpenCode` turns the
// environment's text back into the text stock OpenCode V2 2.2.7 returns for the same result. Keep this file in step
// with adapters.py: the model learned these exact strings.

import { posix } from "node:path";

export type ToolInput = Record<string, unknown>;

/** OpenCode tool -> environment tool names, first match wins (adapters.py DEFAULT_MAP). */
export const DEFAULT_MAP: Record<string, string[]> = {
  shell: ["bash"],
  read: ["read"],
  write: ["write"],
  edit: ["edit"],
  glob: ["glob"],
  grep: ["grep"],
  webfetch: ["web_fetch"],
  websearch: ["web_search"],
};

/** The OpenCode tools a sandbox backs. */
export const MACHINE_TOOLS = ["shell", "read", "write", "edit", "glob", "grep"] as const;

/** Argument names of the SDK's CLIToolset (Retro1999's toolset), used until the session's own list is read. */
export const CLI_TOOLSET_PARAMS: Record<string, string[]> = {
  bash: ["command", "timeout"],
  read: ["file_path", "limit", "offset"],
  write: ["content", "file_path"],
  edit: ["file_path", "new_string", "old_string", "replace_all"],
  glob: ["path", "pattern"],
  grep: ["include", "path", "pattern"],
};

export interface AdapterConfig {
  /** The environment's working directory: write and edit name files relative to it (default /root). */
  workdir?: string;
}

const EXIT = /\n*\(exit(?: status)? (-?\d+)\)\s*$/;
// Printed by the environment's exec agent on bash 1.14 (its `set -o pipefail` preamble) when a command prints nothing.
const PIPEFAIL = /^set: pipefail: unknown option name\n?/gm;
const READ_LINE = /^\s*(\d+)\t(.*)$/;
const GREP_LINE = /^(.+?):(\d+):(.*)$/;

const shellQuote = (s: string) =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`;

// Python 3.7+'s re.escape: a backslash before each regex-special character (and whitespace).
const escapeRegExp = (s: string) => s.replace(/[()[\]{}?*+\-|^$\\.&~# \t\n\r\v\f]/g, (c) => `\\${c}`);

/** The environment tool call for an OpenCode tool call. `envParams` lets optional arguments through only when the
 * environment's tool takes them. */
export function toEnv(
  ocTool: string,
  input: ToolInput,
  envParams?: string[],
): [string, ToolInput] {
  const a = { ...(input ?? {}) } as Record<string, any>;
  const target = (DEFAULT_MAP[ocTool] ?? [ocTool])[0]!;
  const takes = envParams ? new Set(envParams) : undefined;
  const opt = (d: ToolInput, k: string, v: unknown) => {
    if (v !== undefined && v !== null && (!takes || takes.has(k))) d[k] = v;
    return d;
  };
  switch (ocTool) {
    case "shell": {
      let cmd = String(a.command ?? "");
      if (a.workdir) cmd = `cd ${shellQuote(String(a.workdir))} && ${cmd}`;
      const out: ToolInput = { command: cmd };
      if (a.timeout && takes?.has("timeout"))
        out.timeout = Math.max(1, Math.floor(Number(a.timeout) / 1000));
      return [target, out];
    }
    case "read":
      return [
        target,
        opt(opt({ file_path: a.path ?? "" }, "offset", a.offset), "limit", a.limit),
      ];
    case "write":
      return [target, { file_path: a.path ?? "", content: a.content ?? "" }];
    case "edit":
      return [
        target,
        opt(
          {
            file_path: a.path ?? "",
            old_string: a.oldString ?? "",
            new_string: a.newString ?? "",
          },
          "replace_all",
          a.replaceAll,
        ),
      ];
    case "glob":
      return [target, opt({ pattern: a.pattern ?? "" }, "path", a.path)];
    case "grep": {
      let pattern = String(a.pattern ?? "");
      if (a.literal) pattern = escapeRegExp(pattern);
      const out = opt({ pattern }, "path", a.path);
      if (takes && !takes.has("include") && takes.has("glob"))
        return [target, opt(out, "glob", a.include)];
      return [target, opt(out, "include", a.include)];
    }
    case "webfetch": {
      const out: ToolInput = { url: a.url ?? "" };
      if (!takes || takes.has("prompt")) out.prompt = "Return the text of the page.";
      return [target, out];
    }
    case "websearch":
      return [target, { query: a.query ?? "" }];
    default:
      return [ocTool, a];
  }
}

/** Python's json.dumps (ensure_ascii, compact separators) for the shapes used here. */
const pyJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** OpenCode's tool-error result, as the model saw it in training. */
export function error(message: string): string {
  return pyJson({ error: { type: "tool.execution", message }, content: [] });
}

/** The answer to a tool the environment does not provide. */
export function refusal(ocTool: string): string {
  return error(`This environment does not provide the "${ocTool}" tool.`);
}

function splitExit(text: string): [string, number | null] {
  const m = EXIT.exec(text ?? "");
  if (!m) return [text ?? "", null];
  let body = text.slice(0, m.index);
  if (body && !body.endsWith("\n")) body += "\n";
  return [body, Number.parseInt(m[1]!, 10)];
}

function rel(path: string, cfg?: AdapterConfig): string {
  const wd = (cfg?.workdir ?? "/root").replace(/\/+$/, "");
  const p = path ?? "";
  if (wd && (p === wd || p.startsWith(`${wd}/`)))
    return posix.relative(wd, p) || ".";
  return p;
}

/** The message of an environment-side failure, or null when the output is a result. */
function envError(text: string): string | null {
  const t = (text ?? "").trim();
  return t.startsWith("Error:") ? t.slice("Error:".length).trim() : null;
}

const MISSING = /no such file|not found|does not exist|cannot download/i;

/** What stock OpenCode returns for this tool and result. `existed` (write only): whether the file was there before
 * the call ("Created" for a new file, otherwise "Wrote"). `replacements` (edit only): occurrences a replaceAll edit
 * replaced, when counted. */
export function toOpenCode(
  ocTool: string,
  envOutput: string,
  input: ToolInput = {},
  cfg?: AdapterConfig,
  extra: { existed?: boolean; replacements?: number } = {},
): string {
  const a = (input ?? {}) as Record<string, any>;
  const out = (envOutput ?? "").replace(PIPEFAIL, "");
  const err = envError(out);
  if (ocTool === "shell") {
    if (err !== null) return error(err);
    const [body, exit] = splitExit(out);
    const code = exit ?? 0;
    if (!body.trim()) return "(no output)" + (code ? `\nExit code: ${code}` : "");
    return body + (code ? `\nExit code: ${code}` : "");
  }
  const [body, code] = splitExit(out);
  const path = String(a.path ?? "");
  if (ocTool === "read") {
    let msg: string | null = err || (code ? body.trim() : null);
    let lines: [number, string][] = [];
    for (const ln of body.split("\n")) {
      const m = READ_LINE.exec(ln);
      if (m) lines.push([Number.parseInt(m[1]!, 10), m[2]!]);
    }
    if (msg === null && lines.length === 0) msg = body.trim();
    if (msg !== null) {
      if (MISSING.test(msg)) return error(`File not found: ${path}`);
      return error(msg || `Could not read ${path}`);
    }
    // With an offset or a limit the environment starts at line max(offset, 1), numbers its lines from 1 and returns
    // one line past the limit when there is more; stock OpenCode numbers lines from the file's start.
    let more = false;
    if (a.offset != null || a.limit != null) {
      const start = Math.max(Number.parseInt(String(a.offset ?? 1), 10) || 1, 1);
      lines = lines.map(([, t], i) => [start + i, t]);
      if (a.limit != null && lines.length > Number(a.limit)) {
        lines = lines.slice(0, Number(a.limit));
        more = true;
      }
    }
    const first = lines[0]![0];
    const last = lines[lines.length - 1]![0];
    let text =
      `Read file ${path}, lines ${first}-${last}\n` +
      lines.map(([n, t]) => `${n}: ${t}`).join("\n");
    if (more) text += `\n[Output truncated. Continue reading with offset: ${last + 1}]`;
    return text;
  }
  if (ocTool === "write") {
    if (err !== null || code) return error(err || body.trim());
    return `${extra.existed === false ? "Created" : "Wrote"} file successfully: ${rel(path, cfg)}`;
  }
  if (ocTool === "edit") {
    const msg = err !== null || code ? err || body.trim() : body.trim();
    const m = /(\d+) replacement/.exec(msg);
    if (!err && !code && (m || /successfully edited/i.test(msg))) {
      const n = m ? Number.parseInt(m[1]!, 10) : extra.replacements || 1;
      return `Edited ${rel(path, cfg)} (${n} replacement${n !== 1 ? "s" : ""})`;
    }
    if (/not found/i.test(msg))
      return error(
        `Could not find oldString in ${path}. It must match exactly, including whitespace and indentation.`,
      );
    const many = /(?:appears|found|matches)\D{0,20}(\d+)\s*(?:times|matches)/i.exec(msg);
    if (many)
      return error(
        `Found ${many[1]} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`,
      );
    return error(msg);
  }
  if (ocTool === "glob") {
    if (err !== null) return error(err);
    const paths = body.split("\n").filter((p) => p.trim());
    return paths.length ? paths.join("\n") : "No files found";
  }
  if (ocTool === "grep") {
    if (err !== null) return error(err);
    const hits = new Map<string, [string, string][]>();
    const loose: string[] = [];
    for (const ln of body.split("\n")) {
      if (!ln.trim()) continue;
      const m = GREP_LINE.exec(ln);
      if (m) {
        const list = hits.get(m[1]!) ?? [];
        list.push([m[2]!, m[3]!]);
        hits.set(m[1]!, list);
      } else loose.push(ln);
    }
    if (hits.size === 0 && loose.length === 0) return "No matches found";
    if (loose.length && hits.size === 0) return loose.join("\n");
    // As OpenCode builds it: each match's text keeps its own newline, a blank line before every file after the first.
    let total = 0;
    for (const v of hits.values()) total += v.length;
    const lines = [`Found ${total} matches`];
    let i = 0;
    for (const [file, v] of hits) {
      if (i++) lines.push("");
      lines.push(`${file}:`);
      for (const [n, t] of v) lines.push(`  Line ${n}: ${t}\n`);
    }
    return lines.join("\n");
  }
  if (ocTool === "webfetch" || ocTool === "websearch") {
    if (err !== null) return error(err);
    return code !== null ? body.replace(/\n+$/, "") : out;
  }
  return out;
}

// --- environment output -> text (enigma resum_agent.render_tool_output) -----------------------------------------------

/** The cap training put on one tool output (enigma OpenCodeConfig.max_tool_output_bytes). */
export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;

function headEnd(raw: Buffer, limit: number): number {
  const nl = raw.lastIndexOf(0x0a, limit - 1);
  if (nl >= 0 && nl < limit && limit - (nl + 1) <= Math.floor(limit / 2)) return nl + 1;
  let end = limit;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end--;
  return end;
}

function tailStart(raw: Buffer, start: number): number {
  const window = raw.length - start;
  const from = Math.max(start - 1, 0);
  const nl = raw.subarray(0, raw.length - 1).indexOf(0x0a, from);
  if (nl >= 0 && nl + 1 - start <= Math.floor(window / 2)) return nl + 1;
  while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start++;
  return start;
}

const countNewlines = (raw: Buffer, from: number, to: number) => {
  let n = 0;
  for (let i = from; i < to; i++) if (raw[i] === 0x0a) n++;
  return n;
};

export interface EnvBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

/** Text for the model: text blocks joined, other blocks reduced to a placeholder, the middle cut past `maxBytes`. */
export function renderToolOutput(
  blocks: readonly EnvBlock[],
  maxBytes = MAX_TOOL_OUTPUT_BYTES,
): string {
  const parts = blocks.map((b) =>
    b.type === "text"
      ? (b.text ?? "")
      : b.type === "image"
        ? `[image ${b.mimeType ?? ""} omitted: ${b.data ? b.data.length : 0} bytes]`
        : `[${b.type} block omitted]`,
  );
  const text = parts.join("\n");
  const raw = Buffer.from(text, "utf8");
  const total = raw.length;
  if (total <= maxBytes) return text;
  const head = headEnd(raw, Math.floor(maxBytes / 2));
  const tail = tailStart(raw, total - (maxBytes - Math.floor(maxBytes / 2)));
  const dropped = tail - head;
  const totalNl = countNewlines(raw, 0, total);
  const totalLines = totalNl + (raw[total - 1] === 0x0a ? 0 : 1);
  const first = countNewlines(raw, 0, head) + 1;
  const last = totalNl - countNewlines(raw, tail - 1, total) + 1;
  const lines = first === last ? `line ${first}` : `lines ${first}–${last}`;
  const marker =
    (head === 0 || raw[head - 1] === 0x0a ? "" : "\n") +
    `[… ${lines} omitted (${dropped} bytes); output was ${totalLines} lines / ${total} bytes total …]` +
    (tail < total ? "\n" : "");
  const note =
    `\n\n[Tool output capped at ${maxBytes} bytes: the start and end are kept and ${dropped} bytes in the middle ` +
    "are omitted; the marker at the cut gives the omitted line range. Re-invoke with narrower arguments (e.g. " +
    "`sed -n 'A,Bp'` or `grep`) to read it.]";
  return (
    raw.subarray(0, head).toString("utf8") +
    marker +
    raw.subarray(tail).toString("utf8") +
    note
  );
}
