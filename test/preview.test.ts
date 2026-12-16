import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CHUNK_BYTES,
  machinePath,
  parseRead,
  readCommand,
  shellQuote,
  startPreview,
  uudecode,
  withBlink,
  type PreviewMachine,
  type PreviewServer,
} from "../src/preview";

const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

/** pack("u") in JS, to test the decoder on its own. */
function uuencode(buf: Buffer): string[] {
  const enc = (n: number) => String.fromCharCode(n === 0 ? 96 : n + 32);
  const lines: string[] = [];
  for (let o = 0; o < buf.length; o += 45) {
    const part = buf.subarray(o, o + 45);
    let line = enc(part.length);
    for (let i = 0; i < part.length; i += 3) {
      const [a = 0, b = 0, c = 0] = [part[i], part[i + 1], part[i + 2]];
      line += enc(a >> 2) + enc(((a & 3) << 4) | (b >> 4)) + enc(((b & 15) << 2) | (c >> 6)) + enc(c & 63);
    }
    lines.push(line);
  }
  return lines;
}

describe("encoding", () => {
  test("uudecode reverses pack('u') for every length", () => {
    for (const n of [0, 1, 2, 3, 44, 45, 46, 1000, 30000]) {
      const b = randomBytes(n);
      expect(md5(uudecode(uuencode(b)))).toBe(md5(b));
    }
  });

  test("shell quoting", () => {
    expect(shellQuote("/root/it's here")).toBe(`'/root/it'\\''s here'`);
    expect(() => shellQuote("a\0b")).toThrow();
  });

  test("URL paths to machine paths", () => {
    expect(machinePath("/root/y2k/index.html")).toBe("/root/y2k/index.html");
    expect(machinePath("/root/y2k/")).toBe("/root/y2k");
    expect(machinePath("/root/a%20b.html")).toBe("/root/a b.html");
    expect(machinePath("/root/../etc/passwd")).toBe("/etc/passwd");
    expect(machinePath("/root/%00")).toBeUndefined();
    expect(machinePath("/root/%zz")).toBeUndefined();
  });

  test("parseRead ignores the bash tool's own lines", () => {
    const out = `\n@@GR-PREVIEW@@\nFILE\t3\t946598400\n${uuencode(Buffer.from("abc"))[0]}\n@@GR-PREVIEW@@\n\n(exit 0)\n`;
    const m = parseRead(out);
    expect(m.kind).toBe("file");
    if (m.kind === "file") expect(m.chunk.toString()).toBe("abc");
    expect(parseRead("\n@@GR-PREVIEW@@\nNONE\n@@GR-PREVIEW@@\n").kind).toBe("none");
    expect(() => parseRead("[output exceeded the limit and was cut off]")).toThrow();
  });

  test("<blink> comes back, before </body>", () => {
    const out = withBlink(Buffer.from("<html><body><blink>Y2K</blink></BODY></html>")).toString();
    expect(out).toMatch(/<style>blink\{animation:.*<\/style><\/BODY>/);
  });
});

// The same Perl program the machine runs, run here by a local shell: a fake machine with a real file system.
describe("preview server", () => {
  let dir: string;
  let server: PreviewServer;
  let machines: PreviewMachine[] = [];
  const calls: string[] = [];
  const big = randomBytes(200 * 1024);

  const local = (id: string, lastUsed: number): PreviewMachine => ({
    id,
    lastUsed,
    run: async (command) => {
      calls.push(command);
      const out = execFileSync("bash", ["-c", command], { cwd: dir, maxBuffer: 1 << 26 }).toString("latin1");
      if (out.length > 50_000) throw new Error(`output over the bash tool's cap: ${out.length}`);
      return `${out}\n(exit 0)\n`;
    },
  });

  const get = (path: string, opts: { method?: string; host?: string } = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: server.port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `localhost:${server.port}` } },
        (res) => {
          const parts: Buffer[] = [];
          res.on("data", (c) => parts.push(c));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
        },
      );
      req.on("error", reject);
      req.end();
    });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gr-preview-"));
    mkdirSync(join(dir, "root/y2k"), { recursive: true });
    writeFileSync(join(dir, "root/y2k/index.html"), "<html><body><blink>PARTY</blink></body></html>");
    writeFileSync(join(dir, "root/y2k/style.css"), "body { background: red }");
    writeFileSync(join(dir, "root/y2k/big.gif"), big);
    writeFileSync(join(dir, "root/y2k/it's odd; $(touch pwned).txt"), "quoted");
    mkdirSync(join(dir, "root/empty"));
    server = await startPreview({
      port: 20000 + Math.floor(Math.random() * 20000),
      source: {
        current: () => [...machines].sort((a, b) => b.lastUsed - a.lastUsed)[0],
        get: (id) => machines.find((m) => m.id === id),
        list: () => machines,
      },
    });
  });
  afterAll(async () => server?.close());

  // Paths are absolute on the machine; the fake machine's root is `dir`.
  const at = (p: string) => `${dir}${p}`;

  test("no machine yet: 503 and a note; / goes to /root/", async () => {
    machines = [];
    expect((await get(`/x`)).status).toBe(503);
    const r = await get("/");
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("/root/");
  });

  test("files come through byte for byte, in chunks under the output cap", async () => {
    machines = [local("ses_a", 1)];
    calls.length = 0;
    const r = await get(at("/root/y2k/big.gif"));
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("image/gif");
    expect(md5(r.body)).toBe(md5(big));
    expect(calls.length).toBe(Math.ceil(big.length / CHUNK_BYTES));
    const css = await get(at("/root/y2k/style.css"));
    expect(css.headers["content-type"]).toBe("text/css");
    expect(css.body.toString()).toBe("body { background: red }");
  });

  test("a folder serves its index.html (with blink), ?index lists it, ?raw leaves the page alone", async () => {
    machines = [local("ses_a", 1)];
    expect((await get(at("/root/y2k"))).status).toBe(301);
    const page = await get(at("/root/y2k/"));
    expect(page.headers["content-type"]).toBe("text/html");
    expect(page.body.toString()).toContain("<blink>PARTY</blink><style>blink{");
    const raw = await get(at("/root/y2k/index.html?raw=1"));
    expect(raw.body.toString()).toBe("<html><body><blink>PARTY</blink></body></html>");
    const list = (await get(at("/root/y2k/?index"))).body.toString();
    expect(list).toContain("Index of");
    expect(list).toContain(">big.gif</a>");
    expect(list).toContain(">style.css</a>");
    expect((await get(at("/root/empty/"))).body.toString()).toContain("Index of");
  });

  test("missing files 404; odd names are quoted, not run", async () => {
    machines = [local("ses_a", 1)];
    expect((await get(at("/root/y2k/nope.html"))).status).toBe(404);
    const odd = await get(at(`/root/y2k/${encodeURIComponent("it's odd; $(touch pwned).txt")}`));
    expect(odd.status).toBe(200);
    expect(odd.body.toString()).toBe("quoted");
    expect((await get(at("/root/y2k/pwned"))).status).toBe(404);
  });

  test("most recent machine by default; /_s/<id>/ for another; /_machines lists them", async () => {
    const other = mkdtempSync(join(tmpdir(), "gr-preview-b-"));
    writeFileSync(join(other, "only-b.txt"), "B");
    machines = [local("ses_a", 1), local("ses_b", 2)];
    expect((await get(`${other}/only-b.txt`)).body.toString()).toBe("B");
    expect((await get(`/_s/ses_a${at("/root/y2k/style.css")}`)).status).toBe(200);
    expect((await get(`/_s/ses_zzz/root/`)).status).toBe(503);
    const list = (await get("/_machines")).body.toString();
    expect(list.indexOf("ses_b")).toBeLessThan(list.indexOf("ses_a"));
  });

  test("GET and HEAD only, and only for localhost", async () => {
    machines = [local("ses_a", 1)];
    expect((await get(at("/root/y2k/style.css"), { method: "POST" })).status).toBe(405);
    const head = await get(at("/root/y2k/style.css"), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect((await get(at("/root/y2k/style.css"), { host: "evil.example:80" })).status).toBe(403);
  });

  test("the server takes the next port when its own is taken", async () => {
    const second = await startPreview({ port: server.port, source: { current: () => undefined, get: () => undefined, list: () => [] } });
    expect(second.port).toBeGreaterThan(server.port);
    await second.close();
  });

  test("reads ask the machine for one bounded chunk", () => {
    expect(readCommand("/root/a b", 30000)).toMatch(/^perl -e '[\s\S]*' '\/root\/a b' 30000 30000$/);
  });
});
