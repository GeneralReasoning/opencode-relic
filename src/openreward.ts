// A minimal client for an OpenReward environment session (the protocol of the Python SDK's
// openreward/api/environments/client.py and api/_session/): create a session, call its tools, keep it alive, tear it
// down. Used here for one GeneralReasoning/Retro1999 machine per OpenCode session.

import { log } from "./log";
import type { EnvBlock } from "./adapters";

export const DEFAULT_SESSIONS_URL = "https://sessions.openreward.ai";
const PING_MS = 10_000;
// A machine boot (or a backend still starting) can take minutes.
const CREATE_TIMEOUT_MS = 15 * 60_000;
// Hosts the session's api_key secret may reach from inside the environment (SDK augment_secrets_with_api_key).
const SECRET_HOSTS = [
  "sessions.openreward.ai",
  "api.openreward.ai",
  "search.openreward.ai",
  "sessions.openreward.internal",
  "api.openreward.internal",
  "search.openreward.internal",
];

export interface ToolResult {
  ok: boolean;
  blocks: EnvBlock[];
  finished?: boolean;
  error?: string;
}

export interface EnvSessionOptions {
  key: string;
  /** "namespace/name", e.g. GeneralReasoning/Retro1999. */
  deployment: string;
  taskSpec: Record<string, unknown>;
  envName?: string;
  baseURL?: string;
  fetch?: typeof fetch;
}

/** Thrown when the server says the session is gone (HTTP 404/410 on a session request). */
export class SessionGone extends Error {}

/** Server-sent events: yields [event, data] pairs. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<[string, string]> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let data: string[] = [];
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (!line) {
        if (event) yield [event, data.join("\n")];
        event = undefined;
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
  }
  if (event) yield [event, data.join("\n")];
}

export class EnvSession {
  readonly options: EnvSessionOptions;
  sid?: string;
  private ping?: ReturnType<typeof setInterval>;
  private closed = false;
  private failures = 0;
  /** Set when the server reports the session gone (pings fail with 404/410, or a call does). */
  gone?: string;

  constructor(options: EnvSessionOptions) {
    this.options = options;
  }

  private get base() {
    return (this.options.baseURL || DEFAULT_SESSIONS_URL).replace(/\/+$/, "");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "content-type": "application/json",
      "user-agent": "opencode-relic",
      "x-api-key": this.options.key,
      "x-deployment": this.options.deployment,
      ...(this.sid ? { "x-session-id": this.sid } : {}),
      ...extra,
    };
  }

  private secrets(): string {
    const entry = { value: this.options.key, allowed_domains: SECRET_HOSTS };
    return Buffer.from(JSON.stringify({ api_key: entry, OPENREWARD_API_KEY: entry })).toString("base64");
  }

  private async error(response: Response, what: string): Promise<Error> {
    const text = await response.text().catch(() => "");
    let detail = text.slice(0, 500);
    try {
      detail = String((JSON.parse(text) as { detail?: unknown }).detail ?? detail);
    } catch {}
    if (response.status === 401)
      return new Error(`OpenReward rejected the API key (${what}, HTTP 401): ${detail}`);
    if (response.status === 404 || response.status === 410)
      return new SessionGone(`${what}: HTTP ${response.status}: ${detail}`);
    return new Error(`${what} failed with HTTP ${response.status}: ${detail}`);
  }

  /** POST a streaming endpoint and return the JSON of its "end" event. */
  private async stream(
    path: string,
    body: Record<string, unknown>,
    extra: Record<string, string>,
    signal?: AbortSignal,
    onTask?: (id: string) => void,
  ): Promise<unknown> {
    let taskID: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const payload = taskID ? { ...body, task_id: taskID } : body;
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(`${this.base}${path}`, {
          method: "POST",
          headers: this.headers({ accept: "text/event-stream", ...extra }),
          body: JSON.stringify(payload),
          signal,
          // Bun: no idle timeout on a long tool call.
          timeout: false,
        } as RequestInit);
      } catch (e) {
        // A dropped connection after the server named the task resumes it; before that a retry would run it twice.
        if (signal?.aborted || !taskID || attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, Math.min(10_000, 500 * 2 ** attempt)));
        continue;
      }
      if (!response.ok) {
        const starting = response.headers.get("x-backend-state") === "starting";
        if ((starting || [502, 503, 504, 429].includes(response.status)) && attempt < 60) {
          await response.body?.cancel().catch(() => {});
          const after = Number(response.headers.get("retry-after")) || Math.min(10, 2 ** attempt);
          await new Promise((r) => setTimeout(r, Math.min(after, 10) * 1000));
          continue;
        }
        throw await this.error(response, path);
      }
      const chunks: string[] = [];
      try {
        for await (const [event, data] of sse(response.body!)) {
          if (event === "task_id") {
            taskID = data.trim();
            onTask?.(taskID);
          } else if (event === "chunk") chunks.push(data);
          else if (event === "end") {
            chunks.push(data);
            const text = chunks.join("");
            return text ? JSON.parse(text) : null;
          } else if (event === "error") throw new Error(data || "unknown error");
        }
      } catch (e) {
        if (signal?.aborted || !taskID || attempt >= 5 || (e instanceof Error && !/terminated|reset|socket|closed|network/i.test(e.message)))
          throw e;
        continue;
      }
      if (!taskID || attempt >= 5) throw new Error(`${path}: stream ended unexpectedly`);
    }
  }

  private async request(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const response = await (this.options.fetch ?? fetch)(`${this.base}${path}`, {
      method,
      headers: this.headers(extra),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });
    if (!response.ok) throw await this.error(response, path);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  /** Create the session and the environment (boots the machine). */
  async start(): Promise<void> {
    const started = Date.now();
    const secrets = { "x-secrets": this.secrets() };
    const res = (await this.stream(
      "/create_session",
      {},
      secrets,
      AbortSignal.timeout(CREATE_TIMEOUT_MS),
      (id) => (this.sid = id),
    )) as { sid?: string } | null;
    if (res?.sid) this.sid = res.sid;
    if (!this.sid) throw new Error("OpenReward did not return a session id");
    this.startPing();
    await this.request(
      "POST",
      "/create",
      {
        task_spec: this.options.taskSpec,
        ...(this.options.envName ? { env_name: this.options.envName } : {}),
      },
      secrets,
    );
    log({ source: "openreward", event: "start", deployment: this.options.deployment, sid: this.sid, task_spec: this.options.taskSpec, ms: Date.now() - started });
  }

  private startPing() {
    this.ping = setInterval(() => {
      if (this.closed) return;
      this.request("POST", "/ping")
        .then(() => (this.failures = 0))
        .catch((e) => {
          this.failures++;
          if (e instanceof SessionGone || this.failures >= 5) {
            this.gone = e instanceof Error ? e.message : String(e);
            this.stopPing();
          }
        });
    }, PING_MS);
    (this.ping as { unref?: () => void }).unref?.();
  }

  private stopPing() {
    if (this.ping) clearInterval(this.ping);
    this.ping = undefined;
  }

  /** The environment's tools: name -> argument names. */
  async tools(): Promise<Record<string, string[]>> {
    const res = (await this.request("GET", "/tools")) as { tools?: { name: string; input_schema?: { properties?: Record<string, unknown> } }[] };
    const out: Record<string, string[]> = {};
    for (const t of res?.tools ?? []) out[t.name] = Object.keys(t.input_schema?.properties ?? {}).sort();
    return out;
  }

  async call(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    if (this.gone) throw new SessionGone(this.gone);
    const started = Date.now();
    const res = (await this.stream("/call", { name, input }, {}, signal)) as {
      ok: boolean;
      output?: { blocks?: EnvBlock[]; finished?: boolean };
      error?: string;
    };
    log({ source: "openreward", event: "call", sid: this.sid, tool: name, ok: res?.ok, ms: Date.now() - started });
    if (!res?.ok) return { ok: false, blocks: [], error: res?.error ?? "tool call failed" };
    return { ok: true, blocks: res.output?.blocks ?? [], finished: res.output?.finished };
  }

  /** Tear the environment and the session down. Safe to call more than once. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPing();
    if (!this.sid) return;
    const signal = AbortSignal.timeout(30_000);
    const status: Record<string, number | string> = {};
    for (const path of ["/delete", "/delete_session"]) {
      try {
        const response = await (this.options.fetch ?? fetch)(`${this.base}${path}`, {
          method: "POST",
          headers: this.headers(),
          signal,
        });
        status[path] = response.status;
      } catch (e) {
        status[path] = String(e);
      }
    }
    log({ source: "openreward", event: "stop", sid: this.sid, status });
  }
}
