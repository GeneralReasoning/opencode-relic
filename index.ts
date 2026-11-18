import type { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"

export const BASE_URL = "https://search.openreward.ai"
export const endpoint = `${BASE_URL}/search`
export const fetchEndpoint = `${BASE_URL}/fetch`
export const PROVIDER_ID = "openreward"
export const FETCH_TOOL = "openreward_fetch"
const ENV = "OPENREWARD_API_KEY"
const TIMEOUT_MS = 25_000
const RESULTS = 8
/** Keeps one fetched page from flooding the model's context. */
const MAX_TEXT_CHARS = 100_000

interface Hit {
  url: string
  title?: string | null
  snippet?: string | null
  publish_date?: string | null
}

export interface SearchResult {
  url: string
  title?: string
  content?: string
  time: { published?: number }
}

export interface FetchedPage {
  url: string
  title?: string
  text: string
  crawl_date?: string
  publish_date?: string
  truncated: boolean
}

type Options = { key?: string; signal?: AbortSignal; fetch?: typeof fetch; now?: Date }

/** OpenReward is point-in-time; for live use the cutoff is today (UTC). */
export const today = (now = new Date()) => now.toISOString().slice(0, 10)

const base = () => (process.env.OPENREWARD_BASE_URL || BASE_URL).replace(/\/$/, "")

/** Debug: when OPENREWARD_LOG is set to a file path, every request to OpenReward is appended to it as JSON. */
function log(row: Record<string, unknown>) {
  const file = process.env.OPENREWARD_LOG
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), source: "opencode-openreward", ...row }) + "\n")
  } catch {}
}

/** Thrown when OpenReward has no capture of a URL on or before the cutoff (HTTP 404 from /fetch). */
export class NotCaptured extends Error {}

async function post(path: string, label: string, body: Record<string, unknown>, options: Options): Promise<unknown> {
  if (!options.key) {
    throw new Error(
      `OpenReward ${label} needs an API key: run /connect or set ${ENV} (get one at https://openreward.ai/keys)`,
    )
  }
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS)
  const started = Date.now()
  const target = `${base()}${path}`
  const response = await (options.fetch ?? fetch)(target, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "x-api-key": options.key },
    body: JSON.stringify(body),
    signal,
  })
  log({ http: "POST", endpoint: target, status: response.status, ms: Date.now() - started, ...body })
  if (!response.ok) {
    const retry = response.headers.get("retry-after")
    const text = await response.text()
    let detail = text.slice(0, 300)
    try {
      detail = String((JSON.parse(text) as { detail?: unknown }).detail ?? detail)
    } catch {}
    if (response.status === 404 && path === "/fetch") throw new NotCaptured(detail)
    throw new Error(
      `OpenReward ${label} failed with HTTP ${response.status}${retry ? ` (retry after ${retry}s)` : ""}: ${detail}`,
    )
  }
  return response.json()
}

export function toResults(body: unknown): SearchResult[] {
  const hits = (body as { hits?: unknown })?.hits
  if (!Array.isArray(hits)) throw new Error("OpenReward search returned an unexpected response")
  return (hits as Hit[])
    .filter((hit) => typeof hit?.url === "string")
    .map((hit) => {
      const published = hit.publish_date ? Date.parse(hit.publish_date) : NaN
      return {
        url: hit.url,
        ...(hit.title ? { title: hit.title } : {}),
        ...(hit.snippet ? { content: hit.snippet } : {}),
        time: Number.isFinite(published) ? { published } : {},
      }
    })
}

export async function search(query: string, options: Options = {}): Promise<SearchResult[]> {
  return toResults(await post("/search", "web search", { query, as_of: today(options.now), k: RESULTS }, options))
}

export function toPage(body: unknown): FetchedPage {
  const page = body as { url?: unknown; title?: unknown; text?: unknown; crawl_date?: unknown; publish_date?: unknown }
  if (typeof page?.url !== "string" || typeof page.text !== "string") {
    throw new Error("OpenReward fetch returned an unexpected response")
  }
  const truncated = page.text.length > MAX_TEXT_CHARS
  return {
    url: page.url,
    ...(typeof page.title === "string" && page.title ? { title: page.title } : {}),
    text: truncated ? page.text.slice(0, MAX_TEXT_CHARS) : page.text,
    ...(typeof page.crawl_date === "string" ? { crawl_date: page.crawl_date } : {}),
    ...(typeof page.publish_date === "string" ? { publish_date: page.publish_date } : {}),
    truncated,
  }
}

export async function fetchPage(url: string, asOf: string | undefined, options: Options = {}): Promise<FetchedPage> {
  return toPage(await post("/fetch", "fetch", { url, as_of: asOf || today(options.now) }, options))
}

export function render(page: FetchedPage) {
  const header = [
    page.title ? `# ${page.title}` : undefined,
    `URL: ${page.url}`,
    page.publish_date ? `Published: ${page.publish_date}` : undefined,
    page.crawl_date ? `Captured: ${page.crawl_date}` : undefined,
  ].filter(Boolean)
  return `${header.join("\n")}\n\n${page.text}${page.truncated ? `\n\n[truncated at ${MAX_TEXT_CHARS} characters]` : ""}`
}

const plugin: Plugin.Plugin = {
  id: "openreward.websearch",
  async setup(ctx) {
    const key = async () => {
      const connection = await ctx.integration.connection.active(PROVIDER_ID)
      const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
      return credential?.type === "key" ? credential.key : process.env[ENV]
    }

    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => (integration.name = "OpenReward"))
      editor.method.update({ integrationID: PROVIDER_ID, method: { type: "key" } })
      editor.method.update({ integrationID: PROVIDER_ID, method: { type: "env", names: [ENV] } })
    })

    await ctx.websearch.transform((editor) => {
      editor.add({
        id: PROVIDER_ID,
        name: "OpenReward",
        async execute({ query }, { signal }) {
          return search(query, { key: await key(), signal })
        },
      })
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: FETCH_TOOL,
        // A first-class tool (like webfetch), not only a function inside Code Mode programs.
        options: { codemode: false },
        description: [
          "Fetch the full text of a web page from OpenReward's archive (news, SEC filings, arXiv, Wikipedia and the web).",
          "Use this to read pages returned by web search before falling back to webfetch.",
          "Returns the newest capture on or before `as_of` (default: today), with its title and dates.",
          "If OpenReward has no capture of the URL it says so; then use webfetch for the live page.",
        ].join(" "),
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "The http(s) URL to fetch." },
            as_of: {
              type: "string",
              description:
                "Optional YYYY-MM-DD cutoff: return the page as it was on or before this date. Defaults to today.",
            },
          },
          required: ["url"],
          additionalProperties: false,
        },
        async execute(input, context) {
          const { url, as_of } = input as { url: string; as_of?: string }
          try {
            const page = await fetchPage(url, as_of, { key: await key(), signal: context.signal })
            return {
              content: render(page),
              metadata: {
                provider: PROVIDER_ID,
                url: page.url,
                crawl_date: page.crawl_date ?? null,
                truncated: page.truncated,
              },
            }
          } catch (error) {
            if (!(error instanceof NotCaptured)) throw error
            return {
              content: `OpenReward has no capture of ${url}${as_of ? ` on or before ${as_of}` : ""}. Use webfetch to read the live page.`,
              metadata: { provider: PROVIDER_ID, url, captured: false },
            }
          }
        },
      })
    })
  },
}

export default plugin
