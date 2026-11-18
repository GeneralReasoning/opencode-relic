import { describe, expect, test } from "bun:test";
import plugin, {
  endpoint,
  fetchEndpoint,
  fetchPage,
  NotCaptured,
  render,
  search,
  toResults,
  today,
} from "./index";

const body = {
  mode: "hybrid",
  hits: [
    {
      url: "https://effect.website",
      title: "Effect",
      snippet: "Effect documentation",
      publish_date: "2026-01-02T00:00:00Z",
      corpus: "cc_news",
    },
    {
      url: "https://example.com",
      title: null,
      snippet: null,
      publish_date: null,
    },
  ],
};

describe("opencode-openreward", () => {
  test("maps hits to OpenCode web search results", () => {
    expect(toResults(body)).toEqual([
      {
        url: "https://effect.website",
        title: "Effect",
        content: "Effect documentation",
        time: { published: Date.parse("2026-01-02T00:00:00Z") },
      },
      { url: "https://example.com", time: {} },
    ]);
  });

  test("sends a point-in-time request with the key", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const now = new Date("2026-11-17T23:59:00Z");
    await search("effect typescript", { key: "or_secret", fetch: fake, now });
    expect(calls[0]!.url).toBe(endpoint);
    expect(
      (calls[0]!.init.headers as Record<string, string>)["x-api-key"],
    ).toBe("or_secret");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      query: "effect typescript",
      as_of: "2026-11-17",
      k: 8,
    });
    expect(today(now)).toBe("2026-11-17");
  });

  test("explains a missing key and surfaces HTTP errors", async () => {
    await expect(search("x")).rejects.toThrow("/connect");
    const limited = (async () =>
      new Response('{"detail":"rate limit exceeded"}', {
        status: 429,
        headers: { "retry-after": "3" },
      })) as unknown as typeof fetch;
    await expect(search("x", { key: "k", fetch: limited })).rejects.toThrow(
      "HTTP 429 (retry after 3s)",
    );
  });

  test("registers the integration and the web search provider", async () => {
    const integrations: Record<string, unknown[]> = {};
    let provider: { id: string; execute: Function } | undefined;
    let transform: ((editor: unknown) => void) | undefined;
    await plugin.setup({
      integration: {
        transform: async (fn: Function) =>
          fn({
            update: () => {},
            method: {
              update: (m: { integrationID: string; method: unknown }) =>
                (integrations[m.integrationID] ??= []).push(m.method),
            },
          }),
        connection: {
          active: async () => undefined,
          resolve: async () => undefined,
        },
      },
      websearch: {
        transform: async (fn: Function) =>
          fn({ add: (p: typeof provider) => (provider = p) }),
      },
      tool: {
        transform: async (fn: (editor: unknown) => void) =>
          void (transform = fn),
      },
    } as never);
    expect(integrations.openreward).toEqual([
      { type: "key" },
      { type: "env", names: ["OPENREWARD_API_KEY"] },
    ]);
    expect(provider?.id).toBe("openreward");
    expect(transform).toBeDefined();
  });

  test("fetches a page as of a date and renders it", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({
          url: "https://docs.python.org/3/x.html",
          title: "Free threading",
          text: "Body text",
          crawl_date: "2025-06-24T23:09:15Z",
          publish_date: null,
        }),
      );
    }) as unknown as typeof fetch;
    const page = await fetchPage(
      "https://docs.python.org/3/x.html",
      "2025-07-01",
      { key: "k", fetch: fake },
    );
    expect(calls[0]!.url).toBe(fetchEndpoint);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      url: "https://docs.python.org/3/x.html",
      as_of: "2025-07-01",
    });
    expect(render(page)).toBe(
      "# Free threading\nURL: https://docs.python.org/3/x.html\nCaptured: 2025-06-24T23:09:15Z\n\nBody text",
    );
  });

  test("reports a missing capture distinctly from other errors", async () => {
    const missing = (async () =>
      new Response(
        '{"detail":"no capture of https://a.b/ on or before 2026-11-18"}',
        {
          status: 404,
        },
      )) as unknown as typeof fetch;
    const error = await fetchPage("https://a.b/", undefined, {
      key: "k",
      fetch: missing,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(NotCaptured);
    expect(error.message).toContain("no capture");
  });

  test("routes webfetch through OpenReward and falls back to the live page", async () => {
    const original = globalThis.fetch;
    const asserted: unknown[] = [];
    const live: unknown[] = [];
    let status = 200;
    globalThis.fetch = (async () =>
      status === 200
        ? new Response(
            JSON.stringify({
              url: "https://a.b/",
              title: "A",
              text: "Archived",
              crawl_date: "2026-01-01",
            }),
          )
        : new Response('{"detail":"no capture"}', {
            status,
          })) as unknown as typeof fetch;
    try {
      const webfetch: {
        name: string;
        execute: (input: unknown, context: never) => Promise<unknown>;
      } = {
        name: "webfetch",
        execute: async (input) => {
          live.push(input);
          return {
            content: "live page",
            metadata: { contentType: "text/html" },
          };
        },
      };
      await plugin.setup({
        integration: {
          transform: async () => {},
          connection: {
            active: async () => ({}),
            resolve: async () => ({ type: "key", key: "k" }),
          },
        },
        websearch: { transform: async () => {} },
        permission: {
          assert: async (input: unknown) => void asserted.push(input),
        },
        tool: {
          transform: async (fn: Function) =>
            fn({
              update: (_: string, update: (tool: typeof webfetch) => void) =>
                update(webfetch),
            }),
        },
      } as never);
      const context = {
        sessionID: "s",
        agent: "build",
        messageID: "m",
        id: "c",
        signal: new AbortController().signal,
      };

      const archived = await webfetch.execute(
        { url: "https://a.b/#x", format: "markdown" },
        context as never,
      );
      expect(archived).toMatchObject({
        metadata: { provider: "openreward", crawl_date: "2026-01-01" },
      });
      expect((archived as { content: string }).content).toContain("Archived");
      expect(asserted).toMatchObject([
        { action: "webfetch", resources: ["https://a.b/"] },
      ]);
      expect(live).toEqual([]);

      status = 404;
      expect(
        await webfetch.execute(
          { url: "https://a.b/new", format: "markdown" },
          context as never,
        ),
      ).toEqual({
        content: "live page",
        metadata: {
          contentType: "text/html",
          provider: "live",
          fallback: "not_captured",
        },
      });
      status = 429;
      expect(
        await webfetch.execute(
          { url: "https://a.b/new", format: "markdown" },
          context as never,
        ),
      ).toMatchObject({
        metadata: { provider: "live", fallback: "openreward_error" },
      });
      await webfetch.execute(
        { url: "https://a.b/", format: "html" },
        context as never,
      );
      expect(live).toHaveLength(3);
    } finally {
      globalThis.fetch = original;
    }
  });
});
