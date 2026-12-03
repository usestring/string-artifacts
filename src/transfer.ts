// The command line's export and import, which move an organization between any two instances over their REST API:
// Cloudflare to Docker or Kubernetes, and back. src/cli.ts runs them.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { sha256Hex } from "./crypto_helpers";
import { parseJsonExact } from "./exact_json";
import { EXPORT_FORMAT, EXPORT_FORMAT_VERSION, filePath, MANIFEST_FILE, storedVersions, type Manifest, type ManifestArtifact } from "./manifest";
import type { ExportSummary } from "./org_export";
import type { ArtifactOutcome, ImportResult } from "./org_import";

export type Transfer = {
  /** The instance's app origin, such as https://artifacts.example.com. */
  url: string;
  /** An API key of one of the organization's admins, which can write and reaches the whole organization. */
  key: string;
  say(line: string): void;
  fetch?: typeof fetch;
  /** How long to wait between looks at a running export. */
  pollMs?: number;
  /** How long to wait before the first retry of a request that failed; each later retry waits twice as long. */
  retryMs?: number;
};

const PARALLEL = 4;
const MAX_WAIT_MS = 6 * 3600_000;
const MAX_FAILURES = 5;
const MAX_WAITS = 40;
const ARTIFACT_ID = /^[\w-]{1,100}$/;
const PATH = /^[\w.@+~-]+(?:\/[\w.@+~-]+)*$/;
// WHY: no file path holds it, so it can mark a file that shares its name with a directory, and a file half written.
const MARK = "%";
const STATE = { export: "export.json", import: "import.json" };
const KIND_ORDER = { user: 0, service: 1, agent: 2 };

class HTTPFailure extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parseJSON(text: string): unknown {
  try {
    return parseJsonExact(text);
  } catch {
    return undefined;
  }
}

/** How long a 429 asks for, in seconds or as a date, at most ten minutes; a minute when it says neither. */
function retryAfter(response: Response): number {
  const value = response.headers.get("retry-after") ?? "";
  const seconds = Number(value);
  const at = Date.parse(value);
  const wait = value !== "" && Number.isFinite(seconds) ? seconds * 1000 : Number.isNaN(at) ? 60_000 : at - Date.now();
  return Math.min(Math.max(wait, 0), 600_000);
}

/** One instance's API, waiting out rate limits and retrying the server's own failures a few times. */
class Instance {
  readonly origin: string;
  private readonly send: typeof fetch;

  constructor(private readonly transfer: Transfer) {
    this.origin = transfer.url.replace(/\/+$/, "");
    this.send = transfer.fetch ?? fetch;
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const raw = body instanceof Uint8Array;
    const response = await this.request(`${this.origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.transfer.key}`, "content-type": raw ? "application/octet-stream" : "application/json" },
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body)
    });
    const text = await response.text();
    const parsed = (text ? parseJSON(text) : {}) as (T & { error?: { message: string } }) | undefined;
    if (!response.ok) throw new HTTPFailure(response.status, `${method} ${path}: ${response.status} ${parsed?.error?.message ?? text.slice(0, 300)}`);
    if (parsed === undefined) throw new Error(`${method} ${path}: ${response.status}, but not JSON: ${text.slice(0, 300)}`);
    return parsed;
  }

  /** A download from the content host, whose link is its own credential. */
  async download(url: string): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.request(url, {});
    if (!response.ok) {
      await response.body?.cancel();
      throw new HTTPFailure(response.status, `GET ${url.replace(/\/x\/[^/]+\//, "/x/…/")}: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    let failures = 0;
    for (let waits = 0; waits < MAX_WAITS; waits++) {
      const response = await this.send(url, init).catch((error: unknown) => error);
      const limited = response instanceof Response && response.status === 429;
      if (response instanceof Response && !limited && response.status < 500) return response;
      if (!limited && ++failures >= MAX_FAILURES) {
        if (response instanceof Response) return response;
        throw response;
      }
      const wait = limited ? retryAfter(response) : (this.transfer.retryMs ?? 1000) * 2 ** (failures - 1);
      if (response instanceof Response) await response.body?.cancel();
      if (limited) this.transfer.say(`rate limited; waiting ${Math.round(wait / 1000)} seconds`);
      await sleep(wait);
    }
    throw new Error(`${url.replace(/\/x\/[^/]+\//, "/x/…/")}: still rate limited after ${MAX_WAITS} tries`);
  }
}

function readJSON<T>(path: string): T | null {
  return existsSync(path) ? parseJsonExact<T>(readFileSync(path, "utf8")) : null;
}

/** Written beside itself first, under a name no file of an export can have, so a file is never half there. */
function writeAtomically(path: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}${MARK}partial`, bytes);
  renameSync(`${path}${MARK}partial`, path);
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type ExportFile = { artifact: ManifestArtifact; version: number; path: string; bytes: number; sha256?: string; local: string };

/**
 * Each file of the manifest once, from the versions that store files, and where it goes in the directory. Every
 * id and path is checked first, so no manifest reaches outside the directory.
 */
function filesOf(manifest: Pick<Manifest, "artifacts">): ExportFile[] {
  return manifest.artifacts.flatMap((artifact) => {
    if (!ARTIFACT_ID.test(artifact.id)) throw new Error(`the manifest names an artifact "${artifact.id}", which is no artifact id`);
    return storedVersions(artifact.versions).flatMap((version) => {
      if (!Number.isInteger(version.version) || version.version < 1) throw new Error(`artifact ${artifact.id} has a version "${version.version}", which is no version`);
      for (const file of version.files) {
        if (!PATH.test(file.path) || file.path.split("/").some((segment) => segment === "." || segment === "..")) {
          throw new Error(`artifact ${artifact.id} version ${version.version} names a file "${file.path}", which is no file path`);
        }
      }
      // WHY: `docs` and `docs/index.html` can both be files of a version, which no directory holds as given.
      const directories = new Set(version.files.flatMap((file) => file.path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
      return version.files.map((file) => {
        const relative = filePath(artifact.id, version.version, file.path);
        return { artifact, version: version.version, path: file.path, bytes: file.bytes, sha256: file.sha256, local: directories.has(file.path) ? `${relative}${MARK}` : relative };
      });
    });
  });
}

async function pool<T>(items: T[], each: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await each(items[next++]);
    })
  );
}

/** A directory on a filesystem that folds case would hold `Logo.png` and `logo.png` as one file. */
function assertCaseSafe(directory: string, paths: string[]): void {
  const folded = new Map<string, string>();
  const clashes = paths.filter((path) => {
    const key = path.toLowerCase();
    const other = folded.get(key);
    folded.set(key, path);
    return other !== undefined && other !== path;
  });
  if (clashes.length === 0) return;
  const probe = join(directory, `.case-probe-${crypto.randomUUID()}`);
  writeFileSync(probe, "");
  const insensitive = existsSync(join(directory, basename(probe).toUpperCase()));
  rmSync(probe, { force: true });
  if (insensitive) throw new Error(`${directory} is on a filesystem that ignores case, and the export holds files that differ only in case, such as ${clashes[0]}; use a case-sensitive directory`);
}

export type ExportDone = { export_id: string; directory: string; artifacts: number; versions: number; files: number; bytes: number };

/**
 * Asks the instance for an export of the key holder's organization, follows it until it is done, and writes
 * manifest.json and every file to `out`, checking each file's size and sha256. Run again on the same directory,
 * it carries on with the same export and skips the files it already has.
 */
export async function exportOrganization(transfer: Transfer, options: { out: string; since?: string; includeEvents?: boolean }): Promise<ExportDone> {
  const instance = new Instance(transfer);
  const { out } = options;
  if (existsSync(join(out, MANIFEST_FILE))) throw new Error(`${out} already holds a finished export; use an empty directory`);
  mkdirSync(out, { recursive: true });
  const state = readJSON<{ url: string; export_id: string }>(join(out, STATE.export));
  let job: ExportSummary;
  if (state && state.url === instance.origin) {
    job = await instance.call<ExportSummary>("GET", `/api/v1/org/export/${state.export_id}`);
    transfer.say(`carrying on with export ${job.id}`);
  } else {
    job = await instance
      .call<ExportSummary>("POST", "/api/v1/org/export", { ...(options.since ? { since: options.since } : {}), include_events: options.includeEvents ?? false })
      .catch((error: unknown) => {
        // WHY: a start the server took before the answer was lost leaves that export running; this one follows it.
        const running = error instanceof HTTPFailure && error.status === 409 ? /\b(exp_[\w-]+);/.exec(error.message)?.[1] : undefined;
        if (!running) throw error;
        return instance.call<ExportSummary>("GET", `/api/v1/org/export/${running}`);
      });
    writeAtomically(join(out, STATE.export), JSON.stringify({ url: instance.origin, export_id: job.id }));
    transfer.say(`export ${job.id} of the team started`);
  }
  const started = Date.now();
  let shown = "";
  while (job.status === "running") {
    const line = `${job.progress.artifacts} artifacts, ${job.progress.files} files, ${megabytes(job.progress.bytes)} copied`;
    if (line !== shown) transfer.say((shown = line));
    if (Date.now() - started > MAX_WAIT_MS) throw new Error(`export ${job.id} is still running after six hours; run this again later to carry on`);
    await sleep(transfer.pollMs ?? 1000);
    job = await instance.call<ExportSummary>("GET", `/api/v1/org/export/${job.id}`);
  }
  if (job.status !== "done" || !job.download) throw new Error(`export ${job.id} ${job.status}${job.error ? `: ${job.error}` : ""}`);
  let download = job.download;
  const manifestBytes = await instance.download(download.manifest_url);
  const manifest = parseJsonExact<Manifest>(new TextDecoder().decode(manifestBytes));
  if (manifest.format !== EXPORT_FORMAT) throw new Error(`the manifest is not a ${EXPORT_FORMAT}`);
  const files = filesOf(manifest);
  assertCaseSafe(out, files.map((file) => file.local));
  let written = 0;
  await pool(files, async (file) => {
    const relative = filePath(file.artifact.id, file.version, file.path);
    const local = join(out, file.local);
    if (existsSync(local)) {
      const held = new Uint8Array(readFileSync(local));
      if (held.length === file.bytes && (!file.sha256 || (await sha256Hex(held)) === file.sha256)) return;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await instance.download(`${download.files_url}${relative.slice("files/".length)}`);
    } catch (error) {
      // WHY: the links last a day, so a long download asks for fresh ones once.
      if (!(error instanceof HTTPFailure) || (error.status !== 404 && error.status !== 410)) throw error;
      download = (await instance.call<ExportSummary>("GET", `/api/v1/org/export/${job.id}`)).download ?? download;
      bytes = await instance.download(`${download.files_url}${relative.slice("files/".length)}`);
    }
    if (bytes.length !== file.bytes) throw new Error(`${relative} arrived with ${bytes.length} bytes, not the ${file.bytes} the manifest gives`);
    if (file.sha256 && (await sha256Hex(bytes)) !== file.sha256) throw new Error(`${relative} does not match its sha256 in the manifest`);
    writeAtomically(local, bytes);
    if (++written % 100 === 0) transfer.say(`${written} of ${files.length} files downloaded`);
  });
  writeAtomically(join(out, MANIFEST_FILE), manifestBytes);
  const { counts } = manifest;
  transfer.say(`export ${job.id}: ${counts.artifacts} artifacts, ${counts.versions} versions, ${counts.files} files, ${megabytes(counts.bytes)} in ${out}`);
  if (manifest.skipped.length) transfer.say(`left out: ${manifest.skipped.length} (the manifest's skipped lists each and why)`);
  return { export_id: job.id, directory: out, ...counts };
}

/**
 * Sends `items` in batches of `size`, and again what `send` reports the server deferred. Stops when a whole
 * batch is deferred twice, which would mean nothing ever fits.
 */
async function sendAll<T>(items: T[], size: number, send: (batch: T[]) => Promise<T[]>): Promise<void> {
  const queue = [...items];
  let stuck = 0;
  while (queue.length > 0) {
    const batch = queue.splice(0, size);
    const deferred = await send(batch);
    if (deferred.length === batch.length && ++stuck > 1) throw new Error("the server deferred a whole batch twice");
    if (deferred.length < batch.length) stuck = 0;
    queue.unshift(...deferred);
  }
}

/**
 * Imports the export in `dir` into the key holder's organization: principals, projects, then each artifact
 * staged, its files uploaded and checked, and committed, then grants, favorites, comments and saved state. Run again on the same
 * directory and instance, it carries on with the same import.
 */
export async function importOrganization(transfer: Transfer, options: { dir: string }): Promise<ImportResult> {
  const instance = new Instance(transfer);
  const manifest = readJSON<Manifest>(join(options.dir, MANIFEST_FILE));
  if (!manifest) throw new Error(`${options.dir} holds no ${MANIFEST_FILE}; export into it first`);
  if (manifest.format !== EXPORT_FORMAT || manifest.format_version !== EXPORT_FORMAT_VERSION) {
    throw new Error(`${options.dir}/${MANIFEST_FILE} is not a ${EXPORT_FORMAT} of format_version ${EXPORT_FORMAT_VERSION}`);
  }
  const statePath = join(options.dir, STATE.import);
  const state = readJSON<{ url: string; import_id: string }>(statePath);
  let importID = state && state.url === instance.origin ? state.import_id : null;
  const send = (batch: Record<string, unknown>) => instance.call<ImportResult>("POST", "/api/v1/import/manifest", { import_id: importID ?? undefined, ...batch });
  if (!importID) {
    const started = await send({
      format: manifest.format,
      format_version: manifest.format_version,
      export_id: manifest.export_id,
      exported_at: manifest.exported_at,
      source: manifest.source,
      organization: manifest.organization
    });
    importID = started.import_id;
    writeAtomically(statePath, JSON.stringify({ url: instance.origin, import_id: importID }));
    transfer.say(`import ${importID} into the team started`);
  } else {
    transfer.say(`carrying on with import ${importID}`);
  }

  // WHY: people first, so an agent finds its sponsor matched in an earlier batch.
  const principals = [...manifest.principals].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  await sendAll(principals, 100, async (batch) => {
    const deferred = new Set((await send({ principals: batch })).deferred.principals);
    return batch.filter((principal) => deferred.has(principal.id));
  });
  await sendAll(manifest.members, 100, async (batch) => {
    const deferred = new Set((await send({ members: batch })).deferred.members);
    return batch.filter((member) => deferred.has(member.principal_id));
  });
  await sendAll(manifest.projects, 100, async (batch) => {
    const deferred = new Set((await send({ projects: batch })).deferred.projects);
    return batch.filter((project) => deferred.has(project.id));
  });

  const failed: ArtifactOutcome[] = [];
  let committed = 0;
  let batches = 0;
  await sendAll(manifest.artifacts, 20, async (batch) => {
    const outcomes = new Map((await send({ artifacts: batch })).artifacts.map((outcome) => [outcome.id, outcome]));
    const staged = batch.filter((artifact) => outcomes.get(artifact.id)?.status === "staged");
    const upload = (artifacts: ManifestArtifact[]) =>
      pool(filesOf({ artifacts }), async (file) => {
        const bytes = new Uint8Array(readFileSync(join(options.dir, file.local)));
        await instance.call("POST", `/api/v1/import/files/${file.artifact.id}/${file.version}/${file.path}?import_id=${importID}`, bytes);
      });
    await upload(staged);
    let pending = staged.map((artifact) => artifact.id);
    // WHY: a call commits what fits, so the rounds go on while each one commits something.
    for (let stalled = 0; pending.length > 0 && stalled < 3; ) {
      const results = (await send({ commit: pending })).artifacts;
      for (const result of results) {
        if (result.status === "committed") committed++;
        if (result.status === "failed") failed.push(result);
      }
      await upload(batch.filter((artifact) => results.some((result) => result.id === artifact.id && result.status === "waiting")));
      const left = results.filter((result) => result.status === "waiting" || result.status === "deferred").map((result) => result.id);
      stalled = left.length < pending.length ? 0 : stalled + 1;
      pending = left;
    }
    if (pending.length) throw new Error(`could not commit ${pending.join(", ")}`);
    for (const outcome of outcomes.values()) if (outcome.status === "failed") failed.push(outcome);
    committed += [...outcomes.values()].filter((outcome) => outcome.status === "committed").length;
    if (++batches % 5 === 0) transfer.say(`${committed} of ${manifest.artifacts.length} artifacts imported`);
    return batch.filter((artifact) => outcomes.get(artifact.id)?.status === "deferred");
  });

  await sendAll(manifest.grants, 150, async (batch) => {
    const deferred = (await send({ grants: batch })).deferred.grants;
    return deferred.map((index) => batch[index]);
  });
  await sendAll(manifest.favorites, 150, async (batch) => {
    const deferred = (await send({ favorites: batch })).deferred.favorites;
    return deferred.map((index) => batch[index]);
  });
  // WHY: threads first, so each reply finds its thread imported in an earlier batch.
  const comments = [...manifest.comments].sort((a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null));
  await sendAll(comments, 100, async (batch) => {
    const deferred = (await send({ comments: batch })).deferred.comments;
    return deferred.map((index) => batch[index]);
  });
  // WHY: a document is up to 16 KB, so a batch of 50 stays well inside a request.
  await sendAll(manifest.state ?? [], 50, async (batch) => {
    const deferred = (await send({ state: batch })).deferred.state ?? [];
    return deferred.map((index) => batch[index]);
  });
  const finished = await send({ finish: true });
  const { summary } = finished;
  transfer.say(
    `import ${importID}: ${summary.artifacts.committed} artifacts, ${summary.projects.imported} projects (${summary.projects.merged} merged), ${summary.grants.imported} grants, ${summary.principals.created} people added`
  );
  for (const outcome of failed) transfer.say(`not imported: ${outcome.id}: ${outcome.message ?? outcome.status}`);
  if (manifest.events?.length) transfer.say(`${manifest.events.length} events stay in ${options.dir}/${MANIFEST_FILE}: events are not imported`);
  for (const note of summary.notes) transfer.say(`note: ${note}`);
  return finished;
}
