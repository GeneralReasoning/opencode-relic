// Preview: a web server on this computer (127.0.0.1 only) that serves files from the 1999 machine, so a page Relic
// writes there can be opened in your own browser. Files are read through the machine's session with Perl 5.005 (Red
// Hat 6.1 has no base64; Perl's pack "u" is uuencode), in chunks that fit the bash tool's ~50,000-character output.
// Reads never enter the model's conversation, and the server never starts a machine: it serves the ones Relic's
// sessions already have.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { posix } from "node:path";

/** A running machine the preview can read from. `run` executes a shell command and returns its output text. */
export interface PreviewMachine {
  readonly id: string;
  readonly title?: string;
  readonly lastUsed: number;
  run(command: string): Promise<string>;
}

export interface PreviewSource {
  /** The most recently used machine. */
  current(): PreviewMachine | undefined;
  get(id: string): PreviewMachine | undefined;
  list(): PreviewMachine[];
}

/** Bytes per read: uuencoded (x 62/45) with markers, well under the bash tool's ~50,000-character cap. */
export const CHUNK_BYTES = 30_000;
/** Largest file served (a few hundred tool calls at most). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_PREVIEW_PORT = 1999;
const MARK = "@@GR-PREVIEW@@";

/** Quote one shell argument. NUL cannot be passed in a shell argument, so it is refused. */
export function shellQuote(s: string): string {
  if (s.includes("\0")) throw new Error("path contains NUL");
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// One Perl 5.005 program: metadata for a path and, for a regular file, one uuencoded chunk from an offset. Names in
// listings are hex so that tabs and newlines in them cannot break the format.
const PERL = [
  "use Fcntl;",
  "($p,$off,$len)=@ARGV;",
  `print "\\n${MARK.replace(/@/g, "\\@")}\\n";`,
  "if (-d $p) {",
  '  if (!opendir(D,$p)) { print "DENIED\\n" } else {',
  '    print "DIR\\n";',
  '    foreach $e (sort readdir(D)) { next if $e eq "." || $e eq ".."; @s=stat("$p/$e"); $t=@s ? ((-d _) ? "d" : "f") : "l";',
  '      print join("\\t",$t,$s[7]+0,$s[9]+0,unpack("H*",$e)),"\\n"; }',
  "  }",
  "} elsif (-f $p) {",
  "  @s=stat($p);",
  '  if (!sysopen(F,$p,O_RDONLY)) { print "DENIED\\n" } else {',
  '    binmode F; print "FILE\\t$s[7]\\t$s[9]\\n";',
  '    sysseek(F,$off,0); $buf=""; sysread(F,$buf,$len); $o=0;',
  '    while ($o < length($buf)) { print pack("u", substr($buf,$o,45)); $o+=45 }',
  "  }",
  '} elsif (-e $p) { print "SPECIAL\\n" } else { print "NONE\\n" }',
  `print "${MARK.replace(/@/g, "\\@")}\\n";`,
].join("\n");

export function readCommand(path: string, offset = 0, length = CHUNK_BYTES): string {
  return `perl -e ${shellQuote(PERL)} ${shellQuote(path)} ${Math.max(0, Math.floor(offset))} ${Math.max(0, Math.floor(length))}`;
}

/** Decode Perl's pack("u") lines. */
export function uudecode(lines: readonly string[]): Buffer {
  const out: number[] = [];
  for (const line of lines) {
    if (!line) continue;
    const n = (line.charCodeAt(0) - 32) & 63;
    let produced = 0;
    for (let i = 1; produced < n; i += 4) {
      const c = [0, 1, 2, 3].map((k) => (i + k < line.length ? (line.charCodeAt(i + k) - 32) & 63 : 0));
      const bytes = [(c[0]! << 2) | (c[1]! >> 4), ((c[1]! & 15) << 4) | (c[2]! >> 2), ((c[2]! & 3) << 6) | c[3]!];
      for (const b of bytes) if (produced++ < n) out.push(b & 255);
    }
  }
  return Buffer.from(out);
}

export type Entry = { name: string; type: "d" | "f" | "l"; size: number; mtime: number };
export type Meta =
  | { kind: "none" | "denied" | "special" }
  | { kind: "dir"; entries: Entry[] }
  | { kind: "file"; size: number; mtime: number; chunk: Buffer };

/** Parse readCommand's output (the bash tool adds its own lines, such as "(exit 0)", around it). */
export function parseRead(output: string): Meta {
  const start = output.indexOf(`\n${MARK}\n`);
  const end = output.lastIndexOf(`${MARK}\n`);
  if (start < 0 || end <= start) throw new Error(`unexpected output from the machine: ${output.slice(0, 300)}`);
  const lines = output.slice(start + MARK.length + 2, end).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const head = (lines.shift() ?? "").split("\t");
  switch (head[0]) {
    case "NONE":
      return { kind: "none" };
    case "DENIED":
      return { kind: "denied" };
    case "SPECIAL":
      return { kind: "special" };
    case "DIR":
      return {
        kind: "dir",
        entries: lines.map((l) => {
          const [type, size, mtime, hex] = l.split("\t");
          return {
            type: (type === "d" || type === "l" ? type : "f") as Entry["type"],
            size: Number(size),
            mtime: Number(mtime),
            name: Buffer.from(hex ?? "", "hex").toString("latin1"),
          };
        }),
      };
    case "FILE":
      return { kind: "file", size: Number(head[1]), mtime: Number(head[2]), chunk: uudecode(lines) };
    default:
      throw new Error(`unexpected output from the machine: ${output.slice(0, 300)}`);
  }
}

/** A URL path to an absolute path on the machine. Undefined if it cannot be one (bad escapes, NUL). */
export function machinePath(urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = urlPath
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const p = posix.normalize(`/${decoded}`);
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

const TYPES: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  shtml: "text/html",
  css: "text/css",
  js: "text/javascript",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  bmp: "image/bmp",
  ico: "image/x-icon",
  xbm: "image/x-xbitmap",
  txt: "text/plain",
  c: "text/plain",
  h: "text/plain",
  cc: "text/plain",
  cpp: "text/plain",
  java: "text/plain",
  py: "text/plain",
  pl: "text/plain",
  sh: "text/plain",
  md: "text/plain",
  log: "text/plain",
  json: "application/json",
  xml: "text/xml",
  pdf: "application/pdf",
  wav: "audio/wav",
  mid: "audio/midi",
  midi: "audio/midi",
};

export function contentType(path: string): string {
  const ext = posix.extname(path).slice(1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

/** Modern browsers dropped <blink>: put it back. Plain CSS, appended to the page. */
export const BLINK_CSS =
  "<style>blink{animation:gr-preview-blink 1s steps(1,end) infinite}@keyframes gr-preview-blink{50%{visibility:hidden}}</style>";

export function withBlink(html: Buffer): Buffer {
  const text = html.toString("latin1");
  const at = text.search(/<\/body\s*>/i);
  const out = at < 0 ? text + BLINK_CSS : text.slice(0, at) + BLINK_CSS + text.slice(at);
  return Buffer.from(out, "latin1");
}

const escapeHTML = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const hrefSegment = (s: string) => encodeURIComponent(s).replace(/%2F/g, "/");

function page(title: string, body: string): string {
  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN">\n<html><head><title>${escapeHTML(title)}</title></head>\n<body>\n${body}\n</body></html>\n`;
}

const DAY = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function stamp(epoch: number): string {
  const d = new Date(epoch * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${DAY[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** An Apache-style directory index. `base` is the URL prefix of the machine ("" or "/_s/<id>"). */
export function autoindex(path: string, entries: readonly Entry[], base = ""): string {
  const dirURL = `${base}${hrefSegment(path === "/" ? "/" : `${path}/`)}`;
  const rows = [...entries]
    .sort((a, b) => Number(b.type === "d") - Number(a.type === "d") || a.name.localeCompare(b.name))
    .map((e) => {
      const name = e.type === "d" ? `${e.name}/` : e.name;
      const href = `${dirURL}${encodeURIComponent(e.name)}${e.type === "d" ? "/" : ""}`;
      const size = e.type === "d" ? "-" : e.size >= 1024 ? `${Math.round(e.size / 1024)}k` : String(e.size);
      return `<a href="${escapeHTML(href)}">${escapeHTML(name)}</a>${" ".repeat(Math.max(1, 32 - name.length))}${stamp(e.mtime)}  ${size.padStart(5)}`;
    });
  const parent = path === "/" ? "" : `<a href="${escapeHTML(`${base}${hrefSegment(posix.dirname(path))}${posix.dirname(path) === "/" ? "" : "/"}`)}">Parent Directory</a>\n`;
  return page(`Index of ${path}`, `<h1>Index of ${escapeHTML(path)}</h1>\n<pre>${parent}${rows.join("\n")}\n</pre>`);
}

function noMachine(): string {
  return page(
    "No 1999 machine yet",
    "<h1>No 1999 machine is running</h1>\n<p>The machine starts on Relic's first command in opencode. Ask it to do something on the machine, then reload this page.</p>",
  );
}

export interface PreviewServerOptions {
  source: PreviewSource;
  port?: number;
  /** Ports to try after `port` when it is taken. */
  attempts?: number;
  log?: (row: Record<string, unknown>) => void;
}

export interface PreviewServer {
  readonly port: number;
  url(path?: string, machineID?: string): string;
  close(): Promise<void>;
}

/** Start the preview server on 127.0.0.1, at `port` or the next free one. */
export async function startPreview(options: PreviewServerOptions): Promise<PreviewServer> {
  const first = options.port ?? DEFAULT_PREVIEW_PORT;
  const attempts = options.attempts ?? 10;
  const locks = new Map<string, Promise<unknown>>();
  // One preview read at a time per machine, so a page with many images does not flood the session.
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const before = locks.get(id) ?? Promise.resolve();
    const next = before.then(fn, fn);
    locks.set(id, next.catch(() => {}));
    return next;
  };

  let port = first;
  const heads = new WeakSet<ServerResponse>();
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "HEAD") heads.add(res);
    handle(req, res).catch((e) => {
      options.log?.({ source: "preview", error: String(e) });
      if (!res.headersSent) send(res, 502, "text/html", page("Error", `<h1>The machine did not answer</h1>\n<pre>${escapeHTML(String(e instanceof Error ? e.message : e))}</pre>`));
      else res.end();
    });
  };

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) => {
    const data = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    res.writeHead(status, {
      "content-type": typeof body === "string" && type === "text/html" ? "text/html; charset=utf-8" : type,
      "content-length": String(data.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    });
    res.end(heads.has(res) ? undefined : data);
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain", "GET or HEAD only\n", { allow: "GET, HEAD" });
    // Only pages opened on this computer: refuse other Host names (DNS rebinding).
    const host = (req.headers.host ?? "").toLowerCase();
    if (!new RegExp(`^(localhost|127\\.0\\.0\\.1|\\[::1\\])(:${port})?$`).test(host))
      return send(res, 403, "text/plain", "Forbidden\n");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const raw = url.searchParams.has("raw");

    if (url.pathname === "/_machines") {
      const list = options.source.list().sort((a, b) => b.lastUsed - a.lastUsed);
      const rows = list.map((m) => `<li><a href="/_s/${encodeURIComponent(m.id)}/root/">${escapeHTML(m.title || m.id)}</a></li>`);
      return send(res, 200, "text/html", page("1999 machines", `<h1>1999 machines</h1>\n${rows.length ? `<ul>${rows.join("\n")}</ul>` : "<p>None running.</p>"}`));
    }

    let rest = url.pathname;
    let machine: PreviewMachine | undefined;
    let base = "";
    const scoped = /^\/_s\/([^/]+)(\/.*)?$/.exec(rest);
    if (scoped) {
      const id = decodeURIComponent(scoped[1]!);
      machine = options.source.get(id);
      base = `/_s/${encodeURIComponent(id)}`;
      rest = scoped[2] ?? "/";
    } else machine = options.source.current();

    if (rest === "/") return send(res, 302, "text/plain", "", { location: `${base}/root/` });
    if (!machine) return send(res, 503, "text/html", noMachine());

    const path = machinePath(rest);
    if (!path) return send(res, 400, "text/plain", "Bad path\n");

    const read = (offset: number) => serial(machine!.id, () => machine!.run(readCommand(path, offset))).then(parseRead);
    let meta = await read(0);

    if (meta.kind === "dir") {
      if (!rest.endsWith("/")) return send(res, 301, "text/plain", "", { location: `${base}${hrefSegment(path)}/${url.search}` });
      const index = url.searchParams.has("index") ? undefined : meta.entries.find((e) => e.type === "f" && /^index\.html?$/i.test(e.name));
      if (!index) return send(res, 200, "text/html", autoindex(path, meta.entries, base));
      const indexPath = posix.join(path, index.name);
      const fileMeta = await serial(machine.id, () => machine!.run(readCommand(indexPath, 0))).then(parseRead);
      return sendFile(res, indexPath, fileMeta, raw, (offset) => serial(machine!.id, () => machine!.run(readCommand(indexPath, offset))).then(parseRead));
    }
    return sendFile(res, path, meta, raw, read);
  }

  async function sendFile(res: ServerResponse, path: string, meta: Meta, raw: boolean, read: (offset: number) => Promise<Meta>) {
    if (meta.kind === "none") return send(res, 404, "text/html", page("Not Found", `<h1>Not Found</h1>\n<p>${escapeHTML(path)} is not on the machine.</p>`));
    if (meta.kind === "denied") return send(res, 403, "text/html", page("Forbidden", `<h1>Forbidden</h1>\n<p>${escapeHTML(path)} cannot be read.</p>`));
    if (meta.kind === "special") return send(res, 403, "text/html", page("Forbidden", `<h1>Forbidden</h1>\n<p>${escapeHTML(path)} is not a regular file.</p>`));
    if (meta.kind !== "file") throw new Error("not a file");
    if (meta.size > MAX_FILE_BYTES)
      return send(res, 413, "text/html", page("Too large", `<h1>Too large</h1>\n<p>${escapeHTML(path)} is ${meta.size} bytes; the preview serves up to ${MAX_FILE_BYTES}.</p>`));
    const parts = [meta.chunk];
    let got = meta.chunk.length;
    while (got < meta.size) {
      const next = await read(got);
      if (next.kind !== "file" || next.chunk.length === 0) break; // the file shrank or went away while being read
      parts.push(next.chunk);
      got += next.chunk.length;
    }
    let body: Buffer = Buffer.concat(parts);
    const type = contentType(path);
    if (type === "text/html" && !raw) body = withBlink(body);
    send(res, 200, type, body);
  }

  const server: Server = createServer(handler);
  for (let i = 0; ; i++) {
    port = first + i;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => {
          server.off("listening", onListening);
          reject(e);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "EADDRINUSE" || i + 1 >= attempts) throw e;
    }
  }
  server.unref();
  options.log?.({ source: "preview", event: "listening", port });

  return {
    port,
    url(path = "/root/", machineID?: string) {
      const p = path.startsWith("/") ? path : `/${path}`;
      return `http://localhost:${port}${machineID ? `/_s/${encodeURIComponent(machineID)}` : ""}${hrefSegment(p)}`;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
