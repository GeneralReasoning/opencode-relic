// The adapters against stock OpenCode V2 2.2.7, ported from enigma opencode_v2/tests/test_adapters.py: for each probed
// call, the environment's output for the same result must come back as exactly the string stock OpenCode returned
// (fixtures/stock_v2_2.2.7_outputs.json, work dir written as <W>).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { error, refusal, renderToolOutput, toEnv, toOpenCode } from "../src/adapters";

const STOCK: { tool: string; input: Record<string, unknown>; output: string }[] = JSON.parse(
  readFileSync(new URL("./fixtures/stock_v2_2.2.7_outputs.json", import.meta.url), "utf8"),
);
const CFG = { workdir: "<W>" };
const KEYS = ["command", "path", "oldString", "pattern", "offset", "content", "include"];

function stock(tool: string, input: Record<string, unknown>): string {
  const want = Object.entries(input).filter(([k]) => KEYS.includes(k));
  const row = STOCK.find((r) => r.tool === tool && want.every(([k, v]) => r.input[k] === v));
  if (!row) throw new Error(`no stock output for ${tool} ${JSON.stringify(input)}`);
  return row.output;
}

// [opencode tool, its input, the environment's output for the same result, extra toOpenCode arguments]
const CASES: [string, Record<string, unknown>, string, { existed?: boolean; replacements?: number }][] = [
  ["shell", { command: "echo out; echo err 1>&2" }, "out\nerr\n\n(exit 0)", {}],
  ["shell", { command: "ls /nonexistent_dir_xyz" }, "ls: cannot access '/nonexistent_dir_xyz': No such file or directory\n\n(exit 2)", {}],
  ["shell", { command: "exit 3" }, "\n(exit 3)", {}],
  ["shell", { command: "true" }, "(exit status 0)", {}],
  ["shell", { command: "true" }, "set: pipefail: unknown option name\n\n(exit 0)", {}],
  ["shell", { command: "pwd; ls", workdir: "<W>/sub" }, "<W>/sub\ndeeper\n(exit status 0)", {}],
  ["read", { path: "<W>/a.txt" }, "1\talpha\n2\tbeta\n3\tgamma\n4\tdelta\n\n\n(exit 0)", {}],
  ["read", { path: "<W>/a.txt", offset: 2, limit: 2 }, "     1\tbeta\n     2\tgamma\n     3\tdelta\n\n(exit 0)", {}],
  ["read", { path: "<W>/missing.txt" }, 'Error reading file: Cannot download <W>/missing.txt: {"error":"no such file: <W>/missing.txt"}\n', {}],
  ["write", { path: "<W>/new.txt", content: "one\ntwo\n" }, "Successfully wrote to <W>/new.txt\n\n(exit 0)", { existed: false }],
  ["write", { path: "<W>/new.txt", content: "overwritten\n" }, "Successfully wrote to <W>/new.txt\n\n(exit 0)", { existed: true }],
  ["write", { path: "<W>/sub/deeper/n.txt" }, "Successfully wrote to <W>/sub/deeper/n.txt\n\n(exit 0)", { existed: false }],
  ["edit", { path: "<W>/a.txt", oldString: "beta" }, "Successfully edited <W>/a.txt\n\n(exit 0)", {}],
  ["edit", { path: "<W>/b.txt", oldString: "x", replaceAll: true }, "Successfully edited <W>/b.txt\n\n(exit 0)", { replacements: 2 }],
  ["edit", { path: "<W>/a.txt", oldString: "zzz-not-there" }, "Error: old_string not found in <W>/a.txt", {}],
  ["edit", { path: "<W>/b.txt", oldString: "y", newString: "z" }, "Error: old_string appears 2 times in <W>/b.txt. Must be unique unless replace_all=true.", {}],
  ["glob", { pattern: "*.txt", path: "<W>" }, "<W>/a.txt\n<W>/new.txt\n\n(exit 0)", {}],
  ["glob", { pattern: "*.nope", path: "<W>" }, "set: pipefail: unknown option name\n\n(exit 0)", {}],
  ["grep", { pattern: "gamma", path: "<W>" }, "<W>/a.txt:3:gamma\n\n(exit 0)", {}],
  ["grep", { pattern: "a", path: "<W>", include: "*.txt" }, "<W>/a.txt:1:alpha\n<W>/a.txt:3:gamma\n<W>/a.txt:4:delta\n\n(exit 0)", {}],
  ["grep", { pattern: "no-such-text", path: "<W>" }, "set: pipefail: unknown option name\n\n(exit 1)", {}],
];

describe("toOpenCode", () => {
  CASES.forEach(([tool, input, envOut, extra], i) => {
    test(`${tool}-${i}: environment output becomes stock output`, () => {
      expect(toOpenCode(tool, envOut, input, CFG, extra)).toBe(stock(tool, input));
    });
  });

  test("grep across files matches OpenCode's layout", () => {
    const env = "/w/a.txt:1:alpha\n/w/b.txt:2:beta\n/w/b.txt:5:gamma\n\n(exit 0)";
    expect(toOpenCode("grep", env, { pattern: "a" })).toBe(
      "Found 3 matches\n/w/a.txt:\n  Line 1: alpha\n\n\n/w/b.txt:\n  Line 2: beta\n\n  Line 5: gamma\n",
    );
  });

  test("write and edit name files relative to /root", () => {
    expect(toOpenCode("write", "Successfully wrote to /root/hello.c\n\n(exit 0)", { path: "/root/hello.c" })).toBe(
      "Wrote file successfully: hello.c",
    );
    expect(toOpenCode("write", "Successfully wrote to /root/hello.c\n\n(exit 0)", { path: "hello.c" })).toBe(
      "Wrote file successfully: hello.c",
    );
  });

  test("environment errors are OpenCode tool errors", () => {
    expect(JSON.parse(toOpenCode("shell", "Error: tool_failed: sandbox gone")).error.type).toBe("tool.execution");
    expect(error("x")).toBe('{"error":{"type":"tool.execution","message":"x"},"content":[]}');
    expect(error("café")).toBe('{"error":{"type":"tool.execution","message":"caf\\u00e9"},"content":[]}');
    expect(JSON.parse(refusal("question")).error.message).toBe('This environment does not provide the "question" tool.');
  });

  test("web tool text passes through", () => {
    expect(toOpenCode("websearch", 'Search results for "x":\n\n1. A\n   http://a/')).toBe(
      'Search results for "x":\n\n1. A\n   http://a/',
    );
  });
});

describe("toEnv", () => {
  const CLI = { bash: ["command", "timeout"], grep: ["include", "path", "pattern"] };
  test("arguments", () => {
    expect(toEnv("shell", { command: "ls", workdir: "/home/dev/src/x" })).toEqual(["bash", { command: "cd /home/dev/src/x && ls" }]);
    expect(toEnv("shell", { command: "ls", workdir: "my dir" })).toEqual(["bash", { command: "cd 'my dir' && ls" }]);
    expect(toEnv("shell", { command: "make", timeout: 120000 }, CLI.bash)).toEqual(["bash", { command: "make", timeout: 120 }]);
    expect(toEnv("shell", { command: "make", timeout: 120000 }, ["command"])).toEqual(["bash", { command: "make" }]);
    expect(toEnv("read", { path: "/a", offset: 5, limit: 10 })).toEqual(["read", { file_path: "/a", offset: 5, limit: 10 }]);
    expect(toEnv("write", { path: "hello.c", content: "x" })).toEqual(["write", { file_path: "hello.c", content: "x" }]);
    expect(toEnv("edit", { path: "/a", oldString: "x", newString: "y", replaceAll: true })).toEqual([
      "edit",
      { file_path: "/a", old_string: "x", new_string: "y", replace_all: true },
    ]);
    expect(toEnv("grep", { pattern: "a.b", literal: true, path: "/s" })).toEqual(["grep", { pattern: "a\\.b", path: "/s" }]);
    expect(toEnv("grep", { pattern: "x", path: "/s", include: "*.c" }, CLI.grep)).toEqual([
      "grep",
      { pattern: "x", path: "/s", include: "*.c" },
    ]);
    expect(toEnv("grep", { pattern: "x", path: "/s", include: "*.c" }, ["glob", "path", "pattern"])).toEqual([
      "grep",
      { pattern: "x", path: "/s", glob: "*.c" },
    ]);
    expect(toEnv("glob", { pattern: "**/*.c" })).toEqual(["glob", { pattern: "**/*.c" }]);
  });
});

describe("renderToolOutput", () => {
  test("joins text blocks", () => {
    expect(renderToolOutput([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(renderToolOutput([{ type: "image", mimeType: "image/png", data: "xxxx" }])).toBe("[image image/png omitted: 4 bytes]");
  });

  test("keeps the head and the tail past the cap", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n");
    const out = renderToolOutput([{ type: "text", text }], 1000);
    expect(out.startsWith("line 1\n")).toBe(true);
    expect(out).toContain("line 1000");
    expect(out).toMatch(/\[… lines \d+–\d+ omitted \(\d+ bytes\); output was 1000 lines \/ \d+ bytes total …\]/);
    expect(out).toContain("[Tool output capped at 1000 bytes");
  });
});
