<p align="center"><img src="assets/relic.gif" alt="RELIC: Relic-Y2K in OpenCode, on a 1999 machine" width="100%"></p>

# opencode-relic

Run **Relic-Y2K** as a coding agent in [OpenCode](https://opencode.ai), on a computer that thinks it is
31 December 1999.

- **The model.** Relic-Y2K-20B-Chat, from the General Reasoning API.
- **A 1999 machine.** Relic's commands and file edits run on a [Retro1999](https://openreward.ai/GeneralReasoning/Retro1999)
  PC with Red Hat Linux 6.1. Nothing runs on your computer.
- **The 1999 web.** Web search and page fetches go to [BackSearch](https://platform.gr.inc/backsearch), fixed at
  31 December 1999.
- **Its training harness.** Relic gets the system prompt and tools it was trained with, and never sees today's date.
- **Preview.** Type `/preview` to see what it made in your own browser.

One key from [platform.gr.inc](https://platform.gr.inc) covers all of it. The
[Coding guide](https://platform.gr.inc/docs/coding) has more on using Relic for code.

> **A chat model first.** Relic-Y2K-20B-Chat was trained primarily for chat, on text from before 2000. Part of its
> training was coding on 1999 machines, and it can find its way around a machine, write, compile and run programs,
> and search the web of 1999, but it is not a reliable agent. Treat coding with it as an experiment, and keep it on
> the 1999 machine (the default) or in a sandbox of your own: it can delete or overwrite files.

## Quick start

You need `git`, and a General Reasoning account with credit.

**1. Install OpenCode** (V2, version 2.5.1 or later), with one of:

```sh
curl -fsSL https://opencode.ai/v2/install | bash
npm i -g @opencode/cli@latest
```

Check it with `opencode --version`.

**2. Get a key.** Sign in at [platform.gr.inc](https://platform.gr.inc), add credit on
[Billing](https://platform.gr.inc/billing), and create a key on [API keys](https://platform.gr.inc/keys). Then, in the
terminal you will run OpenCode from:

```sh
export GR_API_KEY=or_...
```

Add that line to your `~/.zshrc` or `~/.bashrc` to have it in every new terminal.

The plugin reads `GR_API_KEY`, then `OPENREWARD_API_KEY`, then a key saved in OpenCode with
`/connect` → **General Reasoning**. Model calls, web search and the machine are billed to this key.

**3. Make a project folder for Relic.** OpenCode only reads a project's `opencode.json` when the folder is a git
repository.

```sh
mkdir relic-1999 && cd relic-1999 && git init
```

Save this as `opencode.json` in it:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "gr/relic-y2k-20b-chat",
  "plugins": [
    { "package": "github:GeneralReasoning/opencode-relic", "options": { "asOf": "1999-12-31" } }
  ]
}
```

Keep the `model` line: without it OpenCode starts with its own default model, not Relic. OpenCode installs the
plugin from GitHub the first time it starts.

Install the plugin per project like this rather than globally. In a project's `opencode.json` it only affects that
project; installed globally, every project's shell and file tools would run on 1999 machines, whatever the model.

To use a local copy instead (to try a branch, say), clone it and give its absolute path as the `package`:

```sh
git clone https://github.com/GeneralReasoning/opencode-relic ~/opencode-relic
```

```json
{ "package": "/Users/you/opencode-relic", "options": { "asOf": "1999-12-31" } }
```

**4. Run OpenCode in that folder.**

```sh
opencode
opencode run "Save a C program that prints the date as /root/hello.c on this machine, then compile it with gcc and run it."
```

`opencode` opens the interactive screen; `opencode run "..."` runs one request and exits. The first tool call of a
session starts the machine. Ask Relic to run `uname -a`, `date` or `gcc --version` to see
where it is. Relic uses its tools when you ask for work on the machine ("save it as /root/site/index.html", "compile
and run it"); asked something open-ended, it may just answer in chat.

## See what it made

The machine's files are served to your own browser while it runs, at **http://localhost:1999/** (on this computer
only). In OpenCode, type:

```
/preview                      # opens /root/ of this session's machine
/preview y2k/index.html       # a path under /root/
/preview /tmp/scratch/        # or any absolute path
```

`/preview` opens the page in your default browser; nothing is sent to the model. You can also open URLs directly:
`http://localhost:1999/root/y2k/` serves that folder's `index.html` like a 1999 web server (add `?index` for the
listing), other folders get an Apache-style index, and images, CSS and links load from the machine as the browser
asks for them. Reload to see Relic's latest changes. `<blink>` blinks again; add `?raw` to get a page exactly as it
is on the machine.

The address always shows the machine of the most recently active session (the one you last ran `/preview` in, or
that last ran a command); `http://localhost:1999/_machines` lists every running machine with its own link. Nothing
starts a machine from the browser: with none running, the page says so. If port 1999 is taken (a second OpenCode,
say) the next free port is used; `GR_LOG` records which.

**OpenCode on a remote machine** (a dev VM, say): the preview listens on that machine's `127.0.0.1`, so forward the
port to your own computer and open the address in your browser there. With VS Code Remote, add the port in the
**Ports** panel; with plain SSH:

```sh
ssh -N -L 1999:localhost:1999 you@devbox     # gcloud compute ssh VM -- -N -L 1999:localhost:1999
```

Keep the local port the same as the remote one: the preview only answers requests for `localhost`. If another
OpenCode already has 1999, yours is on the next free port, so forward that one too (`GR_LOG`, or
`ss -ltn | grep 127.0.0.1:` on the remote, shows which).

## Options

Plugin options go in the `plugins` entry; most also have an environment variable.

```jsonc
{
  "plugins": [
    {
      "package": "github:GeneralReasoning/opencode-relic",   // or the absolute path of a local copy
      "options": {
        "asOf": "1999-12-31",   // BackSearch date (YYYY-MM-DD)                       GR_AS_OF
        "size": "2:4",          // machine: "1:2", "2:4" or "4:8" (CPUs:GB)            GR_SANDBOX_SIZE
        "network": false,       // let the machine reach the web via an HTTP proxy      GR_SANDBOX_NETWORK=1
        "sandbox": true,        // false: shell and file tools run on this computer     GR_SANDBOX=0
        "harness": true,        // false: Relic gets OpenCode's own prompt and tools    GR_HARNESS=0
        "defaultModel": true,   // make gr/relic-y2k-20b-chat the default model
        "preview": true,        // serve the machine's files at http://localhost:1999/   GR_PREVIEW=0
        "previewPort": 1999     // the preview's port (127.0.0.1 only)                 GR_PREVIEW_PORT
      }
    }
  ]
}
```

- `network: true` gives the machine web access through an HTTP proxy (`$http_proxy`, for 1999 clients such as lynx
  or Python 1.5's urllib; HTTPS sites will not work). The machine is offline by default.
- `sandbox: false` leaves OpenCode's shell and file tools on your own computer, as stock OpenCode has them; Relic then
  only sees `websearch` and `webfetch`. Relic was not trained this way. **Don't use it outside a sandbox of your own**
  (a container or virtual machine with nothing in it you would mind losing or leaking).
- The preview reads files through the machine's session (Perl 5.005 on the machine, in 30 KB chunks), so a large
  file takes a few seconds and files over 5 MB are not served. It answers only requests for `localhost`.
- `GR_BASE_URL`, `GR_SEARCH_URL` and `OPENREWARD_SESSION_URL` (or the options `apiURL`, `searchURL`, `sessionsURL`)
  point at other endpoints, and `GR_SANDBOX_ENV` (`environment`) at another OpenReward environment with the same
  tools.

## Notes

- **The machine starts empty** and only lives as long as the OpenCode process. Files you want there have to be
  written by the model (paste them into the conversation); files you want to keep, save from the preview before you
  quit.
- **Cost.** The standard machine (`2:4`) costs about $0.17 an hour on OpenReward, billed by the second while it runs
  ([pricing](https://openreward.ai/pricing)); `1:2` about half that, `4:8` about double.
- **When machines stop.** Every machine the plugin started shuts down when OpenCode exits normally, and when OpenCode
  reloads the plugin (for example after you update a local copy while OpenCode is running). Starting a new session
  with `/new`, or switching sessions, does not stop the previous session's machine: it keeps running, and billing,
  until OpenCode exits. If OpenCode is killed without shutting down, OpenReward should stop the machine within a few
  minutes of its keep-alive stopping.
- **Your project instructions are not passed to Relic.** The harness replaces OpenCode's whole system prompt, which
  includes `AGENTS.md` files, because they describe your project and not the 1999 machine.
- Relic's replies include its reasoning (`reasoning_content`), which OpenCode shows as thinking. Leave the output
  limit high: with a small `max_tokens` Relic can spend all of it reasoning.
- The session title is taken from your first message rather than asked of the model (training ran with OpenCode's
  title agent off).

## How it works

- **Model.** A `gr` provider ("General Reasoning") serving `relic-y2k-20b-chat` from `https://api.gr.inc/v1`.
- **A 1999 machine.** OpenCode's `shell`, `read`, `write`, `edit`, `glob` and `grep` run on a
  [Retro1999](https://openreward.ai/GeneralReasoning/Retro1999) machine on OpenReward, General Reasoning's environment platform (Red Hat Linux 6.1, egcs 1.1.2,
  Perl 5.005, Python 1.5.2, its clock starting at midnight on 31 December 1999), working in `/root`. Each OpenCode
  session gets its own machine. It starts on the first tool call (about 15 to 20 seconds) and is shut down when OpenCode
  exits. Every other built-in tool (`question`, `skill`, `subagent`, `patch`, Code Mode's `execute`, ...) is refused,
  so **nothing the model asks for runs on your computer**, and your project files are not on the machine.
- **1999 web.** `websearch` and `webfetch` go to [BackSearch](https://platform.gr.inc/backsearch), General
  Reasoning's point-in-time search (`search.gr.inc`), at a fixed date, 31 December 1999 by default. Pages captured after that date are never shown, and nothing is fetched from the live web.
- **Relic's training harness.** For Relic's requests, OpenCode's system prompt and tool list are replaced by the
  reduced harness Relic was trained with (`oc-reduced-v5`, [relic/system-prompt.txt](relic/system-prompt.txt) and
  [relic/tools.json](relic/tools.json)): the system prompt dates the session `Fri Dec 31 1999`, and OpenCode's own
  date and host lines (today's date, your working directory, macOS, ...) never reach the model. Other models you pick
  in OpenCode keep OpenCode's own prompt.

## How it matches training

Relic's OpenCode episodes ran stock OpenCode V2 2.2.7 with a plugin that forwarded every tool call to an OpenReward
environment, and a gateway that rewrote each model request (the "reduced harness", `oc-reduced-v5`). This plugin does
both inside OpenCode:

| Training | Here |
|---|---|
| `shell`→`bash`, `read`, `write`, `edit`, `glob`, `grep` forwarded to the environment's CLIToolset; results rewritten to stock OpenCode's text (`adapters.py`) | [src/adapters.ts](src/adapters.ts), a line-for-line port, tested against the same OpenCode 2.2.7 fixtures |
| other tools refused with OpenCode's tool-error JSON; Code Mode's program replaced before it runs | the same refusal text and `execute.before` hook |
| `/tmp/scratch` created at the start of every episode | the same, when the machine starts |
| system message replaced by `oc-reduced-v5`, tool list by the backed tools (2.2.7 definitions with training's descriptions), sorted by name | the `context` and `compaction` session hooks |
| OpenCode's "Today's date is now: ..." updates and other host text removed from the conversation | the same hooks ([src/harness.ts](src/harness.ts)) |
| `websearch` / `webfetch` answered by the Y2K environments' web tools | [src/backsearch.ts](src/backsearch.ts), the same rendering, period filter and URL repair |
| tool output capped at 32 KiB, head and tail kept | the same |

Differences: OpenCode 2.5 adds `"strict": false` to each tool definition; tool-output truncation by OpenCode itself
and its compaction prompts are 2.5's, not 2.2.7's; and the request's `max_tokens` is OpenCode's (32,000).

## Debugging

Set `GR_LOG` to a file path to append one JSON line per request the plugin makes (searches, fetches, machine
start / tool calls / shutdown, with timings). Keys are never written. `opencode --print-logs --log-level info`
shows OpenCode's own log, including plugin loading.

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```

To try a working copy, list its absolute path in a test project's `opencode.json` (see above). The tests use fake
network endpoints and need no key.
