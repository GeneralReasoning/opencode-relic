# opencode-openreward

[OpenReward](https://openreward.ai/search) web search and fetch for [OpenCode](https://opencode.ai).

OpenReward Search covers news, SEC filings, arXiv, Wikipedia and the web.

## What it does

- **Search:** adds OpenReward as an OpenCode web search provider. Once it is selected, every
  `websearch` call goes to OpenReward.
- **Fetch:** routes OpenCode's `webfetch` tool through OpenReward, so pages come from OpenReward's
  archive. There is still one fetch tool, and the model has no choice to make. Pages OpenReward has
  not captured, and requests for raw HTML, are fetched live as usual.

Searches and fetches use today's date as the cutoff.

## Install

Requires OpenCode V2.

```sh
opencode plugin add opencode-openreward
```

Connect a key with `/connect` → OpenReward, or set `OPENREWARD_API_KEY`
(get one at https://openreward.ai/keys). Then select the provider:

```jsonc title="opencode.jsonc"
{
  "websearch": { "provider": "openreward" },
}
```

## Pricing and limits

Every key starts with $10 of free credit. After that, searches cost $10 per 1,000 and fetches $2 per 1,000.
Each key can make 2 searches per second sustained, with bursts up to 20.
See https://openreward.ai/search.

## Debugging

Set `OPENREWARD_LOG` to a file path to append one JSON line per request to OpenReward. Each line
records the endpoint, status, duration and query or URL; the key is never written.

## Development

```sh
bun install && bun test && npx tsc --noEmit
```

`OPENREWARD_BASE_URL` overrides `https://search.openreward.ai` (staging or a local mock).
