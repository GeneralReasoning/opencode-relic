// BackSearch (search.gr.inc): point-in-time web search and page fetch.
//
// Results are rendered the way the Y2K environments' web tools rendered them in training (EventForecastY2K
// `web.py`, from ResearchY2K): "Search results for ..." with numbered title / address / snippet, and fetched pages
// as "Page: <url>\nTitle: <title>\n\n<text>". Everything the model reads is written from inside the cutoff: no
// corpus names, cutoff dates or "archive" in results or errors. There is no live-web fallback.

import { log } from "./log";

export const DEFAULT_SEARCH_URL = "https://search.gr.inc";
export const DEFAULT_AS_OF = "1999-12-31";
const TIMEOUT_MS = 30_000;
export const SEARCH_K = 10;
export const SNIPPET_CHARS = 300;
export const FETCH_MAX_CHARS = 24_000;
const MAX_FETCH_CANDIDATES = 6;
const MAX_REPAIR_ATTEMPTS = 3;

export const NOT_FOUND_TEMPLATE = (url: string) =>
  `404 Not Found: ${url} could not be opened. The page may have moved, or the address may be wrong. Do not keep ` +
  "guessing variations of this address; pick another page from your search results instead.";

export interface BackSearchOptions {
  key?: string;
  asOf?: string;
  baseURL?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface Hit {
  url: string;
  title?: string | null;
  snippet?: string | null;
  crawl_date?: string | null;
  publish_date?: string | null;
  corpus?: string | null;
}

export interface Page {
  url: string;
  title?: string | null;
  text?: string | null;
  crawl_date?: string | null;
  redirect?: { to?: string; status?: number } | null;
}

/** Thrown when BackSearch answers 404 for a URL (no capture on or before the cutoff). */
export class NotCaptured extends Error {}

/** A key problem or an outage: the user has to act, rephrasing will not help. */
export class BackSearchUnavailable extends Error {}

const base = (o: BackSearchOptions) =>
  (o.baseURL || DEFAULT_SEARCH_URL).replace(/\/+$/, "");

async function post(
  path: string,
  body: Record<string, unknown>,
  o: BackSearchOptions,
): Promise<unknown> {
  if (!o.key)
    throw new BackSearchUnavailable(
      "General Reasoning web search needs an API key: set GR_API_KEY (or OPENREWARD_API_KEY), or run /connect " +
        "-> General Reasoning. Get a key at https://platform.gr.inc/keys",
    );
  const signal = o.signal
    ? AbortSignal.any([o.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);
  const target = `${base(o)}${path}`;
  const started = Date.now();
  const response = await (o.fetch ?? fetch)(target, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": o.key,
    },
    body: JSON.stringify(body),
    signal,
  });
  log({ source: "backsearch", endpoint: target, status: response.status, ms: Date.now() - started, ...body });
  if (!response.ok) {
    const text = await response.text();
    let detail = text.slice(0, 300);
    try {
      detail = String((JSON.parse(text) as { detail?: unknown }).detail ?? detail);
    } catch {}
    if (response.status === 404 && path === "/fetch") throw new NotCaptured(detail);
    if (response.status === 401 || response.status === 403 || response.status === 402)
      throw new BackSearchUnavailable(`General Reasoning web search rejected the API key (HTTP ${response.status}): ${detail}`);
    throw new Error(`HTTP ${response.status}: ${detail}`);
  }
  return response.json();
}

// --- filtering (web.py) ---------------------------------------------------------------------------------------------

/** True unless `date` is after the cutoff (inclusive). An undated hit is dropped. */
export const withinCutoff = (date: string | null | undefined, cutoff: string) =>
  Boolean(date) && date!.slice(0, 10) <= cutoff;

// Modern sites whose pages are dated by their content rather than their capture; they break the 1999 world.
const MODERN_HOST =
  /(^|\.)(fandom\.com|wikia\.com|wordpress\.com|blogspot\.[a-z.]+|github\.io|tumblr\.com|medium\.com|substack\.com|google\.com|youtube\.com|facebook\.com|twitter\.com|wikipedia\.org|reddit\.com|theguardian\.com|imsdb\.com|kacl780\.net|snltranscripts\.jt\.org|ulrikchristensen\.dk|web\.archive\.org)$/i;

const hostname = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

export const isModernHost = (url: string) => MODERN_HOST.test(hostname(url));

export function isPeriodHit(hit: Hit, cutoff: string): boolean {
  const url = hit.url || "";
  if (!withinCutoff(hit.crawl_date, cutoff) || isModernHost(url)) return false;
  if (hit.corpus === "older_web" && url.startsWith("https://")) return false;
  return true;
}

function cleanSnippet(text: string, title: string): string {
  let t = text || "";
  if (title && t.startsWith(title)) t = t.slice(title.length);
  t = t.replace(/\s+/g, " ").trim();
  if (t.length > SNIPPET_CHARS) {
    const cut = t.slice(0, SNIPPET_CHARS);
    const space = cut.lastIndexOf(" ");
    t = (space >= 0 ? cut.slice(0, space) : cut) + " ...";
  }
  return t;
}

export function renderSearch(query: string, hits: Hit[], unmatched: string[] = []): string {
  const notes = unmatched.map((p) => `No page contains the exact phrase "${p}".`);
  if (notes.length) notes.push("");
  if (!hits.length)
    return [
      ...notes,
      `No pages found for "${query}". Try different keywords, a shorter query, or the name of the organisation ` +
        "that would publish this.",
    ].join("\n");
  const lines = [`Search results for "${query}":`, "", ...notes];
  hits.forEach((hit, i) => {
    const title = (hit.title || "").trim() || hit.url || "";
    lines.push(`${i + 1}. ${title}`);
    lines.push(`   ${hit.url || ""}`);
    const snippet = cleanSnippet(hit.snippet || "", title);
    if (snippet) lines.push(`   ${snippet}`);
    lines.push("");
  });
  return lines.join("\n").replace(/\s+$/, "");
}

/** Hits in the period, deduplicated, at most SEARCH_K. */
export function periodHits(body: unknown, cutoff: string): Hit[] {
  const raw = (body as { hits?: unknown })?.hits;
  if (!Array.isArray(raw)) throw new Error("unexpected search response");
  const seen = new Set<string>();
  const hits: Hit[] = [];
  for (const hit of raw as Hit[]) {
    const url = hit?.url;
    if (typeof url !== "string" || !url || seen.has(url) || !isPeriodHit(hit, cutoff)) continue;
    seen.add(url);
    hits.push(hit);
    if (hits.length >= SEARCH_K) break;
  }
  return hits;
}

function unmatchedPhrases(body: unknown): string[] {
  const p = (body as { unmatched_phrases?: unknown })?.unmatched_phrases;
  if (!Array.isArray(p)) return [];
  return p.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 4);
}

/** Raw search: the hits in the period (for OpenCode's web search provider list). */
export async function searchHits(query: string, o: BackSearchOptions = {}): Promise<Hit[]> {
  const asOf = o.asOf || DEFAULT_AS_OF;
  return periodHits(await post("/search", { query, as_of: asOf, k: SEARCH_K }, o), asOf);
}

/** The websearch tool's text, as training's web_search rendered it. */
export async function searchText(query: string, o: BackSearchOptions = {}): Promise<string> {
  const q = (query || "").trim();
  if (q.length < 2) return "Please enter a search query.";
  const asOf = o.asOf || DEFAULT_AS_OF;
  let body: unknown;
  try {
    body = await post("/search", { query: q, as_of: asOf, k: SEARCH_K }, o);
  } catch (e) {
    if (e instanceof BackSearchUnavailable || o.signal?.aborted) throw e;
    return "The search engine is not responding right now. Try again in a moment.";
  }
  return renderSearch(q, periodHits(body, asOf), unmatchedPhrases(body));
}

// --- fetch -------------------------------------------------------------------------------------------------------------

/** Strip whitespace, add a missing scheme, reject what can't be a URL. */
export function normaliseUrl(input: string): string | null {
  let url = (input || "").trim().replace(/^[<>"']+|[<>"']+$/g, "");
  if (!url) return null;
  if (!url.includes("://")) url = `http://${url}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname.includes(".")) return null;
  return url;
}

interface Parts {
  scheme: string;
  netloc: string;
  path: string;
  rest: string;
}

function split(url: string): Parts {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(.*)$/i.exec(url);
  if (!m) return { scheme: "http", netloc: "", path: url, rest: "" };
  return { scheme: m[1]!, netloc: m[2]!, path: m[3]!, rest: m[4]! };
}

const join = (p: Parts) => `${p.scheme}://${p.netloc}${p.path}${p.rest}`;

/** Cosmetic respellings of `url` worth retrying after a 404 (web_repair.url_variants). */
export function urlVariants(url: string): string[] {
  const parts = split(url);
  let decoded = parts.path;
  try {
    decoded = decodeURIComponent(parts.path);
  } catch {}
  const variants: string[] = [];
  let b = url;
  if (decoded !== parts.path) {
    b = join({ ...parts, path: decoded });
    variants.push(b);
  }
  const p = split(b);
  if (p.path && p.path !== "/") {
    const flipped = p.path.endsWith("/") ? p.path.slice(0, -1) : `${p.path}/`;
    variants.push(join({ ...p, path: flipped }));
  }
  const host = p.netloc.startsWith("www.") ? p.netloc.slice(4) : `www.${p.netloc}`;
  variants.push(join({ ...p, netloc: host }));
  const seen = new Set([url]);
  return variants
    .filter((v) => !seen.has(v) && (seen.add(v), true))
    .slice(0, MAX_REPAIR_ATTEMPTS);
}

/** The URL as given, then the other scheme, then the repair ladder under each scheme. */
export function fetchCandidates(url: string): string[] {
  const parts = split(url);
  const other = join({ ...parts, scheme: parts.scheme === "http" ? "https" : "http" });
  const ordered = [url, other, ...urlVariants(url), ...urlVariants(other)];
  const seen = new Set<string>();
  return ordered.filter((u) => !seen.has(u) && (seen.add(u), true)).slice(0, MAX_FETCH_CANDIDATES);
}

export function renderPage(url: string, page: Page): string {
  const target = page.redirect?.to;
  if (target && hostname(target) !== hostname(url))
    return `${page.redirect?.status ?? 302} Moved: ${url} redirects to ${target}. Fetch that address to follow it.`;
  let text = (page.text || "").trim();
  if (!text) return `${url} loaded, but the page has no text.`;
  if (text.length > FETCH_MAX_CHARS)
    text = `${text.slice(0, FETCH_MAX_CHARS)}\n... (page continues; cut off here)`;
  let header = `Page: ${url}`;
  if (page.title) header += `\nTitle: ${page.title.trim()}`;
  return `${header}\n\n${text}`;
}

/** The webfetch tool's text, as training's web_fetch rendered it. */
export async function fetchText(input: string, o: BackSearchOptions = {}): Promise<string> {
  const url = normaliseUrl(input);
  if (url === null)
    return `'${input}' is not a web address. Use a full address such as http://www.example.com/page.html.`;
  if (isModernHost(url)) return NOT_FOUND_TEMPLATE(url);
  const asOf = o.asOf || DEFAULT_AS_OF;
  for (const candidate of fetchCandidates(url)) {
    let page: Page;
    try {
      page = (await post("/fetch", { url: candidate, as_of: asOf, summarize: false }, o)) as Page;
    } catch (e) {
      if (e instanceof NotCaptured) continue;
      if (e instanceof BackSearchUnavailable || o.signal?.aborted) throw e;
      return `The server for ${url} is not responding right now. Try again later or use another page.`;
    }
    if (!withinCutoff(page?.crawl_date, asOf)) continue;
    return renderPage(candidate, page);
  }
  return NOT_FOUND_TEMPLATE(url);
}
