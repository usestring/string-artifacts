import { authorizeArtifact, currentVersion, MAX_MESSAGE, publishArtifact, readFileBytes, TEXTUAL, type HeldPublish, type PublishResult, type UploadFile, type VersionEvent } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { badRequest, conflict, versionConflict } from "./errors";
import { USE_ENTRY_TOOLS } from "./knowledge";
import type { Provenance } from "./provenance";

/** Exact text to find in a text file and what to put in its place: the only match, or the `occurrence`-th from 1. */
export type Replacement = { path: string; find: string; replaceWith: string; occurrence?: number };

export type EditInput = {
  expectedVersion: number;
  files: UploadFile[];
  replace: Replacement[];
  remove: string[];
  message?: string;
  provenance?: Provenance;
  event?: VersionEvent;
};

const MAX_QUOTED = 80;
/** Each replacement searches its whole file again, so an edit holds a bounded number. */
export const MAX_REPLACEMENTS = 100;

export const quote = (text: string) => JSON.stringify(text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text);

/** A file's bytes as UTF-8 text, or null when they are not UTF-8. */
export function utf8Text(bytes: Uint8Array): string | null {
  try {
    // WHY: fatal, so a file that is not UTF-8 is refused rather than rewritten with replacement characters; ignoreBOM keeps a BOM.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Counts overlapping matches up to the requested occurrence, or two to detect ambiguity. */
export function locate(text: string, find: string, occurrence: number | undefined): { count: number; at: number } {
  const prefixes = new Uint32Array(find.length);
  for (let i = 1, matched = 0; i < find.length; i += 1) {
    while (matched > 0 && find[i] !== find[matched]) matched = prefixes[matched - 1];
    if (find[i] === find[matched]) matched += 1;
    prefixes[i] = matched;
  }
  let count = 0;
  let at = -1;
  for (let i = 0, matched = 0; i < text.length; i += 1) {
    while (matched > 0 && text[i] !== find[matched]) matched = prefixes[matched - 1];
    if (text[i] === find[matched]) matched += 1;
    if (matched !== find.length) continue;
    count += 1;
    at = i - find.length + 1;
    if (count === (occurrence ?? 2)) return { count, at };
    matched = prefixes[matched - 1];
  }
  return { count, at: occurrence === undefined && count === 1 ? at : -1 };
}

/** The version message an edit gets when it brings none: what it edited and what it removed. */
function describe(edited: string[], removed: string[]): string {
  const parts = [...(edited.length ? [`edited ${edited.join(", ")}`] : []), ...(removed.length ? [`removed ${removed.join(", ")}`] : [])].join("; ");
  const sentence = `${parts.charAt(0).toUpperCase()}${parts.slice(1)}`;
  return sentence.length > MAX_MESSAGE ? `${sentence.slice(0, MAX_MESSAGE - 1)}…` : sentence;
}

/**
 * Publishes the next version of an artifact as its current one with files written, changed by exact text or removed,
 * and every other file carried over. Versions never change, so the files carried over are copied into the new
 * version's own upload, and publishing checks the result as it checks any version.
 */
export async function editArtifact(config: Config, caller: Caller, id: string, input: EditInput): Promise<PublishResult | HeldPublish> {
  const found = await authorizeArtifact(config, caller, "edit", id);
  if (found.artifact.entry_format) throw badRequest(USE_ENTRY_TOOLS);
  const version = found.artifact.current_version;
  if (version !== input.expectedVersion) {
    throw versionConflict(`The artifact is at version ${version}, not ${input.expectedVersion}; read it again before editing`, version);
  }
  if (input.files.length + input.replace.length + input.remove.length === 0) throw badRequest("Send files, replace or remove: an edit that changes nothing publishes nothing");
  if (input.replace.length > MAX_REPLACEMENTS) throw badRequest(`Send at most ${MAX_REPLACEMENTS} replacements an edit; send a file whole in files to change more of it`);

  const named = new Map<string, string>();
  const claim = (path: string, list: string) => {
    const other = named.get(path);
    if (other && other !== list) throw badRequest(`"${path}" is in both ${other} and ${list}; name each file in one of them`);
    if (other === "files") throw badRequest(`"${path}" appears twice in files`);
    named.set(path, list);
  };
  for (const file of input.files) claim(file.path, "files");
  for (const replacement of input.replace) claim(replacement.path, "replace");
  for (const path of input.remove) claim(path, "remove");
  const current = await currentVersion(config, found);
  const entries = new Map(current.files.map((file) => [file.path, file]));
  for (const path of [...input.replace.map((replacement) => replacement.path), ...input.remove]) {
    if (!entries.has(path)) throw badRequest(`No file "${path}" in version ${version}; files: ${[...entries.keys()].join(", ")}`);
  }
  for (const { path } of input.replace) {
    if (!TEXTUAL.test(entries.get(path)?.content_type ?? "")) throw badRequest(`"${path}" is not a text file; send it whole in files`);
  }

  const replaced = [...new Set(input.replace.map((replacement) => replacement.path))];
  const texts = new Map(
    await Promise.all(
      replaced.map(async (path): Promise<[string, string]> => {
        const text = utf8Text(await readFileBytes(config, current, path));
        if (text === null) throw badRequest(`"${path}" is not UTF-8 text; send it whole in files`);
        return [path, text];
      })
    )
  );
  for (const { path, find, replaceWith, occurrence } of input.replace) {
    const text = texts.get(path) ?? "";
    const { count, at } = locate(text, find, occurrence);
    if (count === 0) throw conflict(`${quote(find)} is not in ${path}; read it again before editing`);
    if (occurrence === undefined && count > 1) throw conflict(`${quote(find)} appears more than once in ${path}; pass occurrence or more of the text around it`);
    if (at === -1) throw conflict(`${quote(find)} appears ${count} time${count === 1 ? "" : "s"} in ${path}, not ${occurrence}`);
    texts.set(path, `${text.slice(0, at)}${replaceWith}${text.slice(at + find.length)}`);
  }

  const given = new Map(input.files.map((file) => [file.path, file]));
  const removed = new Set(input.remove);
  const files: UploadFile[] = await Promise.all(
    current.files
      .filter((file) => !removed.has(file.path))
      .map(async (file): Promise<UploadFile> => {
        const written = given.get(file.path);
        const text = texts.get(file.path);
        if (written) return written;
        if (text !== undefined) return { path: file.path, content: text };
        return { path: file.path, bytes: await readFileBytes(config, current, file.path) };
      })
  );
  files.push(...input.files.filter((file) => !entries.has(file.path)));
  const message = input.message ?? describe([...named].filter(([, list]) => list !== "remove").map(([path]) => path), input.remove);
  return publishArtifact(config, caller, { artifactID: id, expectedVersion: version, message, provenance: input.provenance, files, event: input.event });
}
