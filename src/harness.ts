// The reduced OpenCode harness Relic was trained with (oc-reduced-v5): the system text and the tool list the training
// gateway put in place of OpenCode's, and the clean-up it made to OpenCode's own text in the conversation.
// Sources: chat-y2k midtraining/mix/oc_reduced.py (system_prompt, tool_defs) and TraceGenerator
// traces/opencode_v2_gateway.py / enigma opencode_reduced.py (harness_text, neutral_messages).

import { readFileSync } from "node:fs";

export const VERSION = "oc-reduced-v5";
export const DATE_LINE = "Today's date: Fri Dec 31 1999";
export const WORKDIR = "/root";
const MACHINE = new Set(["shell", "read", "write", "edit", "glob", "grep"]);

const asset = (name: string) => new URL(`../relic/${name}`, import.meta.url);

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Stock OpenCode V2 2.2.7's definitions with training's overrides (chat-y2k configs/clean/tool_defs.json), by name. */
export const TOOL_DEFS: readonly ToolDef[] = JSON.parse(readFileSync(asset("tools.json"), "utf8"));

/** The system prompt for the full Retro1999 tool set, as shipped (relic/system-prompt.txt). */
export const SYSTEM_PROMPT_FILE = asset("system-prompt.txt");

/** oc_reduced.system_prompt: the system text for the tools the session offers. */
export function systemPrompt(names: readonly string[], workdir = WORKDIR): string {
  const has = new Set(names);
  const machine = names.some((n) => MACHINE.has(n));
  const L = [
    "You are ChatY2K, an AI assistant. Help the user accomplish their goals using the tools you have available.",
    "",
    "# Working with the tools",
    "- Text inside `<system-reminder>` tags comes from the program running this session, not from the user. Read and follow it.",
  ];
  if (names.length >= 2)
    L.push("- When several tool uses do not depend on each other, make them in the same turn.");
  if (has.has("shell") && ["read", "write", "edit", "glob", "grep"].some((n) => has.has(n)))
    L.push("- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.");
  if (has.has("shell"))
    L.push(
      "- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
    );
  if (has.has("write"))
    L.push(
      "- Use the write tool to create files or completely replace their content." +
        (has.has("edit") ? " Prefer using the edit tool for targeted changes." : ""),
    );
  if (has.has("edit"))
    L.push(
      "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.",
    );
  L.push("", "# Communication");
  if (machine) L.push("- Use clear file paths when referring to files.");
  L.push("- Keep responses clear and concise, and avoid unnecessary technical jargon.");
  if (machine)
    L.push(
      "",
      "# Working in codebases",
      "- Keep changes consistent with the structure, naming, style, and patterns of the surrounding code.",
      "- Treat unfamiliar files or changes as potential user work and investigate before deleting or overwriting them.",
    );
  L.push("", DATE_LINE);
  if (machine) {
    L.push(
      "",
      "Here is some useful information about the environment you are running in:",
      "<env>",
      `  Working directory: ${workdir}`,
      `  Workspace root folder: ${workdir}`,
      "  Platform: linux",
    );
    if (has.has("shell") || has.has("write"))
      L.push("  Prefer /tmp/scratch over /tmp itself for temporary files; it already exists.");
    L.push("</env>");
  }
  return L.join("\n");
}

/** The system text: the shipped file for the full set, the same generator otherwise. */
export function systemText(names: readonly string[]): string {
  const full = ["edit", "glob", "grep", "read", "shell", "write"].every((n) => names.includes(n));
  if (full) {
    try {
      return readFileSync(SYSTEM_PROMPT_FILE, "utf8").replace(/\n$/, "");
    } catch {}
  }
  return systemPrompt(names);
}

/** The tool list the model sees: the definitions for `names`, sorted by name (oc_reduced.api_tools). */
export function toolList(names: readonly string[]): Record<string, { description: string; input: Record<string, unknown> }> {
  const out: Record<string, { description: string; input: Record<string, unknown> }> = {};
  for (const def of [...TOOL_DEFS].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!names.includes(def.name)) continue;
    out[def.name] = { description: def.description, input: structuredClone(def.parameters) };
  }
  return out;
}

// --- OpenCode's own text in the conversation (gateway step 5) -----------------------------------------------------------

const DATE_CHANGE = /^[ \t]*Today's date is now:[^\n]*\n?/gm;
const EMPTY_UPDATE = /[ \t]*<system-update>\s*<\/system-update>[ \t]*\n?/g;
// OpenCode 2.5's update to the <env> block (working directory, platform, temporary directory of this computer).
const ENV_CHANGE = /[ \t]*The environment you are running in is now:\s*<env>[\s\S]*?<\/env>[ \t]*\n?/g;
const COMPACTION_TEXT: [string, string][] = [
  ["Return only the updated Markdown sections.", "Return only the updated sections."],
  [
    "\n- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.",
    "",
  ],
];
const SAVED_OUTPUT = /; full output saved to [^\]\n]*\]/g;
const TOOL_ERROR_TEXT: [string, string][] = [
  ['"tool.input-json"', '"tool.input-invalid"'],
  [
    "The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments.",
    "The tool arguments could not be read, so the call was not run. Send the call again with valid arguments.",
  ],
];

/** harness_text: one message text with OpenCode's host-specific text made neutral. */
export function harnessText(role: string | undefined, text: string): string {
  if (role === "user" || role === "system") {
    if (text.includes("Today's date is now:") || text.includes("The environment you are running in is now:"))
      text = text.replace(DATE_CHANGE, "").replace(ENV_CHANGE, "").replace(EMPTY_UPDATE, "");
    for (const [a, b] of COMPACTION_TEXT) text = text.split(a).join(b);
  } else if (role === "tool") {
    for (const [a, b] of TOOL_ERROR_TEXT) text = text.split(a).join(b);
    if (text.includes("full output saved to")) text = text.replace(SAVED_OUTPUT, "]");
  }
  return text;
}

type Part = Record<string, any>;
type Message = { role?: string; content?: unknown } & Record<string, any>;

function neutralPart(role: string | undefined, part: Part): Part | null {
  if (typeof part?.text === "string") {
    const text = harnessText(role, part.text);
    if (text === part.text) return part;
    return text.trim() ? { ...part, text } : null;
  }
  // Tool results: { type: "tool-result", result: { type: "text", value } | { type: "content", value: [...] } }
  const result = part?.result;
  if (result && typeof result.value === "string") {
    const value = harnessText("tool", result.value);
    return value === result.value ? part : { ...part, result: { ...result, value } };
  }
  if (result && Array.isArray(result.value)) {
    const value = result.value.map((v: Part) =>
      typeof v?.text === "string" ? { ...v, text: harnessText("tool", v.text) } : v,
    );
    return { ...part, result: { ...result, value } };
  }
  return part;
}

/** neutral_messages: every message's text made neutral; a user or system message left with no text is dropped.
 * System messages after the first are OpenCode's updates, sent to the model as <system-update> text. */
export function neutralMessages<M extends Message>(messages: M[]): M[] {
  const out: M[] = [];
  for (const m of messages) {
    const role = m.role;
    if (typeof m.content === "string") {
      const text = harnessText(role, m.content);
      if (text !== m.content && (role === "user" || role === "system") && !text.trim()) continue;
      out.push(text === m.content ? m : { ...m, content: text });
      continue;
    }
    if (Array.isArray(m.content)) {
      const parts = (m.content as Part[]).map((p) => neutralPart(role, p)).filter((p): p is Part => p !== null);
      if ((role === "user" || role === "system") && m.content.length && !parts.length) continue;
      out.push({ ...m, content: parts });
      continue;
    }
    out.push(m);
  }
  return out;
}
