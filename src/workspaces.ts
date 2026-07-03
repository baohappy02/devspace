import { randomUUID } from "node:crypto";
import type { WorkspaceMode, WorkspaceStore } from "./workspace-store.js";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, opendir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import type { ServerConfig } from "./config.js";
import { createManagedWorktree, openManagedWorktree } from "./git-worktrees.js";
import { taskWorktreeRoots } from "./git-workflow-tools.js";
import { AccessDeniedError, assertAllowedPath, isPathInsideRoot, resolveAllowedPath } from "./roots.js";
import {
  findNestedProjectAliasMatches,
  isProjectAlias,
  isT3CodeWorktreeAlias,
  isT3WorktreesRoot,
  isTaskOrExternalWorktreePath,
  listT3SourceRoots,
  pathExists,
  preferredSourceCheckoutMatch,
  projectAliasFromPathLike,
} from "./project-catalog.js";
import {
  loadWorkspaceSkills,
  markSkillActivated,
  resolveSkillReadPath,
  type LoadedSkills,
  type SkillReadResolution,
} from "./skills.js";

export interface LoadedAgentsFile {
  path: string;
  content: string;
}

export interface AvailableAgentsFile {
  path: string;
}

export interface WorkspaceWorktree {
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
}

export interface Workspace {
  id: string;
  root: string;
  mode: WorkspaceMode;
  sourceRoot?: string;
  worktree?: WorkspaceWorktree;
  skills: LoadedSkills["skills"];
  skillDiagnostics: LoadedSkills["diagnostics"];
  activatedSkillDirs: Set<string>;
}

export interface WorkspaceContext {
  workspace: Workspace;
  agentsFiles: LoadedAgentsFile[];
  availableAgentsFiles: AvailableAgentsFile[];
}

export interface WorkspaceReadPath {
  absolutePath: string;
  readRoots: string[];
  skillRead?: SkillReadResolution;
}

export interface OpenWorkspaceInput {
  path: string;
  mode?: WorkspaceMode;
  baseRef?: string;
  worktreeName?: string;
}

export class WorkspaceRegistry {
  private readonly workspaces = new Map<string, Workspace>();

  constructor(
    private readonly config: ServerConfig,
    private readonly store?: WorkspaceStore,
  ) {}

  async openWorkspace(input: string | OpenWorkspaceInput): Promise<WorkspaceContext> {
    const options = typeof input === "string" ? { path: input } : input;
    const mode = options.mode ?? "checkout";

    if (mode === "worktree") {
      return this.openWorktreeWorkspace(options.path, options.baseRef, options.worktreeName);
    }

    return this.openCheckoutWorkspace(options.path);
  }

  getWorkspace(workspaceId: string): Workspace {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace) {
      this.store?.touchSession(workspaceId);
      return workspace;
    }

    const session = this.store?.getSession(workspaceId);
    if (!session) {
      throw new Error(`Unknown workspaceId: ${workspaceId}. Call open_workspace first.`);
    }

    const root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
    const restoredWorkspace: Workspace = {
      id: session.id,
      root,
      mode: session.mode,
      sourceRoot: session.sourceRoot,
      worktree:
        session.mode === "worktree"
          ? {
              path: root,
              baseRef: session.baseRef ?? "HEAD",
              baseSha: session.baseSha ?? "",
              dirtySource: false,
              detached: true,
              managed: session.managed,
            }
          : undefined,
      ...this.loadSkillsForWorkspace(root),
      activatedSkillDirs: new Set(),
    };
    this.store?.touchSession(workspaceId);
    this.workspaces.set(restoredWorkspace.id, restoredWorkspace);

    return restoredWorkspace;
  }

  resolvePath(workspace: Workspace, inputPath: string): string {
    const absolutePath = resolveAllowedPath(inputPath, workspace.root, [workspace.root]);
    if (!isPathInsideRoot(absolutePath, workspace.root)) {
      throw new Error(`Path is outside workspace root: ${inputPath}`);
    }

    return absolutePath;
  }

  resolveReadPath(workspace: Workspace, inputPath: string): WorkspaceReadPath {
    try {
      return {
        absolutePath: this.resolvePath(workspace, inputPath),
        readRoots: [workspace.root],
      };
    } catch (workspaceError) {
      const skillRead = resolveSkillReadPath(
        workspace.skills,
        workspace.activatedSkillDirs,
        inputPath,
      );
      if (!skillRead) throw workspaceError;

      return {
        absolutePath: skillRead.absolutePath,
        readRoots: [workspace.root, skillRead.skill.baseDir],
        skillRead,
      };
    }
  }

  markReadPathLoaded(workspace: Workspace, readPath: WorkspaceReadPath): void {
    if (readPath.skillRead?.isSkillFile) {
      markSkillActivated(workspace.activatedSkillDirs, readPath.skillRead.skill);
    }
  }

  resolveWorkingDirectory(workspace: Workspace, workingDirectory: string | undefined): string {
    const directory = workingDirectory ? this.resolvePath(workspace, workingDirectory) : workspace.root;
    return assertAllowedPath(directory, [workspace.root]);
  }

  private async openCheckoutWorkspace(path: string): Promise<WorkspaceContext> {
    const existingTaskWorktree = await this.openExistingTaskWorktreeWorkspace(path);
    if (existingTaskWorktree) {
      return existingTaskWorktree;
    }

    const root = await this.resolveWorkspaceRootInput(path);
    await mkdir(root, { recursive: true });

    const rootStats = await stat(root);
    if (!rootStats.isDirectory()) {
      throw new Error(`Workspace root must be a directory: ${path}`);
    }

    return this.createWorkspaceContext({ root, mode: "checkout" });
  }

  private async openWorktreeWorkspace(
    path: string,
    baseRef: string | undefined,
    worktreeName: string | undefined,
  ): Promise<WorkspaceContext> {
    const existingTaskWorktree = await this.openExistingTaskWorktreeWorkspace(path);
    if (existingTaskWorktree) {
      return existingTaskWorktree;
    }

    const sourcePath = await this.resolveWorkspaceRootInput(path);
    const worktree = await createManagedWorktree({
      sourcePath,
      baseRef,
      worktreeName,
      config: this.config,
    });

    return this.createWorkspaceContext({
      root: worktree.path,
      mode: "worktree",
      sourceRoot: worktree.sourceRoot,
      worktree,
    });
  }

  private async openExistingTaskWorktreeWorkspace(path: string): Promise<WorkspaceContext | undefined> {
    const root = this.resolveTaskWorktreeRootInput(path);
    if (!root) return undefined;

    const worktree = await openManagedWorktree({
      path: root,
      config: this.config,
    });

    return this.createWorkspaceContext({
      root: worktree.path,
      mode: "worktree",
      sourceRoot: worktree.sourceRoot,
      worktree,
    });
  }

  private resolveTaskWorktreeRootInput(path: string): string | undefined {
    try {
      return assertAllowedPath(path.trim(), taskWorktreeRoots(this.config));
    } catch (error) {
      if (error instanceof AccessDeniedError) return undefined;
      throw error;
    }
  }

  private async resolveWorkspaceRootInput(path: string): Promise<string> {
    const trimmedPath = path.trim();
    if (isProjectAlias(trimmedPath)) {
      return this.resolveProjectAlias(trimmedPath);
    }

    try {
      return assertAllowedPath(trimmedPath, this.config.allowedRoots);
    } catch (error) {
      if (!(error instanceof AccessDeniedError)) throw error;

      const t3SourceRoot = await this.resolveT3SourceRootInput(trimmedPath);
      if (t3SourceRoot) return t3SourceRoot;

      if (await pathExists(trimmedPath)) throw error;

      const pathAlias = projectAliasFromPathLike(trimmedPath);
      if (!pathAlias) throw error;
      return this.resolveProjectAlias(pathAlias, trimmedPath);
    }
  }

  private async resolveProjectAlias(alias: string, sourcePath?: string): Promise<string> {
    const matches: string[] = [];

    for (const allowedRoot of this.config.allowedRoots) {
      const candidate = resolve(allowedRoot, alias);
      try {
        const candidateStats = await stat(candidate);
        if (candidateStats.isDirectory()) {
          matches.push(assertAllowedPath(candidate, this.config.allowedRoots));
        }
      } catch {
        // Missing aliases are expected while checking each allowed root.
      }
    }

    for (const match of await this.resolveNestedSourceProjectAlias(alias)) {
      matches.push(match);
    }

    const t3SourceMatches = await this.resolveT3ProjectSourceAlias(alias);
    for (const match of t3SourceMatches) {
      matches.push(match);
    }

    if (isT3CodeWorktreeAlias(alias)) {
      for (const match of await this.resolveNestedT3CodeAlias(alias)) {
        matches.push(match);
      }
    }

    const uniqueMatches = Array.from(new Set(matches)).sort();
    const preferredSource = await preferredSourceCheckoutMatch(uniqueMatches, t3SourceMatches);
    if (preferredSource) return preferredSource;
    if (uniqueMatches.length === 1) return uniqueMatches[0]!;

    const sourceContext = sourcePath && sourcePath !== alias ? ` from path ${sourcePath}` : "";
    if (uniqueMatches.length > 1) {
      throw new Error(`Project alias is ambiguous: ${alias}${sourceContext}. Use one of: ${uniqueMatches.join(", ")}`);
    }

    throw new Error(
      `Unknown project alias: ${alias}${sourceContext}. Use a project directory name under one of the allowed roots, a path whose final segment is that project name, an absolute path inside an allowed root, or an explicitly attached trusted task worktree path under worktreeRoot or a trusted Codex task-worktree root. T3 and other external worktree aliases are not valid task workspaces. Allowed roots: ${this.config.allowedRoots.join(", ")}; worktreeRoot: ${this.config.worktreeRoot}`,
    );
  }

  private async resolveNestedSourceProjectAlias(alias: string): Promise<string[]> {
    const matches: string[] = [];
    const catalogRoots = this.config.projectCatalogRoots.length > 0
      ? this.config.projectCatalogRoots
      : this.config.allowedRoots;

    for (const root of catalogRoots) {
      let catalogRoot;
      try {
        catalogRoot = assertAllowedPath(root, this.config.allowedRoots);
      } catch {
        continue;
      }
      if (isTaskOrExternalWorktreePath(catalogRoot)) continue;

      for (const match of await findNestedProjectAliasMatches(catalogRoot, alias)) {
        matches.push(assertAllowedPath(match, this.config.allowedRoots));
      }
    }

    return matches;
  }

  private async resolveT3ProjectSourceAlias(alias: string): Promise<string[]> {
    const matches: string[] = [];
    for (const allowedRoot of this.config.allowedRoots) {
      const t3Root = resolve(allowedRoot);
      if (!isT3WorktreesRoot(t3Root)) continue;
      for (const sourceRoot of await listT3SourceRoots(t3Root, { projectAlias: alias })) {
        matches.push(sourceRoot);
      }
    }
    return matches;
  }

  private async resolveT3SourceRootInput(path: string): Promise<string | undefined> {
    let requestedRealPath;
    try {
      requestedRealPath = await realpath(resolve(path));
    } catch {
      return undefined;
    }

    for (const allowedRoot of this.config.allowedRoots) {
      const t3Root = resolve(allowedRoot);
      if (!isT3WorktreesRoot(t3Root)) continue;
      for (const sourceRoot of await listT3SourceRoots(t3Root)) {
        const sourceRealPath = await realpath(sourceRoot).catch(() => undefined);
        if (sourceRealPath && sourceRealPath === requestedRealPath) return sourceRoot;
      }
    }

    return undefined;
  }

  private async resolveNestedT3CodeAlias(alias: string): Promise<string[]> {
    const matches: string[] = [];

    for (const allowedRoot of this.config.allowedRoots) {
      const t3Root = resolve(allowedRoot);
      if (!isT3WorktreesRoot(t3Root)) continue;

      let parentEntries;
      try {
        parentEntries = await readdir(t3Root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const parentEntry of parentEntries) {
        if (!parentEntry.isDirectory() || parentEntry.name.startsWith(".")) continue;
        const candidate = resolve(t3Root, parentEntry.name, alias);
        try {
          const candidateStats = await stat(candidate);
          if (candidateStats.isDirectory()) {
            matches.push(assertAllowedPath(candidate, this.config.allowedRoots));
          }
        } catch {
          // Missing T3Code aliases are expected while checking each project bucket.
        }
      }
    }

    return matches;
  }

  private async createWorkspaceContext(input: {
    root: string;
    mode: WorkspaceMode;
    sourceRoot?: string;
    worktree?: WorkspaceWorktree;
  }): Promise<WorkspaceContext> {
    const workspace: Workspace = {
      id: `ws_${randomUUID()}`,
      root: input.root,
      mode: input.mode,
      sourceRoot: input.sourceRoot,
      worktree: input.worktree,
      ...this.loadSkillsForWorkspace(input.root),
      activatedSkillDirs: new Set(),
    };

    this.store?.createSession({
      id: workspace.id,
      root: workspace.root,
      mode: workspace.mode,
      sourceRoot: workspace.sourceRoot,
      baseRef: workspace.worktree?.baseRef,
      baseSha: workspace.worktree?.baseSha,
      managed: workspace.worktree?.managed,
    });
    this.workspaces.set(workspace.id, workspace);
    const agentsFiles = this.loadInitialAgentsFiles(workspace.root);
    const availableAgentsFiles = await this.findAvailableAgentsFiles(workspace.root, agentsFiles);

    return { workspace, agentsFiles, availableAgentsFiles };
  }

  private loadSkillsForWorkspace(root: string): Pick<Workspace, "skills" | "skillDiagnostics"> {
    const result = loadWorkspaceSkills(this.config, root);
    return {
      skills: result.skills,
      skillDiagnostics: result.diagnostics,
    };
  }

  private assertWorkspaceRootAllowed(root: string, mode: WorkspaceMode, sourceRoot: string | undefined): string {
    if (mode === "worktree") {
      if (!sourceRoot) {
        throw new Error(`Stored worktree workspace is missing sourceRoot: ${root}`);
      }
      assertAllowedPath(sourceRoot, this.config.allowedRoots);
      return assertAllowedPath(root, taskWorktreeRoots(this.config));
    }

    return assertAllowedPath(root, this.config.allowedRoots);
  }

  private loadInitialAgentsFiles(root: string): LoadedAgentsFile[] {
    const agentDir = resolve(this.config.agentDir);

    const files = loadProjectContextFiles({ cwd: root, agentDir })
      .filter((file) => {
        const path = resolve(file.path);
        if (isPathInsideRoot(path, agentDir)) return true;
        return isPathInsideRoot(path, root) && dirname(path) === root;
      })
      .map((file) => ({
        path: resolve(file.path),
        content: file.content,
      }));
    const loadedPaths = new Set(files.map((file) => canonicalPath(file.path)));
    const loadedRootContextNames = new Set(
      files
        .filter((file) => canonicalPath(dirname(file.path)) === canonicalPath(root))
        .map((file) => basename(file.path).toLowerCase()),
    );

    for (const name of CONTEXT_FILE_NAMES) {
      const path = resolve(root, name);
      const canonical = canonicalPath(path);
      const lowerName = name.toLowerCase();
      if (loadedPaths.has(canonical) || loadedRootContextNames.has(lowerName)) continue;
      try {
        const content = readFileSync(path, "utf8");
        files.push({ path, content });
        loadedPaths.add(canonical);
        loadedRootContextNames.add(lowerName);
      } catch {
        // Missing or unreadable context files remain discoverable through read.
      }
    }

    return files;
  }

  private async findAvailableAgentsFiles(
    root: string,
    loadedFiles: LoadedAgentsFile[],
  ): Promise<AvailableAgentsFile[]> {
    const loadedPaths = new Set(loadedFiles.map((file) => resolve(file.path)));
    const discovered: AvailableAgentsFile[] = [];

    await walkWorkspace(root, async (path, entry) => {
      if (!entry.isFile()) return;
      if (!CONTEXT_FILE_NAMES.has(entry.name)) return;
      if (loadedPaths.has(path)) return;

      discovered.push({ path });
    });

    return discovered.sort((a, b) => a.path.localeCompare(b.path));
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const CONTEXT_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
const SKIPPED_CONTEXT_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".devspace",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
]);

export function formatAgentsPath(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot) return path.split(sep).join("/");

  const relationship = relative(workspaceRoot, path);
  if (
    relationship === "" ||
    relationship.startsWith("..") ||
    relationship === ".." ||
    relationship.includes(`..${sep}`)
  ) {
    return path.split(sep).join("/");
  }

  return relationship.split(sep).join("/");
}

async function walkWorkspace(
  directory: string,
  visit: (path: string, entry: { name: string; isFile(): boolean; isDirectory(): boolean }) => Promise<void> | void,
): Promise<void> {
  let entries;
  try {
    entries = await opendir(directory);
  } catch {
    return;
  }

  for await (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_CONTEXT_DIRS.has(entry.name)) {
        await walkWorkspace(path, visit);
      }
      continue;
    }

    await visit(path, entry);
  }
}
