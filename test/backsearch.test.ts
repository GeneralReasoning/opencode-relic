import { describe, expect, test } from "bun:test";

import {
  BackSearchUnavailable,
  fetchCandidates,
  fetchText,
  isPeriodHit,
  NOT_FOUND_TEMPLATE,
  renderPage,
  renderSearch,
  searchText,
} from "../src/backsearch";

type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

function fake(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const call = { url, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetch: f };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const HITS = {
  hits: [
    { url: "http://www.kernel.org/", title: "The Linux Kernel Archives", snippet: "The latest stable version of the Linux kernel is: 2.2.13", crawl_date: "1999-11-02T00:00:00Z", corpus: "older_web" },
    { url: "http://www.kernel.org/", title: "dup", snippet: "dup", crawl_date: "1999-11-02T00:00:00Z" },
    { url: "http://late.example.com/", title: "Too late", snippet: "x", crawl_date: "2000-01-03T00:00:00Z" },
    { url: "http://undated.example.com/", title: "Undated", snippet: "x" },
    { url: "https://en.wikipedia.org/wiki/Linux", title: "Linux - Wikipedia", snippet: "x", crawl_date: "1999-01-01" },
    { url: "https://modern.example.com/", title: "https older_web", snippet: "x", crawl_date: "1999-01-01", corpus: "older_web" },
    { url: "https://www.sec.gov/x.txt", title: "10-K", snippet: "10-K\nAnnual   report", crawl_date: "1999-03-01" },
  ],
};

describe("search", () => {
  test("posts the query at 31 December 1999 with the key and renders as training did", async () => {
    const f = fake(() => json(HITS));
    const text = await searchText("linux kernel", { key: "or_secret", fetch: f.fetch });
    expect(f.calls[0]!.url).toBe("https://search.gr.inc/search");
    expect(f.calls[0]!.headers["x-api-key"]).toBe("or_secret");
    expect(f.calls[0]!.body).toEqual({ query: "linux kernel", as_of: "1999-12-31", k: 10 });
    expect(text).toBe(
      'Search results for "linux kernel":\n\n' +
        "1. The Linux Kernel Archives\n   http://www.kernel.org/\n   The latest stable version of the Linux kernel is: 2.2.13\n\n" +
        "2. 10-K\n   https://www.sec.gov/x.txt\n   Annual report",
    );
  });

  test("a configured date is sent and enforced", async () => {
    const f = fake(() => json(HITS));
    const text = await searchText("x y", { key: "k", fetch: f.fetch, asOf: "1999-06-30" });
    expect(f.calls[0]!.body.as_of).toBe("1999-06-30");
    expect(text).toBe('Search results for "x y":\n\n1. 10-K\n   https://www.sec.gov/x.txt\n   Annual report');
    const none = await searchText("x y", { key: "k", fetch: f.fetch, asOf: "1998-12-31" });
    expect(none).toStartWith('No pages found for "x y".');
  });

  test("period filter", () => {
    expect(isPeriodHit({ url: "http://a.com/", crawl_date: "1999-12-31T23:59:59Z" }, "1999-12-31")).toBe(true);
    expect(isPeriodHit({ url: "http://a.com/", crawl_date: "2000-01-01" }, "1999-12-31")).toBe(false);
    expect(isPeriodHit({ url: "http://www.youtube.com/x", crawl_date: "1999-01-01" }, "1999-12-31")).toBe(false);
  });

  test("snippets are cut at 300 characters, unmatched phrases noted", () => {
    const long = "word ".repeat(100);
    const out = renderSearch("q", [{ url: "http://a.com/", title: "A", snippet: long }], ["exact phrase"]);
    expect(out).toContain('No page contains the exact phrase "exact phrase".');
    expect(out.split("\n").at(-1)!.endsWith(" ...")).toBe(true);
  });

  test("an outage is text, a missing or rejected key is an error", async () => {
    expect(await searchText("x y", { key: "k", fetch: fake(() => json({ detail: "boom" }, 500)).fetch })).toBe(
      "The search engine is not responding right now. Try again in a moment.",
    );
    await expect(searchText("x y", {})).rejects.toBeInstanceOf(BackSearchUnavailable);
    await expect(searchText("x y", { key: "bad", fetch: fake(() => json({ detail: "no" }, 401)).fetch })).rejects.toThrow("HTTP 401");
  });
});

describe("fetch", () => {
  test("renders a captured page", async () => {
    const f = fake(() => json({ url: "http://www.redhat.com/", title: "REDHAT.COM", text: "Red Hat Linux 6.1", crawl_date: "1999-11-27T21:17:28Z" }));
    expect(await fetchText("www.redhat.com", { key: "k", fetch: f.fetch })).toBe(
      "Page: http://www.redhat.com\nTitle: REDHAT.COM\n\nRed Hat Linux 6.1",
    );
    expect(f.calls[0]!.body).toEqual({ url: "http://www.redhat.com", as_of: "1999-12-31", summarize: false });
  });

  test("tries respellings, never the live web, then 404s", async () => {
    const f = fake(() => json({ detail: "not captured" }, 404));
    const out = await fetchText("http://example.com/a/", { key: "k", fetch: f.fetch });
    expect(out).toBe(NOT_FOUND_TEMPLATE("http://example.com/a/"));
    expect(f.calls.every((c) => c.url === "https://search.gr.inc/fetch")).toBe(true);
    expect(f.calls.map((c) => c.body.url)).toEqual(fetchCandidates("http://example.com/a/"));
    expect(f.calls.length).toBe(6);
  });

  test("a capture after the date is not shown", async () => {
    const f = fake(() => json({ url: "http://a.com/", text: "new", crawl_date: "2003-01-01" }));
    expect(await fetchText("http://a.com/", { key: "k", fetch: f.fetch })).toBe(NOT_FOUND_TEMPLATE("http://a.com/"));
  });

  test("modern hosts, bad addresses, redirects, long pages", async () => {
    expect(await fetchText("https://en.wikipedia.org/wiki/X", { key: "k" })).toBe(
      NOT_FOUND_TEMPLATE("https://en.wikipedia.org/wiki/X"),
    );
    expect(await fetchText("nonsense", { key: "k" })).toContain("is not a web address");
    expect(renderPage("http://a.com/", { url: "http://a.com/", redirect: { to: "http://b.com/", status: 301 } })).toBe(
      "301 Moved: http://a.com/ redirects to http://b.com/. Fetch that address to follow it.",
    );
    expect(renderPage("http://a.com/", { url: "http://a.com/", text: "x".repeat(30_000) })).toEndWith(
      "\n... (page continues; cut off here)",
    );
  });
});
