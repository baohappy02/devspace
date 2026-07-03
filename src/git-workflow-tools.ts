import { execFile } from "node:child_process";
import { mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ServerConfig } from "./config.js";
import { isPathInsideRoot } from "./roots.js";
import type { Workspace } from "./workspaces.js";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SyncDefaultBranchInput {
  workspace: Workspace;
  config: ServerConfig;
  remote?: string;
  branch?: string;
  timeoutSeconds?: number;
}

export interface SyncDefaultBranchResult {
  action: "already-up-to-date" | "fast-forwarded";
  workspace: string;
  remote: string;
  branch: string;
  remoteDefault: string;
  before: string;
  after: string;
  status: string;
}

export interface CreatePrInput {
  workspace: Workspace;
  title: string;
  body?: string;
  base?: string;
  branchName?: string;
  paths?: string[];
  commitMessage?: string;
  draft?: boolean;
}

export interface CreatePrResult {
  prUrl: string;
  cdCommand: string;
  branch: string;
  base: string;
  commitSha: string;
  stagedPaths: string;
  prAction: "created" | "updated";
  ghUser: string;
  prJson: string;
  status: string;
}

export function isProtectedGitBranch(branch: string): boolean {
  return ["main", "master", "develop", "trunk"].includes(branch);
}

export function normalizeGitRemoteName(value: string | undefined): string {
  const cleaned = String(value || "origin").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(cleaned) || cleaned.includes("..") || cleaned.startsWith("-")) {
    throw new Error(`Unsafe remote name: ${value}`);
  }
  return cleaned;
}

export function normalizeGitBranchName(value: string): string {
  const cleaned = slugGitText(value).slice(0, 180).replace(/[./-]+$/g, "");
  if (
    !cleaned ||
    cleaned.includes("..") ||
    cleaned.includes("@{") ||
    cleaned.includes("//") ||
    cleaned.endsWith(".lock") ||
    cleaned.startsWith("-")
  ) {
    throw new Error(`Unsafe branch name: ${value}`);
  }
  return cleaned;
}

export function normalizePrBranchName(value: string): string {
  const cleaned = normalizeGitBranchName(value);
  if (cleaned.startsWith("codex/")) {
    return normalizeGitBranchName(`pr/${cleaned.slice("codex/".length)}`);
  }
  if (cleaned === "codex") return "pr/change";
  if (cleaned.startsWith("pr/")) return cleaned;
  return normalizeGitBranchName(`pr/${cleaned}`);
}

export function slugGitText(value: string): string {
  return String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./-]+|[./-]+$/g, "")
    .slice(0, 80)
    .replace(/[./-]+$/g, "") || "change";
}

export function workspaceRepoName(workspace: Workspace): string {
  const root = workspace.sourceRoot || workspace.root;
  const name = String(root || "repo").split(/[\\/]/).filter(Boolean).pop() || "repo";
  return slugGitText(name);
}

export function isManagedTaskWorkspace(workspace: Workspace): boolean {
  return workspace.mode === "worktree" && workspace.worktree?.managed === true;
}

export function requireManagedTaskWorkspace(workspace: Workspace, action: string): void {
  if (isManagedTaskWorkspace(workspace)) return;
  throw new Error(
    `${action} requires a DevSpace managed task worktree. ` +
      "Open a lane with open_workspace mode=\"worktree\" from the original source repo, " +
      "or attach an existing trusted task worktree before editing or PR work.",
  );
}

export async function gitStatus(workspace: Workspace): Promise<string> {
  const status = await gitExec(workspace, ["status", "--short", "--branch"], 30);
  requireCommandSuccess("git status --short --branch", status);
  return commandOutput(status) || "(no output)";
}

export async function gitInitRepo(
  workspace: Workspace,
  defaultBranch = "main",
): Promise<string> {
  requireManagedTaskWorkspace(workspace, "git_init_repo");
  const branch = normalizeGitBranchName(defaultBranch);
  const existing = await gitExec(workspace, ["rev-parse", "--is-inside-work-tree"], 30);
  if (existing.exitCode === 0) {
    return ["already-git-repo", await gitStatus(workspace)].join("\n");
  }

  const init = await gitExec(workspace, ["init", "-b", branch], 30);
  requireCommandSuccess(`git init -b ${branch}`, init);
  return commandOutput(init) || await gitStatus(workspace);
}

export async function gitBaselineSnapshot(
  workspace: Workspace,
  paths: string[],
  message = "Baseline snapshot",
): Promise<string> {
  requireManagedTaskWorkspace(workspace, "git_baseline_snapshot");
  if (paths.length === 0) {
    throw new Error("git_baseline_snapshot requires at least one explicit path.");
  }

  const add = await gitExec(workspace, ["add", "--", ...paths], 60);
  requireCommandSuccess("git add scoped paths", add);
  const commit = await gitExec(workspace, ["commit", "-m", message], 120);
  requireCommandSuccess("git commit", commit);
  return commandOutput(commit) || "(no output)";
}

export async function syncDefaultBranch(
  input: SyncDefaultBranchInput,
): Promise<SyncDefaultBranchResult> {
  const { workspace, config } = input;
  const canonicalWorkspaceRoot = await requireAllowedSourceCheckoutWorkspace(
    workspace,
    config,
    "git_sync_default_branch",
  );

  const repoCheck = await gitExec(workspace, ["rev-parse", "--is-inside-work-tree"], 30);
  requireCommandSuccess("git repository check", repoCheck);
  const gitRoot = await gitExec(workspace, ["rev-parse", "--show-toplevel"], 30);
  requireCommandSuccess("git rev-parse --show-toplevel", gitRoot);
  const canonicalGitRoot = await realpath(String(gitRoot.stdout || "").trim());
  if (canonicalGitRoot !== canonicalWorkspaceRoot) {
    throw new Error(
      "git_sync_default_branch requires the workspace root to be the source checkout Git root. " +
        `workspaceRoot=${canonicalWorkspaceRoot} gitRoot=${canonicalGitRoot}`,
    );
  }

  const remote = normalizeGitRemoteName(input.remote);
  const currentBranch = await currentBranchName(workspace);
  if (!currentBranch) {
    throw new Error("git_sync_default_branch refuses detached HEAD workspaces.");
  }
  const targetBranch = normalizeGitBranchName(input.branch || currentBranch);
  if (targetBranch !== currentBranch) {
    throw new Error(
      `git_sync_default_branch refuses branch switching. Open the checkout on ${targetBranch} first; ` +
        `current branch is ${currentBranch}.`,
    );
  }

  await requireNoGitOperationInProgress(workspace, "git_sync_default_branch");
  await requireCleanGitWorktree(workspace, "git_sync_default_branch", "before sync");
  const remoteUrl = await gitExec(workspace, ["remote", "get-url", remote], 30);
  requireCommandSuccess(`git remote get-url ${remote}`, remoteUrl);
  const beforeSha = await gitExec(workspace, ["rev-parse", "--short", "HEAD"], 30);
  requireCommandSuccess("git rev-parse --short HEAD", beforeSha);

  const remoteDefault = await remoteDefaultBranchName(workspace, remote);
  if (!isProtectedGitBranch(targetBranch) && remoteDefault !== targetBranch) {
    throw new Error(
      `git_sync_default_branch only syncs protected/default branches. target=${targetBranch} ` +
        `remoteDefault=${remoteDefault || "unknown"}`,
    );
  }

  const remoteRef = `refs/remotes/${remote}/${targetBranch}`;
  const fetchRefspec = `+refs/heads/${targetBranch}:${remoteRef}`;
  const fetch = await gitExec(
    workspace,
    ["fetch", "--prune", remote, fetchRefspec],
    input.timeoutSeconds ?? 180,
  );
  requireCommandSuccess(`git fetch --prune ${remote} ${targetBranch}`, fetch);

  const localFullSha = await gitExec(workspace, ["rev-parse", "HEAD"], 30);
  requireCommandSuccess("git rev-parse HEAD", localFullSha);
  const remoteFullSha = await gitExec(workspace, ["rev-parse", remoteRef], 30);
  requireCommandSuccess(`git rev-parse ${remoteRef}`, remoteFullSha);
  const localSha = String(localFullSha.stdout || "").trim();
  const remoteSha = String(remoteFullSha.stdout || "").trim();

  let action: SyncDefaultBranchResult["action"] = "already-up-to-date";
  if (localSha !== remoteSha) {
    const mergeBase = await gitExec(workspace, ["merge-base", "HEAD", remoteRef], 30);
    requireCommandSuccess(`git merge-base HEAD ${remoteRef}`, mergeBase);
    const baseSha = String(mergeBase.stdout || "").trim();
    if (baseSha !== localSha) {
      throw new Error(
        "git_sync_default_branch refuses non-fast-forward or diverged state. " +
          `local=${localSha.slice(0, 12)} remote=${remoteSha.slice(0, 12)} ` +
          `mergeBase=${baseSha.slice(0, 12)}`,
      );
    }
    const merge = await gitExec(
      workspace,
      ["merge", "--ff-only", remoteRef],
      input.timeoutSeconds ?? 180,
    );
    requireCommandSuccess(`git merge --ff-only ${remoteRef}`, merge);
    action = "fast-forwarded";
  }

  await requireNoGitOperationInProgress(workspace, "git_sync_default_branch");
  await requireCleanGitWorktree(workspace, "git_sync_default_branch", "after sync");
  const afterSha = await gitExec(workspace, ["rev-parse", "--short", "HEAD"], 30);
  requireCommandSuccess("git rev-parse --short HEAD", afterSha);
  const finalStatus = await gitExec(workspace, ["status", "--short", "--branch"], 30);
  requireCommandSuccess("git status --short --branch", finalStatus);

  return {
    action,
    workspace: workspace.root,
    remote,
    branch: targetBranch,
    remoteDefault,
    before: String(beforeSha.stdout || "").trim(),
    after: String(afterSha.stdout || "").trim(),
    status: String(finalStatus.stdout || "").trim(),
  };
}

export async function createPullRequest(input: CreatePrInput): Promise<CreatePrResult> {
  const { workspace } = input;
  requireManagedTaskWorkspace(workspace, "git_create_pr");

  const repoCheck = await gitExec(workspace, ["rev-parse", "--is-inside-work-tree"], 30);
  requireCommandSuccess("git repository check", repoCheck);
  const baseBranch = normalizeGitBranchName(input.base || "main");
  const defaultBranch = normalizePrBranchName(`${workspaceRepoName(workspace)}-${input.title}`);
  const requestedBranch = input.branchName ? normalizePrBranchName(input.branchName) : "";
  let currentBranch = await currentBranchName(workspace);
  let targetBranch = requestedBranch;

  if (!targetBranch && currentBranch.startsWith("codex/")) {
    targetBranch = normalizePrBranchName(currentBranch);
  }
  if (!targetBranch && (!currentBranch || isProtectedGitBranch(currentBranch))) {
    targetBranch = defaultBranch;
  }
  if (targetBranch) {
    if (isProtectedGitBranch(targetBranch)) {
      throw new Error(`Refusing to create PR directly from protected branch: ${targetBranch}`);
    }
    if (currentBranch !== targetBranch) {
      const exists = await branchExists(workspace, targetBranch);
      const switchArgs = exists ? ["switch", targetBranch] : ["switch", "-c", targetBranch];
      const switched = await gitExec(workspace, switchArgs, 60);
      requireCommandSuccess(`git ${switchArgs.join(" ")}`, switched);
      currentBranch = await currentBranchName(workspace);
    }
  }
  if (!currentBranch) {
    throw new Error("Could not determine current branch after branch preparation.");
  }
  if (isProtectedGitBranch(currentBranch)) {
    throw new Error(`Refusing to push/create PR from protected branch: ${currentBranch}. Supply branchName.`);
  }

  let commitSha = "";
  let stagedPaths = "";
  if (input.paths && input.paths.length > 0) {
    const add = await gitExec(workspace, ["add", "--", ...input.paths], 60);
    requireCommandSuccess("git add scoped paths", add);
    const staged = await gitExec(workspace, ["diff", "--cached", "--name-only"], 30);
    requireCommandSuccess("git diff --cached --name-only", staged);
    stagedPaths = String(staged.stdout || "").trim();
    if (stagedPaths) {
      const commit = await gitExec(workspace, ["commit", "-m", input.commitMessage || input.title], 120);
      requireCommandSuccess("git commit", commit);
      const sha = await gitExec(workspace, ["rev-parse", "--short", "HEAD"], 30);
      requireCommandSuccess("git rev-parse --short HEAD", sha);
      commitSha = String(sha.stdout || "").trim();
    }
  } else {
    const dirty = await gitExec(workspace, ["status", "--porcelain=v1"], 30);
    requireCommandSuccess("git status --porcelain=v1", dirty);
    const dirtyOutput = commandOutput(dirty);
    if (dirtyOutput) {
      throw new Error(
        "Workspace has uncommitted changes but no explicit paths were supplied. " +
          "Pass paths to stage scoped files, or commit/clean them first.\n" +
          dirtyOutput,
      );
    }
  }

  const remote = await gitExec(workspace, ["remote", "get-url", "origin"], 30);
  requireCommandSuccess("git remote get-url origin", remote);
  const push = await gitExec(workspace, ["push", "-u", "origin", "HEAD"], 180);
  requireCommandSuccess("git push -u origin HEAD", push);

  const bodyFile = await writePrBodyFile(input.body || "Created by DevSpace git_create_pr.");
  const existing = await ghExec(workspace, [
    "pr",
    "view",
    currentBranch,
    "--json",
    "url,state,baseRefName,headRefName,mergeStateStatus,assignees",
  ], 60);
  let prAction: CreatePrResult["prAction"] = "created";
  if (existing.exitCode === 0) {
    prAction = "updated";
    const edit = await ghExec(workspace, [
      "pr",
      "edit",
      currentBranch,
      "--title",
      input.title,
      "--body-file",
      bodyFile,
      "--add-assignee",
      "@me",
    ], 120);
    requireCommandSuccess("gh pr edit", edit);
  } else {
    const createArgs = [
      "pr",
      "create",
      "--base",
      baseBranch,
      "--head",
      currentBranch,
      "--title",
      input.title,
      "--body-file",
      bodyFile,
      "--assignee",
      "@me",
    ];
    if (input.draft) createArgs.push("--draft");
    const create = await ghExec(workspace, createArgs, 120);
    requireCommandSuccess("gh pr create", create);
  }

  const viewer = await ghExec(workspace, ["api", "user", "--jq", ".login"], 60);
  const finalPr = await ghExec(workspace, [
    "pr",
    "view",
    currentBranch,
    "--json",
    "url,state,baseRefName,headRefName,mergeStateStatus,assignees",
  ], 60);
  requireCommandSuccess("gh pr view", finalPr);
  const finalPrDetails = parseJsonObject(finalPr.stdout);
  const finalStatus = await gitExec(workspace, ["status", "--short", "--branch"], 30);
  requireCommandSuccess("git status --short --branch", finalStatus);

  return {
    prUrl: String(finalPrDetails.url || "").trim(),
    cdCommand: `cd ${shellQuote(workspace.root)}`,
    branch: currentBranch,
    base: baseBranch,
    commitSha,
    stagedPaths,
    prAction,
    ghUser: viewer.exitCode === 0 ? String(viewer.stdout || "").trim() : "unverified",
    prJson: String(finalPr.stdout || "").trim(),
    status: String(finalStatus.stdout || "").trim(),
  };
}

export function copyReadyPrBlocks(prUrl: string, cdCommand: string): string {
  const fence = "```";
  const safePrUrl = prUrl || "PR URL unverified";
  const safeCdCommand = cdCommand || "cd <worktree>";
  const handoff = `Ở PR: ${safePrUrl}, tại "bash cd: ${safeCdCommand}"`;
  return [
    "Copy-ready PR link:",
    `${fence}text`,
    safePrUrl,
    fence,
    "",
    "Copy-ready bash cd:",
    `${fence}bash`,
    safeCdCommand,
    fence,
    "",
    "Copy-ready handoff:",
    `${fence}text`,
    handoff,
    fence,
  ].join("\n");
}

export async function requireAllowedSourceCheckoutWorkspace(
  workspace: Workspace,
  config: ServerConfig,
  action: string,
): Promise<string> {
  if (!workspace.root || workspace.mode !== "checkout") {
    throw new Error(
      `${action} requires a checkout workspace opened from the original source repo. ` +
        "Task worktrees stay reserved for implementation and PR work.",
    );
  }

  const root = resolve(workspace.root);
  const canonicalRoot = await assertRealPathInsideAnyRoot(
    root,
    config.allowedRoots,
    "source checkout",
  );
  const taskRoots = taskWorktreeRoots(config);
  const insideTaskRoot = await isRealPathInsideAnyRoot(canonicalRoot, taskRoots);
  if (insideTaskRoot || hasTaskOrExternalWorktreePathSegments(canonicalRoot)) {
    throw new Error(
      `${action} refuses task/external worktree roots. ` +
        "Open the original project checkout in mode=\"checkout\" to sync local main/default branch.",
    );
  }
  return canonicalRoot;
}

export function taskWorktreeRoots(config: ServerConfig): string[] {
  return Array.from(
    new Set(
      [config.worktreeRoot, ...trustedCodexTaskWorktreeRoots(config)]
        .filter(Boolean)
        .map((root) => resolve(root)),
    ),
  );
}

export function trustedCodexTaskWorktreeRoots(config: ServerConfig): string[] {
  return (config.allowedRoots ?? []).filter(isTrustedCodexTaskWorktreeRoot);
}

export function isTrustedCodexTaskWorktreeRoot(path: string): boolean {
  const parts = resolve(path).split(/[\\/]+/).filter(Boolean);
  return (
    hasPathSegmentSequence(parts, [".codex", "worktrees"]) ||
    hasPathSegmentSequence(parts, [".codex", "publication-worktrees"]) ||
    hasPathSegmentSequence(parts, [".codex", "w"])
  );
}

export function hasTaskOrExternalWorktreePathSegments(path: string): boolean {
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

export async function assertRealPathInsideAnyRoot(
  path: string,
  roots: string[],
  label: string,
): Promise<string> {
  const canonicalPath = await realpath(path);
  if (await isRealPathInsideAnyRoot(canonicalPath, roots)) return canonicalPath;
  throw new Error(
    `Cannot use ${label} because its real path is outside configured allowed roots: ${path}`,
  );
}

export async function isRealPathInsideAnyRoot(
  path: string,
  roots: string[],
): Promise<boolean> {
  const canonicalPath = await realpath(path);
  for (const root of roots) {
    if (!root) continue;
    try {
      const canonicalRoot = await realpath(root);
      if (isPathInsideRoot(canonicalPath, canonicalRoot)) return true;
    } catch {
      // Missing configured roots are ignored by runtime guards.
    }
  }
  return false;
}

export async function runCommand(
  file: string,
  args: string[],
  cwd: string,
  timeoutSeconds = 120,
): Promise<CommandResult> {
  return await new Promise((resolveResult) => {
    const child = execFile(
      file,
      args,
      { cwd, env: process.env, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        resolveResult({
          exitCode: error && typeof (error as NodeJS.ErrnoException).code === "number"
            ? Number((error as NodeJS.ErrnoException).code)
            : error
              ? 1
              : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          timedOut,
        });
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, Math.max(1, timeoutSeconds) * 1000);
  });
}

export async function gitExec(
  workspace: Workspace,
  args: string[],
  timeoutSeconds = 120,
): Promise<CommandResult> {
  return await runCommand("git", args, workspace.root, timeoutSeconds);
}

export async function ghExec(
  workspace: Workspace,
  args: string[],
  timeoutSeconds = 120,
): Promise<CommandResult> {
  return await runCommand("gh", args, workspace.root, timeoutSeconds);
}

export function commandOutput(result: CommandResult): string {
  return [result.stdout, result.stderr]
    .map((text) => String(text || "").trim())
    .filter(Boolean)
    .join("\n");
}

export function requireCommandSuccess(label: string, result: CommandResult): void {
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(
      `${label} failed.${result.timedOut ? " timedOut=true" : ""}\n` +
        (commandOutput(result) || "(no output)"),
    );
  }
}

async function currentBranchName(workspace: Workspace): Promise<string> {
  const branch = await gitExec(workspace, ["branch", "--show-current"], 30);
  requireCommandSuccess("git branch --show-current", branch);
  return String(branch.stdout || "").trim();
}

async function branchExists(workspace: Workspace, branch: string): Promise<boolean> {
  const result = await gitExec(workspace, ["rev-parse", "--verify", `refs/heads/${branch}`], 30);
  return result.exitCode === 0;
}

async function remoteDefaultBranchName(
  workspace: Workspace,
  remoteName: string,
): Promise<string> {
  const remoteHead = await gitExec(workspace, [
    "symbolic-ref",
    "--quiet",
    "--short",
    `refs/remotes/${remoteName}/HEAD`,
  ], 30);
  if (remoteHead.exitCode !== 0) return "";
  const value = String(remoteHead.stdout || "").trim();
  const prefix = `${remoteName}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : "";
}

async function gitPathExists(workspace: Workspace, gitPath: string): Promise<boolean> {
  const pathResult = await gitExec(workspace, ["rev-parse", "--git-path", gitPath], 30);
  requireCommandSuccess(`git rev-parse --git-path ${gitPath}`, pathResult);
  try {
    await stat(resolve(workspace.root, String(pathResult.stdout || "").trim()));
    return true;
  } catch {
    return false;
  }
}

async function requireNoGitOperationInProgress(
  workspace: Workspace,
  action: string,
): Promise<void> {
  const markers = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
  ];
  for (const marker of markers) {
    if (await gitPathExists(workspace, marker)) {
      throw new Error(`${action} refuses to run while another Git operation is in progress: ${marker}`);
    }
  }
}

async function requireCleanGitWorktree(
  workspace: Workspace,
  action: string,
  phase: string,
): Promise<void> {
  const dirty = await gitExec(workspace, ["status", "--porcelain=v1"], 30);
  requireCommandSuccess("git status --porcelain=v1", dirty);
  const dirtyOutput = commandOutput(dirty);
  if (dirtyOutput) {
    throw new Error(
      `${action} refuses dirty worktrees ${phase}. Commit, stash, or clean local changes first.\n` +
        dirtyOutput,
    );
  }
}

async function writePrBodyFile(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "devspace-pr-"));
  const file = join(dir, "body.md");
  await writeFile(file, body, "utf8");
  return file;
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(text || "{}").trim() || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
