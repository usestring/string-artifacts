import { artifactVersion, discardForks, listArtifacts, prepareForks, type ArtifactSummary, type ListedArtifact } from "./artifacts";
import type { Caller } from "./auth";
import type { Config } from "./config";
import { pageOf } from "./cursor";
import { forbidden, notFound, tooLarge } from "./errors";
import { formatBytes } from "./html";
import {
  assertTemplatesEnabled,
  authorizeProject,
  getLiveProject,
  listTemplateProjects,
  prepareProject,
  projectResource,
  summarizeProject,
  writeProject,
  type ProjectSummary
} from "./projects";
import type { Provenance } from "./provenance";
import { assertWithinQuotas } from "./quotas";
import { publishReview } from "./reviews";

/** At most this many artifacts fork with their project, so a project fork stays one bounded batch. */
export const MAX_PROJECT_FORK = 50;

export type ProjectForkInput = { name: string; parentID?: string; provenance?: Provenance };

export type ProjectFork = { project: ProjectSummary; artifacts: ArtifactSummary[] };

/**
 * Copies a project the caller can see into a new one named `name`, at the top level of the caller's
 * organization or inside `parentID`: every artifact filed in it that the caller can open, each as
 * fork_artifact copies one, private, and not the projects inside it. All of it lands in one batch,
 * and its files are held to the limits of one publish.
 */
export async function forkProject(config: Config, caller: Caller, sourceID: string, input: ProjectForkInput): Promise<ProjectFork> {
  const { project: source } = await authorizeProject(config, caller, "read", sourceID);
  const listed = await listArtifacts(config, caller, { scope: "all", projectID: source.id, includeChildren: false, limit: MAX_PROJECT_FORK + 1 });
  if (listed.artifacts.length > MAX_PROJECT_FORK) {
    throw tooLarge(`"${source.name}" holds more than ${MAX_PROJECT_FORK} artifacts, too many to fork at once; fork them one at a time with fork_artifact`);
  }
  // A page an admin took down opens for no one but its owner, who still cannot fork it.
  const forkable = listed.artifacts.filter((artifact) => artifact.taken_down === null);
  const now = new Date().toISOString();
  // Filling the new project is forking into where it goes, which publishing rules too.
  const { project, statements } = await prepareProject(config, caller, { name: input.name, parentID: input.parentID, description: source.description }, now, {
    doing: "Forking a project",
    action: "fork",
    detail: { forked_from: source.id }
  });
  if (await publishReview(config, caller, { current: null, visibility: "private", chain: project.chain.slice(0, -1), resource: projectResource(project) })) {
    throw forbidden("Publishing there waits for a person's review, which a whole folder's fork cannot; fork its pages one at a time with fork_artifact");
  }
  const sources = await Promise.all(forkable.map((artifact) => artifactVersion(config, caller, artifact.id)));
  const files = sources.reduce((sum, detail) => sum + detail.files.length, 0);
  const bytes = sources.reduce((sum, detail) => sum + detail.version.bytes, 0);
  if (files > config.limits.files || bytes > config.limits.bytes) {
    throw tooLarge(
      `"${source.name}" holds ${files} files and ${formatBytes(bytes)} you can open, and a project forks whole with at most ${config.limits.files} files and ${formatBytes(config.limits.bytes)}, as much as one publish; fork its artifacts one at a time with fork_artifact`
    );
  }
  const organizationID = project.organization_id;
  const quotaCharges = await assertWithinQuotas(config, caller, { organizationID, bytes, newArtifacts: sources.length });
  const forks = await prepareForks(
    config,
    caller,
    sources,
    { organizationID, filing: { projectID: project.id, statements: [] }, visibility: "private", provenance: input.provenance },
    now
  );
  let created: { changes: number };
  try {
    [, created] = await writeProject(config, project.name, [...statements, ...forks.flatMap((fork) => fork.statements), ...quotaCharges]);
  } catch (error) {
    await discardForks(config, forks);
    // WHY: the project's own insert takes nothing under a parent deleted meanwhile, so its copies' references to it fail.
    if (input.parentID && !(await getLiveProject(config, input.parentID))) throw notFound("project");
    throw error;
  }
  if (created.changes === 0) {
    await discardForks(config, forks);
    throw notFound("project");
  }
  const copies = await listArtifacts(config, caller, { scope: "all", projectID: project.id, includeChildren: false, limit: MAX_PROJECT_FORK });
  return { project: summarizeProject(config, project), artifacts: copies.artifacts };
}

export type Template = (ListedArtifact & { resource_type: "artifact" }) | (ProjectSummary & { resource_type: "project" });

/**
 * The artifacts and projects marked as templates that the caller sees, newest first in one list, as
 * list_artifacts and list_projects see them, inside `projectID` and with `query` in their titles and
 * names when those are given. One cursor pages both: each list is read from the same place and merged.
 */
export async function listTemplates(
  config: Config,
  caller: Caller,
  options: { projectID?: string; query?: string; limit: number; cursor?: string }
): Promise<{ templates: Template[]; next_cursor: string | null }> {
  await assertTemplatesEnabled(config);
  const ahead = { ...options, limit: options.limit + 1 };
  // listArtifacts refuses a projectID the caller cannot see, for both lists.
  const [artifacts, projects] = await Promise.all([
    listArtifacts(config, caller, { scope: "all", templates: true, ...ahead }),
    listTemplateProjects(config, caller, ahead)
  ]);
  const merged: Template[] = [
    ...artifacts.artifacts.map((artifact) => ({ resource_type: "artifact" as const, ...artifact })),
    ...projects.map((project) => ({ resource_type: "project" as const, ...project }))
  ].sort((a, b) => (a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : a.updated_at < b.updated_at ? 1 : -1));
  const { page, next_cursor } = pageOf(merged, options.limit, (template) => [template.updated_at, template.id]);
  return { templates: page, next_cursor };
}
