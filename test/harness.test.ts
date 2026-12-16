import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { SYSTEM_PROMPT_FILE, TOOL_DEFS, harnessText, neutralMessages, systemPrompt, systemText, toolList } from "../src/harness";

const MACHINE_AND_WEB = ["edit", "glob", "grep", "read", "shell", "webfetch", "websearch", "write"];

describe("system prompt (oc-reduced-v5)", () => {
  test("the shipped file is what the generator gives for the Retro1999 tool set", () => {
    const file = readFileSync(SYSTEM_PROMPT_FILE, "utf8").replace(/\n$/, "");
    expect(systemPrompt(MACHINE_AND_WEB)).toBe(file);
    expect(systemPrompt(["edit", "glob", "grep", "read", "shell", "write"])).toBe(file);
    expect(systemText(MACHINE_AND_WEB)).toBe(file);
  });

  test("dated 31 December 1999, named ChatY2K, working in /root", () => {
    const text = systemText(MACHINE_AND_WEB);
    expect(text.startsWith("You are ChatY2K, an AI assistant.")).toBe(true);
    expect(text).toContain("Today's date: Fri Dec 31 1999");
    expect(text).toContain("  Working directory: /root\n  Workspace root folder: /root\n  Platform: linux");
    expect(text).not.toMatch(/20[0-9]{2}/);
  });

  test("web tools only: no machine guidance", () => {
    const text = systemText(["webfetch", "websearch"]);
    expect(text).not.toContain("<env>");
    expect(text).not.toContain("# Working in codebases");
    expect(text).toContain("Today's date: Fri Dec 31 1999");
  });
});

describe("tool list", () => {
  test("training's definitions, sorted by name", () => {
    const tools = toolList(MACHINE_AND_WEB);
    expect(Object.keys(tools)).toEqual(MACHINE_AND_WEB);
    expect(tools.websearch!.description).toBe("Search the World Wide Web for pages matching a query.");
    expect(tools.glob!.description).toBe('Search file paths using a glob pattern (examples: "**/*.c", "src/**/*.h").');
    expect((tools.webfetch!.input as any).properties.format.enum).toEqual(["text", "html"]);
    expect(JSON.stringify(tools)).not.toContain("2026");
    expect(TOOL_DEFS.length).toBe(8);
  });

  test("only the tools asked for", () => {
    expect(Object.keys(toolList(["websearch", "question", "execute"]))).toEqual(["websearch"]);
  });
});

describe("OpenCode's own text", () => {
  test("date changes are removed, empty updates dropped", () => {
    expect(harnessText("user", "<system-update>\nToday's date is now: Thu Dec 17 2026\n</system-update>\nhello")).toBe("hello");
    const messages = neutralMessages([
      { role: "user", content: [{ type: "text", text: "task" }] },
      { role: "system", content: [{ type: "text", text: "Today's date is now: Thu Dec 17 2026" }] },
      {
        role: "system",
        content: [{ type: "text", text: "The environment you are running in is now:\n<env>\n  Working directory: /Users/me\n</env>" }],
      },
      { role: "tool", content: [{ type: "tool-result", result: { type: "text", value: "[showing lines 1-2000 of 2138; full output saved to /Users/me/x]" } }] },
    ]);
    expect(messages.length).toBe(2);
    expect((messages[1]!.content as any)[0].result.value).toBe("[showing lines 1-2000 of 2138]");
  });

  test("compaction text as training reworded it", () => {
    expect(harnessText("user", "Return only the updated Markdown sections.")).toBe("Return only the updated sections.");
  });
});
