import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ServerConfig } from "./config.js";
import {
  assertRealPathInsideAnyRoot,
  hasTaskOrExternalWorktreePathSegments,
  isRealPathInsideAnyRoot,
  taskWorktreeRoots,
} from "./git-workflow-tools.js";
import { isT3WorktreesRoot, isTaskOrExternalWorktreePath, listT3SourceRoots } from "./project-catalog.js";
import { assertAllowedPath, isPathInsideRoot } from "./roots.js";

const execFileAsync = promisify(execFile);

export class GitWorktreeError extends Error {
  constructor(
    readonly code:
      | "GIT_NOT_AVAILABLE"
      | "GIT_REPOSITORY_NOT_FOUND"
      | "GIT_REPOSITORY_HAS_NO_COMMITS"
      | "GIT_INVALID_BASE_REF"
      | "GIT_MANAGED_WORKTREE_SOURCE_NOT_ALLOWED"
      | "GIT_TASK_WORKTREE_NOT_ALLOWED"
      | "GIT_WORKTREE_SOURCE_NOT_ALLOWED"
      | "GIT_WORKTREE_CREATE_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "GitWorktreeError";
  }
}

export interface ManagedWorktree {
  sourceRoot: string;
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
}

export async function createManagedWorktree(input: {
  sourcePath: string;
  baseRef?: string;
  worktreeName?: string;
  config: ServerConfig;
}): Promise<ManagedWorktree> {
  const sourcePath = await resolveManagedSourcePath(input.sourcePath, input.config);

  try {
    const sourceStats = await stat(sourcePath);
    if (!sourceStats.isDirectory()) {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_NOT_FOUND",
        `Cannot open workspace in worktree mode because the source path is not a directory: ${input.sourcePath}`,
      );
    }
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error;
    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because the source path does not exist: ${input.sourcePath}`,
    );
  }

  const sourceRoot = await resolveManagedSourceGitRoot(sourcePath, input.config);
  assertTaskWorktreeSourceRootAllowed(sourceRoot, input.config);
  const baseRef = input.baseRef ?? "HEAD";
  const baseSha = await resolveBaseCommit(sourceRoot, baseRef);
  const dirtySource = (await git(["status", "--porcelain=v1"], sourceRoot)).trim().length > 0;
  const worktreePath = await managedWorktreePath({
    worktreeRoot: input.config.worktreeRoot,
    repoRoot: sourceRoot,
    worktreeName: input.worktreeName,
  });

  await mkdir(input.config.worktreeRoot, { recursive: true });
  assertAllowedPath(worktreePath, [input.config.worktreeRoot]);

  try {
    await git(["worktree", "add", "--detach", worktreePath, baseSha], sourceRoot);
  } catch (error) {
    await rm(worktreePath, { recursive: true, force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new GitWorktreeError(
      "GIT_WORKTREE_CREATE_FAILED",
      `Git failed to create the managed worktree. ${message}`,
    );
  }

  return {
    sourceRoot,
    path: worktreePath,
    baseRef,
    baseSha,
    dirtySource,
    detached: true,
    managed: true,
  };
}

export async function openManagedWorktree(input: {
  path: string;
  config: ServerConfig;
}): Promise<ManagedWorktree> {
  const taskRoots = taskWorktreeRoots(input.config);
  const requestedPath = assertAllowedPath(input.path, taskRoots);
  const worktreePath = await resolveGitRoot(requestedPath, taskRoots);
  await assertRealPathInsideAnyRoot(worktreePath, taskRoots, "attached task worktree");

  try {
    const worktreeStats = await stat(worktreePath);
    if (!worktreeStats.isDirectory()) {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_NOT_FOUND",
        `Cannot open attached DevSpace worktree because the path is not a directory: ${input.path}`,
      );
    }
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error;
    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open attached DevSpace worktree because the path does not exist: ${input.path}`,
    );
  }

  const sourceRoot = await resolveManagedWorktreeSourceRoot(worktreePath, input.config);
  const baseSha = (await git(["rev-parse", "--verify", "HEAD^{commit}"], worktreePath)).trim();
  const branch = (await git(["branch", "--show-current"], worktreePath)).trim();
  const dirtySource = (await git(["status", "--porcelain=v1"], worktreePath)).trim().length > 0;

  return {
    sourceRoot,
    path: worktreePath,
    baseRef: branch || "HEAD",
    baseSha,
    dirtySource,
    detached: !branch,
    managed: true,
  };
}

async function resolveManagedWorktreeSourceRoot(
  worktreePath: string,
  config: ServerConfig,
): Promise<string> {
  const output = await git(["worktree", "list", "--porcelain"], worktreePath);
  const entries = parseWorktreeList(output);
  const currentRealPath = await realpath(worktreePath);
  const taskRoots = taskWorktreeRoots(config);

  for (const entry of entries) {
    const entryRealPath = await realpath(entry.path).catch(() => undefined);
    if (
      !entryRealPath ||
      entryRealPath === currentRealPath ||
      (await isRealPathInsideAnyRoot(entryRealPath, taskRoots))
    ) {
      continue;
    }

    try {
      const sourceRoot = await assertGitRootAllowed(entry.path, config.allowedRoots);
      assertTaskWorktreeSourceRootAllowed(sourceRoot, config);
      return sourceRoot;
    } catch {
      // Keep looking for the original source checkout under allowed roots.
    }
  }

  throw new GitWorktreeError(
    "GIT_MANAGED_WORKTREE_SOURCE_NOT_ALLOWED",
    `Cannot open attached DevSpace worktree because its source checkout is not under an allowed root or is itself another task worktree: ${worktreePath}`,
  );
}

async function resolveManagedSourcePath(sourcePath: string, config: ServerConfig): Promise<string> {
  try {
    return assertAllowedPath(sourcePath, config.allowedRoots);
  } catch (error) {
    const t3SourceRoot = await resolveT3SourceRootInput(sourcePath, config);
    if (t3SourceRoot) return t3SourceRoot;
    throw error;
  }
}

async function resolveManagedSourceGitRoot(sourcePath: string, config: ServerConfig): Promise<string> {
  try {
    return await resolveGitRoot(sourcePath, config.allowedRoots);
  } catch (error) {
    const t3SourceRoot = await resolveT3SourceRootInput(sourcePath, config);
    if (!t3SourceRoot) throw error;

    const output = await git(["rev-parse", "--show-toplevel"], t3SourceRoot);
    const gitRoot = resolve(output.trim());
    const sourceRealPath = await realpath(t3SourceRoot);
    const gitRootRealPath = await realpath(gitRoot);
    if (sourceRealPath !== gitRootRealPath) throw error;
    return t3SourceRoot;
  }
}

async function resolveT3SourceRootInput(path: string, config: ServerConfig): Promise<string | undefined> {
  let requestedRealPath;
  try {
    requestedRealPath = await realpath(resolve(path));
  } catch {
    return undefined;
  }

  for (const allowedRoot of config.allowedRoots) {
    const t3Root = resolve(allowedRoot);
    if (!isT3WorktreesRoot(t3Root)) continue;
    for (const sourceRoot of await listT3SourceRoots(t3Root, {
      includeSourceRoot: (candidate) => !isDisallowedDevspaceWorktreeSourceRoot(candidate, config),
    })) {
      const sourceRealPath = await realpath(sourceRoot).catch(() => undefined);
      if (sourceRealPath && sourceRealPath === requestedRealPath) return sourceRoot;
    }
  }

  return undefined;
}

function parseWorktreeList(output: string): Array<{ path: string }> {
  const entries: Array<{ path: string }> = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      entries.push({ path: line.slice("worktree ".length).trim() });
    }
  }
  return entries.filter((entry) => entry.path);
}

async function resolveGitRoot(path: string, allowedRoots: string[]): Promise<string> {
  try {
    const output = await git(["rev-parse", "--show-toplevel"], path);
    return await assertGitRootAllowed(output.trim(), allowedRoots);
  } catch (error) {
    if (isGitUnavailable(error)) {
      throw new GitWorktreeError(
        "GIT_NOT_AVAILABLE",
        "Cannot open workspace in worktree mode because Git is not available on this machine.",
      );
    }

    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because this path is not inside a Git repository: ${path}. Use mode=\"checkout\" to work directly in this directory, or initialize Git and create an initial commit first.`,
    );
  }
}

async function assertGitRootAllowed(gitRoot: string, allowedRoots: string[]): Promise<string> {
  try {
    return assertAllowedPath(gitRoot, allowedRoots);
  } catch {
    const canonicalGitRoot = await realpath(gitRoot);
    for (const allowedRoot of allowedRoots) {
      const canonicalAllowedRoot = await realpath(allowedRoot).catch(() => undefined);
      if (!canonicalAllowedRoot || !isPathInsideRoot(canonicalGitRoot, canonicalAllowedRoot)) {
        continue;
      }

      const logicalGitRoot = resolve(allowedRoot, relative(canonicalAllowedRoot, canonicalGitRoot));
      return assertAllowedPath(logicalGitRoot, allowedRoots);
    }

    return assertAllowedPath(canonicalGitRoot, allowedRoots);
  }
}

function assertTaskWorktreeSourceRootAllowed(sourceRoot: string, config: ServerConfig): void {
  const normalized = resolve(sourceRoot);
  if (isDisallowedDevspaceWorktreeSourceRoot(normalized, config)) {
    throw new GitWorktreeError(
      "GIT_WORKTREE_SOURCE_NOT_ALLOWED",
      `Cannot create a new DevSpace task worktree from another task/external worktree source: ${sourceRoot}. Use the original project checkout as source, or attach the existing trusted task worktree directly.`,
    );
  }
}

function isDisallowedDevspaceWorktreeSourceRoot(sourceRoot: string, config: ServerConfig): boolean {
  const normalized = resolve(sourceRoot);
  return (
    taskWorktreeRoots(config).some((root) => isPathInsideRoot(normalized, root)) ||
    hasTaskOrExternalWorktreePathSegments(normalized) ||
    isTaskOrExternalWorktreePath(normalized)
  );
}

async function resolveBaseCommit(sourceRoot: string, baseRef: string): Promise<string> {
  try {
    return (await git(["rev-parse", "--verify", `${baseRef}^{commit}`], sourceRoot)).trim();
  } catch (error) {
    if (baseRef === "HEAD") {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_HAS_NO_COMMITS",
        "Cannot open workspace in worktree mode because the repository has no commits yet. Create an initial commit first, or use mode=\"checkout\".",
      );
    }

    throw new GitWorktreeError(
      "GIT_INVALID_BASE_REF",
      `Cannot open workspace in worktree mode because baseRef ${JSON.stringify(baseRef)} does not resolve to a commit.`,
    );
  }
}

async function managedWorktreePath(input: {
  worktreeRoot: string;
  repoRoot: string;
  worktreeName?: string;
}): Promise<string> {
  const repoName = sourceRepoDisplayName(input.repoRoot);
  const explicitName = input.worktreeName ? sanitizePathSegment(input.worktreeName) : "";
  const baseName = explicitName || `${repoName}-${randomBytes(4).toString("hex")}`;
  const directPath = join(input.worktreeRoot, baseName);
  if (!(await pathExists(directPath))) return directPath;

  return join(input.worktreeRoot, `${baseName}-${randomBytes(4).toString("hex")}`);
}

function sourceRepoDisplayName(repoRoot: string): string {
  const directName = sanitizePathSegment(basename(repoRoot));
  if (directName.startsWith("t3code-")) {
    const parentName = sanitizePathSegment(basename(dirname(repoRoot)));
    if (parentName && parentName !== "worktrees") {
      return parentName;
    }
  }
  return directName || "repo";
}

function sanitizePathSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

async function git(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (isGitUnavailable(error)) throw error;

    const stderr = typeof error === "object" && error && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "").trim()
      : "";
    const stdout = typeof error === "object" && error && "stdout" in error
      ? String((error as { stdout?: unknown }).stdout ?? "").trim()
      : "";
    const details = stderr || stdout || (error instanceof Error ? error.message : String(error));
    throw new Error(details);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function isGitUnavailable(error: unknown): boolean {
  return Boolean(
    typeof error === "object" &&
      error &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT",
  );
}
