// Times a page as a browser loads it: the viewer page, then the page's index.html from the content host, then
// its other files all at once. Publishes --pages copies of a page of --files files over MCP with a write key,
// loads each --runs times (each copy's first load is cold, the rest warm), prints the medians and 95th
// percentiles as JSON, then deletes and purges the copies.
//
//   bun scripts/page_bench.ts --app <app origin> --content <content origin> [--key <write key> | BENCH_KEY=<key>]
//     [--cookie '<session cookie>' --visibility org] [--files 30] [--pages 5] [--runs 10] [--parallel 6]
//
// Without --cookie the copies are public and load signed out; with it, they load as that signed-in person,
// so --visibility must let them open it. --parallel is how many files load at once, six as a browser does over
// HTTP/1.1; over HTTP/2 a browser asks for them all together.
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    app: { type: "string" },
    content: { type: "string" },
    key: { type: "string" },
    cookie: { type: "string" },
    visibility: { type: "string" },
    files: { type: "string" },
    pages: { type: "string" },
    runs: { type: "string" },
    parallel: { type: "string" }
  }
});
const app = values.app?.replace(/\/+$/, "");
const content = values.content?.replace(/\/+$/, "");
const key = values.key ?? process.env.BENCH_KEY;
const cookie = values.cookie;
const visibility = values.visibility ?? (cookie ? "org" : "public");
const fileCount = Number(values.files ?? 30);
const pageCount = Number(values.pages ?? 5);
const runs = Number(values.runs ?? 10);
const parallel = Number(values.parallel ?? 6);
if (!app || !content || !key || !Number.isInteger(fileCount) || fileCount < 2 || runs < 2 || pageCount < 1) {
  console.error(
    "usage: bun scripts/page_bench.ts --app <app origin> --content <content origin> [--key <write key>] [--cookie <cookie>] [--files 30] [--pages 5] [--runs 10]"
  );
  process.exit(2);
}

/** The same bytes every run, so two builds load identical pages. */
function bytesOf(seed: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = seed * 2654435761 || 1;
  for (let index = 0; index < length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 0xff;
  }
  return bytes;
}

const KINDS = [
  { extension: "js", size: 24_000, tag: (path: string) => `<script src="${path}" defer></script>` },
  { extension: "css", size: 8_000, tag: (path: string) => `<link rel="stylesheet" href="${path}">` },
  { extension: "webp", size: 40_000, tag: (path: string) => `<img src="${path}" alt="">` },
  { extension: "woff2", size: 30_000, tag: (path: string) => `<link rel="preload" as="font" href="${path}" crossorigin>` },
  { extension: "json", size: 12_000, tag: (path: string) => `<link rel="preload" as="fetch" href="${path}" crossorigin>` }
];

function page(): { files: { path: string; content: string; encoding: string }[]; assets: string[]; bytes: number } {
  const assets = Array.from({ length: fileCount - 1 }, (_, index) => {
    const kind = KINDS[index % KINDS.length];
    return { path: `assets/${kind.extension}/file-${index}.${kind.extension}`, kind, index };
  });
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Bench</title>\n${assets
    .map(({ path, kind }) => kind.tag(path))
    .join("\n")}\n</head><body><h1>Bench</h1>${"<p>Lorem ipsum dolor sit amet.</p>".repeat(150)}</body></html>`;
  const files = [
    { path: "index.html", content: html, encoding: "utf8" },
    ...assets.map(({ path, kind, index }) => ({
      path,
      content: Buffer.from(bytesOf(index + 1, kind.size)).toString("base64"),
      encoding: "base64"
    }))
  ];
  const bytes = html.length + assets.reduce((sum, { kind }) => sum + kind.size, 0);
  return { files, assets: assets.map(({ path }) => path), bytes };
}

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${app}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const body = (await response.json()) as { result?: { isError?: boolean; structuredContent?: any; content: { text: string }[] } };
  if (!body.result || body.result.isError) throw new Error(`${name}: HTTP ${response.status} ${body.result?.content[0]?.text ?? ""}`);
  return body.result.structuredContent;
}

async function timed(
  url: string,
  headers: Record<string, string> = {}
): Promise<{ ms: number; status: number; bytes: number; text?: string }> {
  const started = performance.now();
  const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  const body = new Uint8Array(await response.arrayBuffer());
  return {
    ms: performance.now() - started,
    status: response.status,
    bytes: body.length,
    text: response.headers.get("content-type")?.startsWith("text/html") ? new TextDecoder().decode(body) : undefined
  };
}

type Load = { viewer: number; entry: number; files: number[]; page: number };

async function load(id: string, expectedBytes: number, assets: string[]): Promise<Load> {
  const started = performance.now();
  const viewer = await timed(`${app}/a/${id}`, cookie ? { cookie } : {});
  const frame = viewer.text?.match(/<iframe class="frame" src="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
  if (viewer.status !== 200 || !frame?.startsWith(`${content}/t/`)) throw new Error(`viewer page: HTTP ${viewer.status}, no frame`);
  const entry = await timed(frame);
  if (entry.status !== 200) throw new Error(`index.html: HTTP ${entry.status}`);
  const base = frame.slice(0, frame.lastIndexOf("/") + 1);
  const files: Awaited<ReturnType<typeof timed>>[] = [];
  const queue = [...assets];
  await Promise.all(
    Array.from({ length: Math.min(parallel, assets.length) }, async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) files.push(await timed(`${base}${path}`));
    })
  );
  const failed = files.find((file) => file.status !== 200);
  if (failed) throw new Error(`an asset answered HTTP ${failed.status}`);
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (bytes + entry.bytes < expectedBytes) throw new Error(`loaded ${bytes + entry.bytes} bytes, published ${expectedBytes}`);
  return { viewer: viewer.ms, entry: entry.ms, files: [entry.ms, ...files.map((file) => file.ms)], page: performance.now() - started };
}

const quantile = (samples: number[], q: number) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 10) / 10;
};

function summary(loads: Load[]) {
  const of = (pick: (load: Load) => number[]) => {
    const samples = loads.flatMap(pick);
    return { p50: quantile(samples, 0.5), p95: quantile(samples, 0.95) };
  };
  return {
    loads: loads.length,
    page_ms: of((load) => [load.page]),
    viewer_ms: of((load) => [load.viewer]),
    entry_ms: of((load) => [load.entry]),
    file_ms: of((load) => load.files)
  };
}

const { files, assets, bytes } = page();
const ids: string[] = [];
const cold: Load[] = [];
const warm: Load[] = [];
try {
  for (let copy = 0; copy < pageCount; copy++) {
    const published = await tool("publish_artifact", { title: `Page bench ${copy + 1}`, visibility, files });
    ids.push(published.id);
    cold.push(await load(published.id, bytes, assets));
    for (let run = 1; run < runs; run++) warm.push(await load(published.id, bytes, assets));
  }
} finally {
  for (const id of ids) {
    await tool("delete_artifact", { artifact_id: id }).catch(() => {});
    await tool("purge_artifact", { artifact_id: id }).catch(() => {});
  }
}
console.log(
  JSON.stringify({ files: fileCount, bytes, parallel, signed_in: Boolean(cookie), visibility, cold: summary(cold), warm: summary(warm) })
);
