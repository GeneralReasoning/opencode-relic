import type { Plugin } from "@opencode/plugin"

export const endpoint = "https://search.openreward.ai/search"
export const PROVIDER_ID = "openreward"
const ENV = "OPENREWARD_API_KEY"
const TIMEOUT_MS = 25_000
const RESULTS = 8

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

/** OpenReward search is point-in-time; for live use the cutoff is today (UTC). */
export const today = (now = new Date()) => now.toISOString().slice(0, 10)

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

export async function search(
  query: string,
  options: { key?: string; signal?: AbortSignal; fetch?: typeof fetch; now?: Date } = {},
): Promise<SearchResult[]> {
  if (!options.key) {
    throw new Error(
      `OpenReward web search needs an API key: run /connect or set ${ENV} (get one at https://openreward.ai/keys)`,
    )
  }
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS)
  const url = process.env.OPENREWARD_SEARCH_URL || endpoint
  const response = await (options.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "x-api-key": options.key },
    body: JSON.stringify({ query, as_of: today(options.now), k: RESULTS }),
    signal,
  })
  if (!response.ok) {
    const retry = response.headers.get("retry-after")
    const detail = (await response.text()).slice(0, 200)
    throw new Error(
      `OpenReward web search failed with HTTP ${response.status}${retry ? ` (retry after ${retry}s)` : ""}: ${detail}`,
    )
  }
  return toResults(await response.json())
}

const plugin: Plugin.Plugin = {
  id: "openreward.websearch",
  async setup(ctx) {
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
          const connection = await ctx.integration.connection.active(PROVIDER_ID)
          const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
          const key = credential?.type === "key" ? credential.key : process.env[ENV]
          return search(query, { key, signal })
        },
      })
    })
  },
}

export default plugin
