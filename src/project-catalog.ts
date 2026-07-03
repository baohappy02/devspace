import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import type { ServerConfig } from "./config.js";
import { assertAllowedPath, isPathInsideRoot } from "./roots.js";

export const PROJECT_CATALOG_PROMPT_LIMIT = 40;
export const T3CODE_WORKTREE_PREFIX = "t3code-";

export type ProjectCatalogUsage =
  | "source-checkout"
  | "inspection-only"
  | "trusted-task-worktree"
  | "folder-only"
  | "ambiguous";

export interface ProjectCatalogProject {
  alias: string;
  roots: string[];
  ambiguous: boolean;
}

export interface PublicProjectCatalogProject extends ProjectCatalogProject {
  usage: ProjectCatalogUsage;
  recommendedOpenWorkspace: string;
}

interface ProjectCatalogCandidate {
  alias: string;
  root: string;
  externalSource?: boolean;
}

export function isProjectAlias(path: string): boolean {
  return (
    path.length > 0 &&
    !isAbsolute(path) &&
    !path.startsWith("~") &&
    !path.startsWith(".") &&
    !path.includes("/") &&
    !path.includes("\\")
  );
}

export function projectAliasFromPathLike(path: string): string | undefined {
  const finalSegment = path.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  return isProjectAlias(finalSegment) ? finalSegment : undefined;
}

export function isT3CodeWorktreeAlias(name: string): boolean {
  return name.startsWith(T3CODE_WORKTREE_PREFIX);
}

export function isT3WorktreesRoot(path: string): boolean {
  return hasPathSegmentSequence(resolve(path).split(/[\\/]+/).filter(Boolean), [".t3", "worktrees"]);
}

export function isTaskOrExternalWorktreePath(path: string): boolean {
  const parts = resolve(path).split(/[\\/]+/).filter(Boolean);
  return (
    hasPathSegmentSequence(parts, [".codex", "worktrees"]) ||
    hasPathSegmentSequence(parts, [".codex", "publication-worktrees"]) ||
    hasPathSegmentSequence(parts, [".codex", "w"]) ||
    hasPathSegmentSequence(parts, [".t3", "worktrees"])
  );
}

export function hasPathSegmentSequence(parts: string[], sequence: string[]): boolean {
  for (let index = 0; index <= parts.length - sequence.length; index += 1) {
    if (sequence.every((segment, offset) => parts[index + offset] === segment)) {
      return true;
    }
  }
  return false;
}

export function listProjectCatalog(config: ServerConfig): ProjectCatalogProject[] {
  const aliases = new Map<string, string[]>();
  const aliasRanks = new Map<string, number>();
  const catalogRoots = config.projectCatalogRoots;

  function addProject(
    alias: string,
    projectRoot: string,
    catalogRank: number,
    options: { externalSource?: boolean } = {},
  ): void {
    if (!options.externalSource && !isAllowedCatalogRoot(projectRoot, config.allowedRoots)) {
      return;
    }

    const roots = aliases.get(alias) ?? [];
    roots.push(projectRoot);
    aliases.set(alias, roots);
    aliasRanks.set(alias, Math.min(aliasRanks.get(alias) ?? catalogRank, catalogRank));
  }

  for (const [catalogRank, root] of catalogRoots.entries()) {
    const catalogRoot = resolve(root);
    if (!isAllowedCatalogRoot(catalogRoot, config.allowedRoots)) continue;

    if (isT3WorktreesRoot(catalogRoot)) {
      for (const project of listT3CodeWorktreeProjectsSync(catalogRoot)) {
        addProject(project.alias, project.root, catalogRank, { externalSource: project.externalSource });
      }
      continue;
    }

    let entries;
    try {
      entries = readdirSync(catalogRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      addProject(entry.name, resolve(catalogRoot, entry.name), catalogRank);
    }

    if (!isTaskOrExternalWorktreePath(catalogRoot)) {
      for (const project of listNestedSourceProjectsSync(catalogRoot)) {
        addProject(project.alias, project.root, catalogRank);
      }
    }
  }

  return Array.from(aliases.entries())
    .map(([alias, roots]) => {
      const uniqueRoots = Array.from(new Set(roots)).sort();
      return {
        alias,
        roots: uniqueRoots,
        ambiguous: uniqueRoots.length > 1,
        rank: aliasRanks.get(alias) ?? Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((left, right) => left.rank - right.rank || left.alias.localeCompare(right.alias))
    .map(({ rank: _rank, ...project }) => project);
}

export function projectCatalogInstruction(config: ServerConfig): string {
  const projects = listProjectCatalog(config).filter(
    (project) => !project.ambiguous && projectCatalogUsage(project) === "source-checkout",
  );
  if (projects.length === 0) {
    return "Call list_projects before choosing a path; aliases marked inspection-only, including T3/external worktrees, are read-only and must not be used for implementation. ";
  }

  const shown = projects.slice(0, PROJECT_CATALOG_PROMPT_LIMIT);
  const aliases = shown.map((project) => JSON.stringify(project.alias)).join(", ");
  const overflow = projects.length > shown.length
    ? `, plus ${projects.length - shown.length} more source aliases available through list_projects`
    : "";
  return `Known source project aliases are ${aliases}${overflow}. Use source aliases as open_workspace path for new mode="worktree" implementation lanes; source aliases may include nested Git repos under configured projectCatalogRoots. list_projects may also show inspection-only T3/external aliases; do not edit those. Call list_projects when unsure. `;
}

export function projectCatalogDescription(config: ServerConfig): string {
  const projects = listProjectCatalog(config).filter(
    (project) => !project.ambiguous && projectCatalogUsage(project) === "source-checkout",
  );
  if (projects.length === 0) {
    return "No unambiguous source project aliases are currently shown. Call list_projects and avoid inspection-only aliases for implementation.";
  }

  const shown = projects.slice(0, PROJECT_CATALOG_PROMPT_LIMIT);
  const aliases = shown.map((project) => project.alias).join(", ");
  const overflow = projects.length > shown.length
    ? `, plus ${projects.length - shown.length} more source aliases`
    : "";
  return `Known source project aliases include: ${aliases}${overflow}. Pass one of these exact source aliases as path for new worktree lanes; source aliases may include nested Git repos under configured projectCatalogRoots; list_projects marks T3/external aliases as inspection-only.`;
}

export function projectCatalogResult(
  projects: ProjectCatalogProject[],
  page: { total: number; truncated: boolean; nextOffset?: number },
  continuationNotice: string,
): string {
  if (projects.length === 0) {
    return page.total > 0
      ? "No matching project aliases found. Use a narrower query or pass an absolute path inside an allowed root."
      : "No project aliases are configured. Use an absolute or leading-tilde path inside an allowed root.";
  }

  const lines = projects.map((project) => {
    const usage = projectCatalogUsage(project);
    const status = project.ambiguous && usage !== "source-checkout" ? "ambiguous, use full path" : usage;
    return `- ${project.alias}: ${project.roots.join(", ")} (${status}; ${projectCatalogRecommendation(project)})`;
  });
  return [
    "Known project aliases:",
    lines.join("\n"),
    `Usage rule: source-checkout aliases may be used as sources for new mode="worktree" implementation lanes. inspection-only aliases, including T3/external worktrees, are read-only. folder-only aliases are not worktree sources. If mutation starts from a T3 inspection lane, DevSpace may infer the original Git source checkout from that T3 worktree and use it as the worktree source.${continuationNotice}`,
  ].join("\n");
}

export function filterProjects(
  projects: ProjectCatalogProject[],
  query: string | undefined,
): ProjectCatalogProject[] {
  const normalizedQuery = query?.trim().toLowerCase();
  return normalizedQuery
    ? projects.filter((project) => projectMatchesQuery(project, normalizedQuery))
    : projects;
}

export function publicProjectCatalogProject(
  project: ProjectCatalogProject,
): PublicProjectCatalogProject {
  return {
    ...project,
    usage: projectCatalogUsage(project),
    recommendedOpenWorkspace: projectCatalogRecommendation(project),
  };
}

export function projectCatalogUsage(project: ProjectCatalogProject): ProjectCatalogUsage {
  const usages = new Set(project.roots.map(projectCatalogUsageForRoot));
  if (usages.has("source-checkout")) return "source-checkout";
  if (project.ambiguous) return "ambiguous";
  if (usages.has("inspection-only")) return "inspection-only";
  if (usages.has("trusted-task-worktree")) return "trusted-task-worktree";
  if (usages.has("folder-only")) return "folder-only";
  return "source-checkout";
}

export function projectCatalogRecommendation(project: ProjectCatalogProject): string {
  const usage = projectCatalogUsage(project);
  if (usage === "inspection-only") {
    return 'read-only inspection. For fixes, open the original source project alias with mode="worktree", baseRef, and worktreeName; do not edit this T3/external path.';
  }
  if (usage === "trusted-task-worktree") {
    return 'attach this exact existing trusted task worktree path, or open the original source project alias with mode="worktree" for new work.';
  }
  if (usage === "folder-only") {
    return "folder only; not a Git source checkout. Use read-only inspection or choose the real repo root.";
  }
  if (usage === "ambiguous") {
    return 'use a full path for read-only inspection; for implementation open the original source project alias with mode="worktree".';
  }
  return 'for planning use mode="checkout"; for fixes/features open this alias with mode="worktree", baseRef, and worktreeName.';
}

export async function findNestedProjectAliasMatches(
  root: string,
  alias: string,
  maxDepth = 3,
): Promise<string[]> {
  const matches: string[] = [];

  async function visit(directory: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || isSkippableNestedProjectDirName(entry.name)) continue;
      const child = resolve(directory, entry.name);
      if (entry.name === alias) matches.push(child);
      if (depth >= maxDepth) continue;
      if (await isGitWorkspaceRoot(child)) continue;
      await visit(child, depth + 1);
    }
  }

  await visit(root, 1);
  return Array.from(new Set(matches)).sort();
}

export async function preferredSourceCheckoutMatch(
  matches: string[],
  preferredMatches: string[] = [],
): Promise<string | undefined> {
  const preferredSourceMatches = [];
  for (const match of preferredMatches) {
    if ((await isGitWorkspaceRoot(match)) && !isTaskOrExternalWorktreePath(match)) {
      preferredSourceMatches.push(match);
    }
  }

  const uniquePreferredSources = Array.from(new Set(preferredSourceMatches)).sort();
  if (uniquePreferredSources.length === 1) return uniquePreferredSources[0];

  const sourceMatches = [];
  for (const match of matches) {
    if ((await isGitWorkspaceRoot(match)) && !isTaskOrExternalWorktreePath(match)) {
      sourceMatches.push(match);
    }
  }

  const uniqueSources = Array.from(new Set(sourceMatches)).sort();
  return uniqueSources.length === 1 ? uniqueSources[0] : undefined;
}

export async function listT3SourceRoots(
  t3Root: string,
  options: {
    projectAlias?: string;
    includeSourceRoot?: (sourceRoot: string) => boolean | Promise<boolean>;
  } = {},
): Promise<string[]> {
  const sourceRoots: string[] = [];
  let parentEntries;
  try {
    parentEntries = await readdir(t3Root, { withFileTypes: true });
  } catch {
    return sourceRoots;
  }

  for (const parentEntry of parentEntries) {
    if (!parentEntry.isDirectory() || parentEntry.name.startsWith(".")) continue;
    if (options.projectAlias && parentEntry.name !== options.projectAlias) continue;

    const parentRoot = resolve(t3Root, parentEntry.name);
    let childEntries;
    try {
      childEntries = await readdir(parentRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const childEntry of childEntries) {
      if (!childEntry.isDirectory() || !isT3CodeWorktreeAlias(childEntry.name)) continue;
      const sourceRoot = await sourceRootFromT3Worktree(resolve(parentRoot, childEntry.name));
      if (!sourceRoot || isTaskOrExternalWorktreePath(sourceRoot)) continue;
      if (options.includeSourceRoot && !(await options.includeSourceRoot(sourceRoot))) continue;
      sourceRoots.push(sourceRoot);
    }
  }

  return Array.from(new Set(sourceRoots)).sort();
}

export async function sourceRootFromT3Worktree(worktreePath: string): Promise<string | undefined> {
  let content;
  try {
    content = await readFile(resolve(worktreePath, ".git"), "utf8");
  } catch {
    return undefined;
  }

  const sourceRoot = sourceRootFromGitdirFile(worktreePath, content);
  if (!sourceRoot) return undefined;

  try {
    const sourceStats = await stat(sourceRoot);
    return sourceStats.isDirectory() ? sourceRoot : undefined;
  } catch {
    return undefined;
  }
}

export function sourceRootFromT3WorktreeSync(worktreePath: string): string | undefined {
  let content;
  try {
    content = readFileSync(resolve(worktreePath, ".git"), "utf8");
  } catch {
    return undefined;
  }

  const sourceRoot = sourceRootFromGitdirFile(worktreePath, content);
  return sourceRoot && existsSync(resolve(sourceRoot, ".git")) ? sourceRoot : undefined;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function listNestedSourceProjectsSync(catalogRoot: string): ProjectCatalogCandidate[] {
  const projects: ProjectCatalogCandidate[] = [];
  const root = resolve(catalogRoot);

  function scan(directory: string, depth: number): void {
    if (depth >= 3 || isTaskOrExternalWorktreePath(directory)) return;

    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || isSkippableNestedProjectDirName(entry.name)) continue;
      const childRoot = resolve(directory, entry.name);
      if (isTaskOrExternalWorktreePath(childRoot)) continue;
      if (existsSync(resolve(childRoot, ".git"))) {
        if (depth > 0) projects.push({ alias: entry.name, root: childRoot });
        continue;
      }
      scan(childRoot, depth + 1);
    }
  }

  scan(root, 0);
  return projects;
}

function listT3CodeWorktreeProjectsSync(t3Root: string): ProjectCatalogCandidate[] {
  const projects: ProjectCatalogCandidate[] = [];
  let parentEntries;
  try {
    parentEntries = readdirSync(t3Root, { withFileTypes: true });
  } catch {
    return projects;
  }

  for (const parentEntry of parentEntries) {
    if (!parentEntry.isDirectory() || parentEntry.name.startsWith(".")) continue;
    const parentRoot = resolve(t3Root, parentEntry.name);
    let childEntries;
    try {
      childEntries = readdirSync(parentRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const childEntry of childEntries) {
      if (!childEntry.isDirectory() || !isT3CodeWorktreeAlias(childEntry.name)) continue;
      const childRoot = resolve(parentRoot, childEntry.name);
      projects.push({ alias: childEntry.name, root: childRoot });
      const sourceRoot = sourceRootFromT3WorktreeSync(childRoot);
      if (sourceRoot) {
        projects.push({ alias: parentEntry.name, root: sourceRoot, externalSource: true });
      }
    }
  }

  return projects;
}

function isAllowedCatalogRoot(path: string, allowedRoots: string[]): boolean {
  return allowedRoots.some((allowedRoot) => isPathInsideRoot(path, allowedRoot));
}

function projectCatalogUsageForRoot(root: string): Exclude<ProjectCatalogUsage, "ambiguous"> {
  const normalized = root.replace(/\\/g, "/");
  if (normalized.includes("/.t3/worktrees/")) return "inspection-only";
  if (
    normalized.includes("/.codex/worktrees/") ||
    normalized.includes("/.codex/publication-worktrees/") ||
    normalized.includes("/.codex/w/")
  ) {
    return "trusted-task-worktree";
  }
  if (existsSync(resolve(root, ".git"))) return "source-checkout";
  return "folder-only";
}

function projectMatchesQuery(project: ProjectCatalogProject, normalizedQuery: string): boolean {
  return [
    project.alias,
    project.roots.join("\n"),
    projectCatalogUsage(project),
    projectCatalogRecommendation(project),
  ].join("\n").toLowerCase().includes(normalizedQuery);
}

function isSkippableNestedProjectDirName(name: string): boolean {
  return (
    name.startsWith(".") ||
    [
      "node_modules",
      "vendor",
      "Pods",
      "DerivedData",
      "build",
      "dist",
      "coverage",
      ".build",
      ".dart_tool",
      ".next",
      ".nuxt",
      "target",
      ".local",
    ].includes(name)
  );
}

async function isGitWorkspaceRoot(path: string): Promise<boolean> {
  try {
    await stat(resolve(path, ".git"));
    return true;
  } catch {
    return false;
  }
}

function sourceRootFromGitdirFile(worktreePath: string, content: string): string | undefined {
  const gitdirLine = content.split(/\r?\n/).find((line) => line.startsWith("gitdir:"));
  if (!gitdirLine) return undefined;
  const gitdir = resolve(worktreePath, gitdirLine.slice("gitdir:".length).trim());
  return dirname(dirname(dirname(gitdir)));
}

export function assertCatalogAliasAllowed(path: string, allowedRoots: string[]): string {
  return assertAllowedPath(path, allowedRoots);
}
