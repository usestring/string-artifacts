import type { GrantRole, ResourceType, StateRules } from "./access";
import type { FileEntry, PublicMode, Visibility } from "./artifacts";
import type { Principal } from "./identity";
import type { EntryFormat } from "./knowledge";
import type { Provenance, Surface } from "./provenance";

/**
 * An organization export is a directory, so it works for an organization larger than a Worker's memory:
 * manifest.json, and each file at files/<artifact id>/<version>/<path>. A version that shares its files with an
 * earlier one, as a restore does, names that version in files_version, and its files are stored once.
 */
export const EXPORT_FORMAT = "string-artifacts-export";
export const EXPORT_FORMAT_VERSION = 1;
export const MANIFEST_FILE = "manifest.json";
/** The most versions of one artifact an import takes, and the most files they may store between them. */
export const MAX_VERSIONS = 2000;
export const MAX_STORED_FILES = 2000;

export const filePath = (artifactID: string, version: number, path: string) => `files/${artifactID}/${version}/${path}`;

/** Never a secret: no key, session or password hash leaves the instance. */
export type ManifestPrincipal = {
  id: string;
  kind: Principal["kind"];
  email: string | null;
  name: string;
  agent_type: string | null;
  sponsor_id: string | null;
  disabled: boolean;
};

export type ManifestProject = {
  id: string;
  parent_id: string | null;
  name: string;
  description: string;
  is_template: boolean;
  /** The organization's General project, which the importing organization has its own of. */
  general: boolean;
  comments_mode: string | null;
  /** What it asks a person to review; absent from an export made before migration 0023. */
  review?: string[];
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export type ManifestVersion = {
  version: number;
  title: string;
  message: string;
  bytes: number;
  created_by: string;
  on_behalf_of: string | null;
  created_at: string;
  surface: Surface | null;
  /** What the publisher declared; only agent and model unless whoever exported is staff. */
  provenance: Provenance | null;
  restored_from: number | null;
  /** The `<artifact id>@<version>` a fork's first version was copied from, as it was where it came from. */
  forked_from: string | null;
  files_version: number;
  files: FileEntry[];
};

export type ManifestArtifact = {
  id: string;
  title: string;
  description: string;
  visibility: Visibility;
  /** How a public one opens for people with no role on it: at /a/<id>, or only through its share link. */
  public_mode: PublicMode;
  /**
   * Its live public link, without the token or password, which stay on the instance that made them; max_uses is its
   * use limit, absent in an export from before migration 0027. Recipients' links stay behind.
   */
  share_link: { expires_at: string | null; password: boolean; max_uses?: number | null } | null;
  is_template: boolean;
  /** Who may comment beyond the commenter role, when the artifact sets it rather than taking its project's. */
  comments_mode: string | null;
  /** Who besides its editors reads and writes its page's saved state; null while it is off, absent from exports made before saved state. */
  state?: StateRules | null;
  /** What makes it a knowledge entry; null for a page, absent from exports made before the knowledge base. */
  entry?: ManifestEntry | null;
  owner_id: string;
  project_id: string | null;
  current_version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  versions: ManifestVersion[];
};

/** A knowledge entry's format, who last verified it and at which version, and the artifact that replaced it; claims stay behind. */
export type ManifestEntry = {
  format: EntryFormat;
  verified_at: string | null;
  verified_by: string | null;
  verified_version: number | null;
  superseded_by: string | null;
  superseded_at: string | null;
};

export type ManifestGrant = {
  principal_id: string;
  resource_type: ResourceType;
  resource_id: string;
  role: GrantRole;
  expires_at: string | null;
  granted_by: string | null;
  created_at: string;
};

/** A thread on an exported artifact, or a reply to one, which names its thread in parent_id; deleted ones stay behind. */
export type ManifestComment = {
  id: string;
  artifact_id: string;
  version: number;
  parent_id: string | null;
  author_id: string;
  body: string;
  anchor: unknown;
  internal: boolean;
  external: boolean;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
};

/** A star on one of the organization's artifacts or folders, by someone the manifest names for something else. */
export type ManifestFavorite = { principal_id: string; resource_type: "artifact" | "project"; resource_id: string; created_at: string };

/** A document an exported artifact's page saved: in a shared collection when owner_id is null, or in a member's own area. */
export type ManifestState = {
  artifact_id: string;
  owner_id: string | null;
  collection: string;
  doc_id: string;
  data: unknown;
  version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
};

export type ManifestEvent = Record<string, unknown> & { id: number; at: string; actor_id: string; action: string; artifact_id: string | null; detail: Record<string, unknown> };

/** What an export left out, and why: an artifact in the trash or taken down, or a file the store had lost. */
export type Skipped = { artifact_id: string; reason: string; version?: number; path?: string };

export type Manifest = {
  format: typeof EXPORT_FORMAT;
  format_version: number;
  export_id: string;
  exported_at: string;
  source: { app_origin: string };
  /** settings is what the organization changed from the instance's defaults, which an import leaves to the instance it goes to. */
  organization: { id: string; name: string | null; settings: Record<string, unknown> | null };
  principals: ManifestPrincipal[];
  /** Its members, and those an admin removed, with when, so they stay removed where it is imported. */
  members: { principal_id: string; role: string; removed_at: string | null }[];
  projects: ManifestProject[];
  artifacts: ManifestArtifact[];
  grants: ManifestGrant[];
  favorites: ManifestFavorite[];
  /** Threads before their replies, oldest first. */
  comments: ManifestComment[];
  /** Saved state, by artifact; absent from exports made before saved state. */
  state?: ManifestState[];
  /** Null unless the export asked for events; then those since `since`, oldest first. */
  events: ManifestEvent[] | null;
  events_window: { since: string | null; truncated: boolean } | null;
  skipped: Skipped[];
  counts: { artifacts: number; versions: number; files: number; bytes: number };
};

/** Each version's own files once: the versions that store files, the earliest of those sharing them first. */
export function storedVersions<V extends Pick<ManifestVersion, "version" | "files_version">>(versions: V[]): V[] {
  return versions.filter((version) => version.files_version === version.version);
}

export function countsOf(artifacts: ManifestArtifact[]): Manifest["counts"] {
  const stored = artifacts.flatMap((artifact) => storedVersions(artifact.versions));
  return {
    artifacts: artifacts.length,
    versions: artifacts.reduce((sum, artifact) => sum + artifact.versions.length, 0),
    files: stored.reduce((sum, version) => sum + version.files.length, 0),
    bytes: stored.reduce((sum, version) => sum + version.bytes, 0)
  };
}
