import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import {
  normalizeGitBranchName,
  normalizeGitRemoteName,
  normalizePrBranchName,
  syncDefaultBranch,
} from "./git-workflow-tools.js";
import type { Workspace } from "./workspaces.js";

testBranchAndRemoteNormalization();
await testSyncDefaultBranchGuards();

function testBranchAndRemoteNormalization(): void {
  assert.equal(normalizeGitRemoteName(undefined), "origin");
  assert.equal(normalizeGitRemoteName("upstream-1"), "upstream-1");
  assert.equal(normalizePrBranchName("codex/fix bug"), "pr/fix-bug");
  assert.equal(normalizePrBranchName("codex"), "pr/change");
  assert.equal(normalizePrBranchName("pr/ready"), "pr/ready");
  assert.equal(normalizePrBranchName("feature lane"), "pr/feature-lane");
  assert.throws(() => normalizeGitRemoteName("../origin"), /Unsafe remote name/);
  assert.throws(() => normalizeGitBranchName("bad..branch"), /Unsafe branch name/);
}

async function testSyncDefaultBranchGuards(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "devspace-git-workflow-"));
  const source = join(root, "source");
  const worktreeRoot = join(root, "worktrees");
  const agentDir = join(root, "agents");
  const stateDir = join(root, "state");
  const configDir = join(root, "config");

  try {
    await mkdir(source);
    await mkdir(worktreeRoot);
    await mkdir(agentDir);
    await mkdir(stateDir);
    await mkdir(configDir);
    git(source, ["init", "-b", "main"]);
    await writeFile(join(source, "README.md"), "initial\n", "utf8");
    commitAll(source, "initial");

    const remote = join(root, "origin.git");
    git(root, ["clone", "--bare", source, remote]);
    git(source, ["remote", "add", "origin", remote]);
    git(source, ["fetch", "origin", "main"]);
    git(source, ["branch", "--set-upstream-to", "origin/main", "main"]);

    const config = loadConfig({
      DEVSPACE_CONFIG_DIR: configDir,
      DEVSPACE_ALLOWED_ROOTS: source,
      DEVSPACE_WORKTREE_ROOT: worktreeRoot,
      DEVSPACE_AGENT_DIR: agentDir,
      DEVSPACE_STATE_DIR: stateDir,
      DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
      PORT: "1",
    });
    const workspace = testWorkspace(source, "checkout");

    const remoteWork = join(root, "remote-work");
    git(root, ["clone", remote, remoteWork]);
    await writeFile(join(remoteWork, "README.md"), "initial\nremote\n", "utf8");
    commitAll(remoteWork, "remote fast-forward");
    git(remoteWork, ["push", "origin", "main"]);

    const synced = await syncDefaultBranch({ workspace, config });
    assert.equal(synced.action, "fast-forwarded");
    assert.match(synced.status, /## main/);

    await writeFile(join(source, "dirty.txt"), "dirty\n", "utf8");
    await assert.rejects(
      () => syncDefaultBranch({ workspace, config }),
      /refuses dirty worktrees before sync/,
    );
    git(source, ["clean", "-fd", "--", "dirty.txt"]);

    await assert.rejects(
      () => syncDefaultBranch({ workspace, config, branch: "feature" }),
      /refuses branch switching/,
    );

    const taskRoot = join(root, ".codex", "w", "lane");
    await mkdir(taskRoot, { recursive: true });
    const taskConfig = {
      ...config,
      allowedRoots: [source, join(root, ".codex", "w")],
    };
    await assert.rejects(
      () => syncDefaultBranch({
        workspace: testWorkspace(taskRoot, "checkout"),
        config: taskConfig,
      }),
      /refuses task\/external worktree roots/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function testWorkspace(root: string, mode: Workspace["mode"]): Workspace {
  return {
    id: "ws_test",
    root,
    mode,
    skills: [],
    skillDiagnostics: [],
    activatedSkillDirs: new Set(),
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8");
}

function commitAll(cwd: string, message: string): void {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.name=DevSpace Test",
    "-c",
    "user.email=devspace@example.invalid",
    "commit",
    "-m",
    message,
  ]);
}
