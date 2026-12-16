// General Reasoning plugin for OpenCode: Relic-Y2K as a coding agent on a 1999 machine, as it was trained.
//
//  * provider `gr` (api.gr.inc, OpenAI-compatible) with Relic-Y2K;
//  * websearch / webfetch through BackSearch (search.gr.inc) at a fixed date, 31 December 1999 by default, never the
//    live web;
//  * OpenCode's shell, read, write, edit, glob and grep run on a GeneralReasoning/Retro1999 machine on OpenReward
//    (Red Hat Linux 6.1, booted on 31 December 1999), one machine per OpenCode session; every other built-in is
//    refused, so nothing the model asks for runs on this computer;
//  * for Relic's requests, OpenCode's system prompt and tool list are replaced by the reduced harness Relic was trained
//    with (oc-reduced-v5) and OpenCode's own date and host lines are removed from the conversation.
//
// One key (an `or_...` key from platform.gr.inc) drives all of it: GR_API_KEY, then OPENREWARD_API_KEY, then the key
// saved with /connect -> General Reasoning.

import { spawn } from "node:child_process";

import type { Plugin } from "@opencode/plugin";

import {
  CLI_TOOLSET_PARAMS,
  DEFAULT_MAP,
  MACHINE_TOOLS,
  error,
  refusal,
  renderToolOutput,
  toEnv,
  toOpenCode,
} from "./src/adapters";
import {
  DEFAULT_AS_OF,
  DEFAULT_SEARCH_URL,
  fetchText,
  searchHits,
  searchText,
} from "./src/backsearch";
import { WORKDIR, neutralMessages, systemText, toolList } from "./src/harness";
import { log } from "./src/log";
import { DEFAULT_SESSIONS_URL, EnvSession, SessionGone } from "./src/openreward";
import { DEFAULT_PREVIEW_PORT, startPreview, type PreviewMachine, type PreviewServer } from "./src/preview";

export * from "./src/adapters";
export * from "./src/backsearch";
export * from "./src/harness";
export { EnvSession, SessionGone } from "./src/openreward";
export * from "./src/preview";

export const PROVIDER_ID = "gr";
export const PROVIDER_NAME = "General Reasoning";
export const KEY_ENVS = ["GR_API_KEY", "OPENREWARD_API_KEY"] as const;
export const DEFAULT_API_URL = "https://api.gr.inc/v1";
export const DEFAULT_MODEL = "relic-y2k-20b-chat";
export const DEFAULT_ENVIRONMENT = "GeneralReasoning/Retro1999";
const WEB_TOOLS = ["websearch", "webfetch"] as const;
const SIZES = ["1:2", "2:4", "4:8"];

/** Known models: display name and context window. Others listed by /v1/models get the same defaults. */
const KNOWN_MODELS: Record<string, { name: string; context: number }> = {
  "relic-y2k-20b-chat": { name: "Relic-Y2K-20B-Chat", context: 128_000 },
};

export interface Options {
  /** BackSearch date, YYYY-MM-DD (default 1999-12-31). */
  asOf: string;
  /** Run OpenCode's file and shell tools on a Retro1999 machine (default true). false leaves them on this computer. */
  sandbox: boolean;
  /** Machine size "1:2" | "2:4" | "4:8" (CPUs:GB, default 2:4). */
  size: string;
  /** Give the machine web access through an HTTP proxy (default false: offline, as in 1999 for most PCs). */
  network: boolean;
  /** Replace OpenCode's system prompt and tool list with Relic's training harness for gr models (default true). */
  harness: boolean;
  /** Make gr/relic-y2k-20b-chat the default model when no other default is set (default true). */
  defaultModel: boolean;
  /** Serve the machine's files to your browser at http://localhost:<previewPort>/ (default true, with the sandbox). */
  preview: boolean;
  /** Port for the preview, on 127.0.0.1 only (default 1999; the next free one if taken). */
  previewPort: number;
  environment: string;
  apiURL: string;
  searchURL: string;
  sessionsURL: string;
}

const bool = (v: unknown, fallback: boolean) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && v !== "") return !/^(0|false|no|off)$/i.test(v);
  return fallback;
};

/** Plugin options (opencode.json `plugins: [{ package, options }]`), then GR_* environment variables, then defaults. */
export function resolveOptions(
  raw: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
): Options {
  const str = (k: string, e: string | undefined, fallback: string) =>
    typeof raw[k] === "string" && raw[k] ? String(raw[k]) : e || fallback;
  const size = str("size", env.GR_SANDBOX_SIZE, "2:4");
  const asOf = str("asOf", env.GR_AS_OF, DEFAULT_AS_OF);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error(`asOf must be YYYY-MM-DD, got ${asOf}`);
  if (!SIZES.includes(size)) throw new Error(`size must be one of ${SIZES.join(", ")}, got ${size}`);
  const previewPort = Number(raw.previewPort ?? (env.GR_PREVIEW_PORT || DEFAULT_PREVIEW_PORT));
  if (!Number.isInteger(previewPort) || previewPort < 1 || previewPort > 65535)
    throw new Error(`previewPort must be a port number, got ${String(raw.previewPort ?? env.GR_PREVIEW_PORT)}`);
  return {
    asOf,
    size,
    sandbox: bool(raw.sandbox, bool(env.GR_SANDBOX, true)),
    network: bool(raw.network, bool(env.GR_SANDBOX_NETWORK, false)),
    harness: bool(raw.harness, bool(env.GR_HARNESS, true)),
    defaultModel: bool(raw.defaultModel, true),
    preview: bool(raw.preview, bool(env.GR_PREVIEW, true)),
    previewPort,
    environment: str("environment", env.GR_SANDBOX_ENV, DEFAULT_ENVIRONMENT),
    apiURL: str("apiURL", env.GR_BASE_URL, DEFAULT_API_URL).replace(/\/+$/, ""),
    searchURL: str("searchURL", env.GR_SEARCH_URL, DEFAULT_SEARCH_URL).replace(/\/+$/, ""),
    sessionsURL: str("sessionsURL", env.OPENREWARD_SESSION_URL, DEFAULT_SESSIONS_URL).replace(/\/+$/, ""),
  };
}

/** The key from the environment: GR_API_KEY, then OPENREWARD_API_KEY. */
export function envKey(env: Record<string, string | undefined> = process.env): string | undefined {
  for (const name of KEY_ENVS) if (env[name]) return env[name];
  return undefined;
}

export function modelInfo(id: string, contextOverride?: number) {
  const known = KNOWN_MODELS[id];
  return {
    id,
    modelID: id,
    providerID: PROVIDER_ID,
    type: "chat",
    name: known?.name ?? id,
    compatibility: { maxTokensField: "max_tokens", reasoningField: "reasoning_content" },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: contextOverride ?? known?.context ?? 128_000, output: 32_000 },
  };
}

/** Model ids from GET /v1/models (works with or without a key). */
export async function listModels(apiURL: string, key?: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const response = await fetcher(`${apiURL}/models`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`GET /models: HTTP ${response.status}`);
  const body = (await response.json()) as { data?: { id?: unknown }[] };
  const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && !!id);
  if (!ids.length) throw new Error("GET /models listed no models");
  return ids.sort();
}

/** The tools Relic is offered: the machine's when the sandbox is on, and the web tools. */
export const offeredTools = (o: Pick<Options, "sandbox">): string[] =>
  [...(o.sandbox ? MACHINE_TOOLS : []), ...WEB_TOOLS].sort();

/** Open a URL in the default browser of this computer, best effort. */
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/** How /preview opens a URL (replaceable in tests). */
export const browser = { open: openBrowser };

interface Sandbox {
  env: EnvSession;
  params: Record<string, string[]>;
}

const plugin: Plugin.Plugin = {
  id: "generalreasoning.relic",
  async setup(ctx) {
    const o = resolveOptions((ctx.options ?? {}) as Record<string, unknown>);

    const key = async (): Promise<string | undefined> => {
      const fromEnv = envKey();
      if (fromEnv) return fromEnv;
      try {
        const connection = await ctx.integration.connection.active(PROVIDER_ID);
        const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined;
        return credential?.type === "key" ? credential.key : undefined;
      } catch {
        return undefined;
      }
    };
    const needKey = (what: string) =>
      new Error(
        `${what} needs a General Reasoning API key: set GR_API_KEY (or OPENREWARD_API_KEY), or run /connect -> ` +
          `${PROVIDER_NAME}. Get one at https://platform.gr.inc/keys`,
      );

    // --- key and provider --------------------------------------------------------------------------------------------
    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => (integration.name = PROVIDER_NAME));
      editor.method.update({ integrationID: PROVIDER_ID, method: { type: "key" } });
      editor.method.update({ integrationID: PROVIDER_ID, method: { type: "env", names: [...KEY_ENVS] } });
    });

    let models = [DEFAULT_MODEL];
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: PROVIDER_ID,
          name: PROVIDER_NAME,
          activation: "auto",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: o.apiURL },
          integrationID: PROVIDER_ID,
        },
        models: models.map((id) => modelInfo(id)),
      } as never);
    });
    // The model list, from the API (the built-in entry stands until it answers).
    void key()
      .then((k) => listModels(o.apiURL, k))
      .then(async (ids) => {
        if (JSON.stringify(ids) === JSON.stringify(models)) return;
        models = ids;
        await ctx.provider.reload();
      })
      .catch((e) => log({ source: "models", error: String(e) }));

    if (o.defaultModel) {
      await ctx.model.transform((editor) => {
        if (!editor.default.get()) editor.default.set(PROVIDER_ID, DEFAULT_MODEL);
      });
    }

    // --- web: BackSearch at a fixed date, no live web ----------------------------------------------------------------
    await ctx.websearch.transform((editor) => {
      editor.add({
        id: "backsearch",
        name: `BackSearch (${PROVIDER_NAME})`,
        async execute({ query }, { signal }) {
          const hits = await searchHits(query, { key: await key(), asOf: o.asOf, baseURL: o.searchURL, signal });
          return hits.map((hit) => {
            const published = hit.publish_date ? Date.parse(hit.publish_date) : Number.NaN;
            return {
              url: hit.url,
              ...(hit.title ? { title: hit.title } : {}),
              ...(hit.snippet ? { content: hit.snippet } : {}),
              time: Number.isFinite(published) ? { published } : {},
            };
          });
        },
      });
    });

    const web = (id: (typeof WEB_TOOLS)[number]) => async (input: unknown, context: { signal: AbortSignal }) => {
      const k = await key();
      if (!k) throw needKey(id);
      const a = (input ?? {}) as { query?: string; url?: string };
      const options = { key: k, asOf: o.asOf, baseURL: o.searchURL, signal: context.signal };
      // A key problem (BackSearchUnavailable) is thrown: the user has to act on it.
      const text = id === "websearch" ? await searchText(a.query ?? "", options) : await fetchText(a.url ?? "", options);
      return { content: toOpenCode(id, text, a as Record<string, unknown>) };
    };

    // --- the 1999 machine ---------------------------------------------------------------------------------------------
    const sandboxes = new Map<string, Promise<Sandbox>>();
    const startSandbox = async (sessionID: string): Promise<Sandbox> => {
      const k = await key();
      if (!k) throw needKey("The Retro1999 machine");
      const [namespace, name] = o.environment.split("/");
      const env = new EnvSession({
        key: k,
        deployment: o.environment,
        taskSpec: { size: o.size, ...(o.network ? { network: true } : {}) },
        envName: (name ?? namespace ?? "").toLowerCase() || undefined,
        baseURL: o.sessionsURL,
      });
      try {
        await env.start();
        let params = CLI_TOOLSET_PARAMS;
        try {
          params = { ...params, ...(await env.tools()) };
        } catch {}
        // The prompt says /tmp/scratch exists (training made it at the start of every episode).
        await env.call(DEFAULT_MAP.shell![0]!, { command: "mkdir -p /tmp/scratch" }).catch(() => {});
        log({ source: "sandbox", event: "ready", session: sessionID, sid: env.sid });
        return { env, params };
      } catch (e) {
        await env.stop();
        throw e;
      }
    };
    // Machines that are up, for the preview: it serves these and never starts one.
    const ready = new Map<string, { sandbox: Sandbox; lastUsed: number }>();
    const forget = (sessionID: string, sandbox?: Sandbox) => {
      if (!sandbox || ready.get(sessionID)?.sandbox === sandbox) ready.delete(sessionID);
    };
    const sandboxFor = (sessionID: string) => {
      let s = sandboxes.get(sessionID);
      if (!s) {
        s = startSandbox(sessionID);
        sandboxes.set(sessionID, s);
        s.then(
          (sandbox) => ready.set(sessionID, { sandbox, lastUsed: Date.now() }),
          () => sandboxes.delete(sessionID),
        );
      }
      return s;
    };

    const machine = (id: string) => async (input: unknown, context: { sessionID: string; signal: AbortSignal }) => {
      const sandbox = await sandboxFor(context.sessionID);
      const live = ready.get(context.sessionID);
      if (live) live.lastUsed = Date.now();
      const target = DEFAULT_MAP[id]![0]!;
      const [name, args] = toEnv(id, (input ?? {}) as Record<string, unknown>, sandbox.params[target]);
      let result;
      try {
        result = await sandbox.env.call(name, args, context.signal);
      } catch (e) {
        if (context.signal.aborted) throw e;
        if (e instanceof SessionGone || sandbox.env.gone) {
          sandboxes.delete(context.sessionID);
          forget(context.sessionID, sandbox);
          void sandbox.env.stop();
          return { content: error("environment failure: the machine was shut down; a new one starts with the next call.") };
        }
        return { content: error(`environment failure: ${e instanceof Error ? e.message : String(e)}`) };
      }
      if (!result.ok) return { content: error(result.error ?? "tool call failed") };
      return {
        content: toOpenCode(id, renderToolOutput(result.blocks), (input ?? {}) as Record<string, unknown>, { workdir: WORKDIR }),
      };
    };

    // --- tools ----------------------------------------------------------------------------------------------------------
    await ctx.tool.transform((editor) => {
      for (const tool of editor.list()) {
        const id = tool.id;
        editor.update(id, (t) => {
          if ((WEB_TOOLS as readonly string[]).includes(id)) {
            t.output = undefined;
            t.execute = web(id as (typeof WEB_TOOLS)[number]) as never;
          } else if (o.sandbox && (MACHINE_TOOLS as readonly string[]).includes(id)) {
            t.output = undefined;
            t.execute = machine(id) as never;
          } else if (o.sandbox) {
            // Nothing else runs here: a tool the machine does not provide is refused, as in training.
            const direct = (t.options as { codemode?: unknown } | undefined)?.codemode === false;
            if (direct) t.output = undefined;
            t.execute = (async () => {
              if (direct) return { content: refusal(id) };
              throw new Error(JSON.parse(refusal(id)).error.message);
            }) as never;
          }
        });
      }
    });

    if (o.sandbox) {
      // Code Mode's `execute` is not in the tool registry: replace the model's program before anything runs.
      await ctx.tool.hook("execute.before", (input) => {
        if (input.tool !== "execute") return;
        const message = JSON.parse(refusal("execute")).error.message as string;
        input.input = { code: `throw new Error(${JSON.stringify(message)})` };
      });
    }

    // --- preview: the machine's files in your browser ----------------------------------------------------------------------
    let preview: PreviewServer | undefined;
    if (o.sandbox && o.preview) {
      const asMachine = (id: string, m: { sandbox: Sandbox; lastUsed: number }): PreviewMachine => ({
        id,
        lastUsed: m.lastUsed,
        run: async (command) => {
          if (m.sandbox.env.gone) throw new Error("the machine was shut down");
          const result = await m.sandbox.env.call(DEFAULT_MAP.shell![0]!, { command });
          if (!result.ok) throw new Error(result.error ?? "the machine refused the read");
          return result.blocks.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n");
        },
      });
      try {
        preview = await startPreview({
          port: o.previewPort,
          log,
          source: {
            current: () => {
              let best: [string, { sandbox: Sandbox; lastUsed: number }] | undefined;
              for (const entry of ready) if (!best || entry[1].lastUsed > best[1].lastUsed) best = entry;
              return best && asMachine(best[0], best[1]);
            },
            get: (id) => {
              const m = ready.get(id);
              return m && asMachine(id, m);
            },
            list: () => [...ready].map(([id, m]) => asMachine(id, m)),
          },
        });
      } catch (e) {
        log({ source: "preview", error: `not started: ${String(e)}` });
      }

      // /preview [path]: open a file or folder of this session's machine in the default browser. Nothing goes to the
      // model: the command neither prompts the session nor adds a message to it.
      await ctx.command.transform((editor) => {
        editor.add({
          name: "preview",
          description: "open a file from the 1999 machine in your browser [path, default /root/]",
          execute: async (input) => {
            if (!preview) throw new Error("The preview server is not running (see GR_LOG for why).");
            const live = ready.get(input.sessionID);
            if (!live)
              throw new Error("This session has no 1999 machine yet: it starts on Relic's first command on the machine.");
            live.lastUsed = Date.now();
            const arg = input.prompt.text.trim().replace(/^["']|["']$/g, "");
            const path = !arg ? "/root/" : arg.startsWith("/") ? arg : `/root/${arg}`;
            const url = preview.url(path);
            log({ source: "preview", event: "open", url });
            browser.open(url);
          },
        });
      });
    }

    // --- Relic's training harness -------------------------------------------------------------------------------------
    const names = offeredTools(o);
    const system = systemText(names);
    const isRelic = (model: unknown) => o.harness && (model as { providerID?: string } | undefined)?.providerID === PROVIDER_ID;
    const reduce = (request: { model: unknown; system: unknown[]; tools: Record<string, unknown>; messages: unknown[] }) => {
      if (!isRelic(request.model)) return;
      const available = new Set(Object.keys(request.tools ?? {}));
      request.system = [{ type: "text", text: system }];
      request.tools = toolList(names.filter((n) => available.has(n)));
      request.messages = neutralMessages(request.messages as never[]);
    };
    await ctx.session.hook("context", (input) => reduce(input as never));
    await ctx.session.hook("compaction", (input) => reduce(input as never));
    // Training ran with OpenCode's title agent disabled: name the session from its first line instead of asking Relic.
    await ctx.session.hook("title", (input) => {
      if (!isRelic(input.model)) return;
      const first = (input.messages as { role?: string; content?: unknown }[]).find((m) => m.role === "user");
      const text = Array.isArray(first?.content)
        ? (first!.content as { text?: unknown }[]).map((p) => (typeof p.text === "string" ? p.text : "")).join(" ")
        : String(first?.content ?? "");
      const line = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      input.result = line.length > 60 ? `${line.slice(0, 57)}...` : line || "Relic session";
    });

    return async () => {
      await preview?.close().catch(() => {});
      const all = [...sandboxes.values()];
      sandboxes.clear();
      ready.clear();
      await Promise.all(all.map((s) => s.then((x) => x.env.stop()).catch(() => {})));
    };
  },
};

export default plugin;
