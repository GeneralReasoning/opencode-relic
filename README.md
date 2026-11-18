# opencode-openreward

[OpenReward](https://openreward.ai/search) web search for [OpenCode](https://opencode.ai).

OpenReward Search is point-in-time search over news, SEC filings, arXiv, Wikipedia and the web,
with a matching `/fetch` that returns a page as it was on a given date. This plugin adds it as an
OpenCode web search provider and routes OpenCode's `webfetch` tool through OpenReward, so there is one
fetch tool. Pages OpenReward has not captured, and raw HTML requests, are fetched live as usual. Searches
and fetches use today's date as the cutoff.

## Install

```sh
opencode plugin add opencode-openreward
```

Then connect a key with `/connect` → OpenReward, or set `OPENREWARD_API_KEY`
(get one at https://openreward.ai/keys), and select the provider:

```jsonc title="opencode.jsonc"
{
  "websearch": { "provider": "openreward" },
}
```

## Pricing and limits

Every key starts with $10 of free credit. $10 per 1,000 searches, $2 per 1,000 fetches; each key gets 2 searches/sec sustained, 20 burst.
See https://openreward.ai/search.

## Development

```sh
bun install && bun test && npx tsc --noEmit
```

`OPENREWARD_BASE_URL` overrides `https://search.openreward.ai` (staging or a local mock).
