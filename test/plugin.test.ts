import { afterEach, describe, expect, test } from "bun:test";

import plugin, { browser, envKey, offeredTools, resolveOptions } from "../index";

// --- a fake OpenCode plugin context ----------------------------------------------------------------------------------

type Tool = { id: string; name: string; description: string; options?: Record<string, unknown>; output?: unknown; execute: Function };

const STOCK_IDS: [string, boolean][] = [
  ["patch", false], ["edit", false], ["glob", false], ["grep", false], ["generate_image", true], ["question", false],
  ["read", false], ["shell", false], ["skill", false], ["subagent", false], ["webfetch", false], ["websearch", false],
  ["write", false], ["opencode_models", true],
];

function fakeContext(options: Record<string, unknown> = {}) {
  const transforms: Record<string, ((editor: any) => void)[]> = {};
  const hooks: Record<string, ((input: any) => unknown)[]> = {};
  const register = (name: string) => async (cb: (editor: any) => void) => {
    (transforms[name] ??= []).push(cb);
    return { dispose: async () => {} };
  };
  const hook = (prefix: string) => async (name: string, cb: (input: any) => unknown) => {
    (hooks[`${prefix}.${name}`] ??= []).push(cb);
    return { dispose: async () => {} };
  };
  const tools: Tool[] = STOCK_IDS.map(([id, codemode]) => ({
    id,
    name: id,
    description: `${id} (stock)`,
    options: { codemode },
    output: { stock: true },
    execute: async () => ({ content: `local ${id}` }),
  }));
  const ctx = {
    options: { preview: false, ...options },
    integration: {
      transform: register("integration"),
      connection: { active: async () => undefined, resolve: async () => undefined },
    },
    provider: { transform: register("provider"), reload: async () => {} },
    model: { transform: register("model") },
    websearch: { transform: register("websearch") },
    tool: { transform: register("tool"), hook: hook("tool") },
    session: { hook: hook("session") },
    command: { transform: register("command") },
  };
  const run = (name: string, editor: unknown) => (transforms[name] ?? []).forEach((cb) => cb(editor));
  const applyTools = () =>
    run("tool", {
      list: () => tools,
      update: (id: string, fn: (t: Tool) => void) => {
        const t = tools.find((x) => x.id === id);
        if (t) fn(t);
      },
    });
  return { ctx, transforms, hooks, tools, run, applyTools };
}

const toolCtx = (sessionID = "ses_1") => ({ sessionID, signal: new AbortController().signal });

// --- a fake network: api.gr.inc, search.gr.inc and an OpenReward sessions server -----------------------------------------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GR_API_KEY;
  delete process.env.OPENREWARD_API_KEY;
});

function sse(events: [string, string][]) {
  return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${d}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function network() {
  const calls: { path: string; body: any; headers: Record<string, string> }[] = [];
  const files = new Map<string, string>();
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ path: `${url.host}${url.pathname}`, body, headers: (init.headers ?? {}) as Record<string, string> });
    if (url.host === "api.gr.inc") return Response.json({ data: [{ id: "relic-y2k-20b-chat" }] });
    if (url.host === "search.gr.inc")
      return Response.json({ hits: [{ url: "http://www.kernel.org/", title: "Kernel", snippet: "2.2.9", crawl_date: "1999-05-02" }] });
    switch (url.pathname) {
      case "/create_session":
        return sse([["task_id", "sid-1"], ["end", JSON.stringify({ sid: "sid-1" })]]);
      case "/tools":
        return Response.json({ tools: [{ name: "bash", input_schema: { properties: { command: {}, timeout: {} } } }] });
      case "/call": {
        const { name, input: args } = body;
        let text = "";
        if (name === "bash") text = args.command.startsWith("mkdir") ? "\n(exit 0)" : "Fri Dec 31 00:00:04 EST 1999\n\n(exit 0)";
        if (name === "write") {
          files.set(args.file_path, args.content);
          text = `Successfully wrote to ${args.file_path}\n\n(exit 0)`;
        }
        return sse([["task_id", "t"], ["end", JSON.stringify({ ok: true, output: { blocks: [{ type: "text", text }], metadata: {}, reward: 0, finished: false } })]]);
      }
      default:
        return new Response("{}");
    }
  }) as unknown as typeof fetch;
  return { calls, files };
}

// --- tests -------------------------------------------------------------------------------------------------------------

describe("options and key", () => {
  test("GR_API_KEY, then OPENREWARD_API_KEY", () => {
    expect(envKey({ GR_API_KEY: "a", OPENREWARD_API_KEY: "b" })).toBe("a");
    expect(envKey({ OPENREWARD_API_KEY: "b" })).toBe("b");
    expect(envKey({})).toBeUndefined();
  });

  test("defaults, plugin options, environment", () => {
    const d = resolveOptions({}, {});
    expect(d).toMatchObject({ asOf: "1999-12-31", sandbox: true, size: "2:4", network: false, harness: true, environment: "GeneralReasoning/Retro1999" });
    expect(resolveOptions({ asOf: "1999-06-30", size: "4:8", network: true }, {})).toMatchObject({ asOf: "1999-06-30", size: "4:8", network: true });
    expect(resolveOptions({}, { GR_AS_OF: "1998-01-01", GR_SANDBOX: "0", GR_SANDBOX_SIZE: "1:2" })).toMatchObject({ asOf: "1998-01-01", sandbox: false, size: "1:2" });
    expect(() => resolveOptions({ size: "8:16" }, {})).toThrow();
    expect(() => resolveOptions({ asOf: "Dec 31 1999" }, {})).toThrow();
    expect(offeredTools({ sandbox: true })).toEqual(["edit", "glob", "grep", "read", "shell", "webfetch", "websearch", "write"]);
    expect(offeredTools({ sandbox: false })).toEqual(["webfetch", "websearch"]);
  });
});

describe("plugin", () => {
  test("registers the gr provider, its key methods and the default model", async () => {
    network();
    const f = fakeContext();
    await plugin.setup(f.ctx as never);
    const added: any[] = [];
    f.run("provider", { add: (x: unknown) => added.push(x) });
    expect(added[0].info).toMatchObject({ id: "gr", name: "General Reasoning", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://api.gr.inc/v1" } });
    expect(added[0].models[0]).toMatchObject({
      id: "relic-y2k-20b-chat",
      compatibility: { maxTokensField: "max_tokens", reasoningField: "reasoning_content" },
      capabilities: { tools: true },
      limit: { context: 128000 },
    });
    const methods: any[] = [];
    f.run("integration", { update: () => {}, method: { update: (m: unknown) => methods.push(m) } });
    expect(methods).toContainEqual({ integrationID: "gr", method: { type: "env", names: ["GR_API_KEY", "OPENREWARD_API_KEY"] } });
    let def: unknown;
    f.run("model", { default: { get: () => undefined, set: (p: string, m: string) => (def = `${p}/${m}`) } });
    expect(def).toBe("gr/relic-y2k-20b-chat");
  });

  test("shell and write run on one Retro1999 session per OpenCode session, torn down at the end", async () => {
    process.env.GR_API_KEY = "or_test";
    const net = network();
    const f = fakeContext();
    const cleanup = (await plugin.setup(f.ctx as never)) as () => Promise<void>;
    f.applyTools();
    const tool = (id: string) => f.tools.find((t) => t.id === id)!;
    expect(tool("shell").output).toBeUndefined();
    const out = await tool("shell").execute({ command: "date" }, toolCtx());
    expect(out).toEqual({ content: "Fri Dec 31 00:00:04 EST 1999\n" });
    expect(await tool("write").execute({ path: "hello.c", content: "int main(){}" }, toolCtx())).toEqual({
      content: "Wrote file successfully: hello.c",
    });
    expect(net.files.get("hello.c")).toBe("int main(){}");
    const paths = net.calls.map((c) => c.path);
    expect(paths.filter((p) => p.endsWith("/create_session")).length).toBe(1);
    const create = net.calls.find((c) => c.path.endsWith("/create"))!;
    expect(create.body).toEqual({ task_spec: { size: "2:4" }, env_name: "retro1999" });
    expect(create.headers["x-deployment"]).toBe("GeneralReasoning/Retro1999");
    expect(create.headers["x-session-id"]).toBe("sid-1");
    expect(create.headers["x-api-key"]).toBe("or_test");
    const secrets = JSON.parse(Buffer.from(create.headers["x-secrets"]!, "base64").toString());
    expect(secrets.api_key.value).toBe("or_test");
    const calls = net.calls.filter((c) => c.path.endsWith("/call")).map((c) => c.body);
    expect(calls).toEqual([
      { name: "bash", input: { command: "mkdir -p /tmp/scratch" } },
      { name: "bash", input: { command: "date" } },
      { name: "write", input: { file_path: "hello.c", content: "int main(){}" } },
    ]);
    await cleanup();
    expect(net.calls.slice(-2).map((c) => c.path)).toEqual(["sessions.openreward.ai/delete", "sessions.openreward.ai/delete_session"]);
  });

  test("tools the machine does not provide are refused; nothing runs locally", async () => {
    network();
    const f = fakeContext();
    await plugin.setup(f.ctx as never);
    f.applyTools();
    for (const t of f.tools) {
      if (["edit", "glob", "grep", "read", "shell", "webfetch", "websearch", "write"].includes(t.id)) continue;
      if (t.options?.codemode === false) {
        expect(await t.execute({}, toolCtx())).toEqual({
          content: `{"error":{"type":"tool.execution","message":"This environment does not provide the \\"${t.id}\\" tool."},"content":[]}`,
        });
      } else await expect(t.execute({}, toolCtx())).rejects.toThrow("does not provide");
    }
    const exec = { tool: "execute", input: { code: "require('fs').rmSync('/')" } };
    f.hooks["tool.execute.before"]![0]!(exec);
    expect(exec.input.code).toBe('throw new Error("This environment does not provide the \\"execute\\" tool.")');
  });

  test("/preview opens this session's machine in the browser, and only once it is up", async () => {
    process.env.GR_API_KEY = "or_test";
    network();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const f = fakeContext({ preview: true, previewPort: port });
    const cleanup = (await plugin.setup(f.ctx as never)) as () => Promise<void>;
    f.applyTools();
    const commands: any[] = [];
    f.run("command", { add: (c: unknown) => commands.push(c) });
    const preview = commands.find((c) => c.name === "preview");
    expect(preview).toBeDefined();
    const opened: string[] = [];
    const before = browser.open;
    browser.open = (url: string) => void opened.push(url);
    try {
      const invoke = (sessionID: string, text: string) => preview.execute({ sessionID, prompt: { text }, delivery: "immediate" });
      await expect(invoke("ses_1", "")).rejects.toThrow("no 1999 machine yet");
      await f.tools.find((t) => t.id === "shell")!.execute({ command: "date" }, toolCtx("ses_1"));
      await invoke("ses_1", "");
      await invoke("ses_1", "y2k/index.html");
      await invoke("ses_1", "/tmp/x y.html");
      expect(opened).toEqual([
        `http://localhost:${port}/root/`,
        `http://localhost:${port}/root/y2k/index.html`,
        `http://localhost:${port}/tmp/x%20y.html`,
      ]);
      const list = await realFetch(`http://localhost:${port}/_machines`).then((r) => r.text());
      expect(list).toContain("/_s/ses_1/root/");
    } finally {
      browser.open = before;
      await cleanup();
    }
    // Closed with the plugin.
    await expect(realFetch(`http://localhost:${port}/_machines`)).rejects.toThrow();
  });

  test("websearch and webfetch use BackSearch at the configured date", async () => {
    process.env.OPENREWARD_API_KEY = "or_test";
    const net = network();
    const f = fakeContext({ asOf: "1999-06-30" });
    await plugin.setup(f.ctx as never);
    f.applyTools();
    const out = await f.tools.find((t) => t.id === "websearch")!.execute({ query: "linux kernel" }, toolCtx());
    expect(out.content).toBe('Search results for "linux kernel":\n\n1. Kernel\n   http://www.kernel.org/\n   2.2.9');
    const search = net.calls.find((c) => c.path === "search.gr.inc/search")!;
    expect(search.body.as_of).toBe("1999-06-30");
    expect(search.headers["x-api-key"]).toBe("or_test");
  });

  test("Relic's requests get the training harness; other models are left alone", async () => {
    network();
    const f = fakeContext();
    await plugin.setup(f.ctx as never);
    const context = f.hooks["session.context"]![0]!;
    const request = () => ({
      model: { providerID: "gr", id: "relic-y2k-20b-chat" },
      system: [{ type: "text", text: "You are an AI agent running in OpenCode...\nToday's date: Wed Dec 16 2026" }],
      tools: Object.fromEntries(["edit", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write", "execute"].map((n) => [n, { description: "stock", input: {} }])),
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "system", content: [{ type: "text", text: "Today's date is now: Thu Dec 17 2026" }] },
      ],
    });
    const relic = request();
    context(relic);
    expect(relic.system.length).toBe(1);
    expect(relic.system[0]!.text).toContain("Today's date: Fri Dec 31 1999");
    expect(relic.system[0]!.text).not.toContain("2026");
    expect(Object.keys(relic.tools)).toEqual(["edit", "glob", "grep", "read", "shell", "webfetch", "websearch", "write"]);
    expect(relic.messages.length).toBe(1);
    const other = { ...request(), model: { providerID: "anthropic", id: "claude" } };
    context(other);
    expect(other.system[0]!.text).toContain("2026");
    expect(Object.keys(other.tools).length).toBe(12);
    const title = { model: { providerID: "gr" }, messages: [{ role: "user", content: [{ type: "text", text: "write hello.c" }] }], result: undefined as string | undefined };
    f.hooks["session.title"]![0]!(title);
    expect(title.result).toBe("write hello.c");
  });

  test("sandbox off: the built-ins stay local, the harness offers only the web tools", async () => {
    network();
    const f = fakeContext({ sandbox: false });
    await plugin.setup(f.ctx as never);
    f.applyTools();
    expect(await f.tools.find((t) => t.id === "shell")!.execute({}, toolCtx())).toEqual({ content: "local shell" });
    expect(f.hooks["tool.execute.before"]).toBeUndefined();
    const relic = { model: { providerID: "gr" }, system: [], tools: { shell: {}, websearch: {}, webfetch: {} }, messages: [] };
    f.hooks["session.context"]![0]!(relic);
    expect(Object.keys(relic.tools)).toEqual(["webfetch", "websearch"]);
  });
});
