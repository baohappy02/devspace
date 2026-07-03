import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "./config.js";
import { BOBOBOX_REQUIRED_TOOL_NAMES, listMcpToolCatalog } from "./devspace-tool-catalog.js";
import { listProjectCatalog } from "./project-catalog.js";
import { WorkspaceRegistry } from "./workspaces.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-bobobox-parity-test-"));

try {
  const agentDir = join(root, ".codex");
  const catalogRoot = join(root, "catalog");
  const t3Root = join(root, ".t3", "worktrees");
  const worktreeRoot = join(root, "managed-worktrees");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "AGENTS.md"), "global rules\n");

  const alpha = join(catalogRoot, "Alpha");
  const beta = join(catalogRoot, "group", "Beta");
  const sourceProject = join(root, "source", "HealthClock");
  await makeGitRepo(alpha);
  await makeGitRepo(beta);
  await makeGitRepo(sourceProject);

  const t3Worktree = join(t3Root, "HealthClock", "t3code-abc123");
  await mkdir(t3Worktree, { recursive: true });
  await writeFile(
    join(t3Worktree, ".git"),
    `gitdir: ${join(sourceProject, ".git", "worktrees", "t3code-abc123")}\n`,
  );

  const config = loadConfig({
    DEVSPACE_ALLOWED_ROOTS: `${catalogRoot},${t3Root}`,
    DEVSPACE_PROJECT_CATALOG_ROOTS: `${catalogRoot},${t3Root}`,
    DEVSPACE_WORKTREE_ROOT: worktreeRoot,
    DEVSPACE_AGENT_DIR: agentDir,
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    DEVSPACE_TOOL_MODE: "codex",
    PORT: "1",
  });

  const toolNames = {
    openWorkspace: "open_workspace",
    read: "read",
    write: "write",
    edit: "edit",
    grep: "grep",
    glob: "glob",
    ls: "ls",
    shell: "bash",
  };
  const toolCatalog = listMcpToolCatalog(config, toolNames);
  const names = new Set(toolCatalog.map((tool) => tool.name));
  for (const requiredName of BOBOBOX_REQUIRED_TOOL_NAMES) {
    assert.equal(names.has(requiredName), true, `missing ${requiredName}`);
  }
  assert.equal(names.has("apply_patch"), true);
  assert.equal(names.has("exec_command"), true);
  assert.equal(names.has("write_stdin"), true);

  const projects = listProjectCatalog(config);
  const projectByAlias = new Map(projects.map((project) => [project.alias, project]));
  assert.deepEqual(projectByAlias.get("Alpha")?.roots, [alpha]);
  assert.deepEqual(projectByAlias.get("Beta")?.roots, [beta]);
  assert.deepEqual(projectByAlias.get("HealthClock")?.roots, [sourceProject]);
  assert.deepEqual(projectByAlias.get("t3code-abc123")?.roots, [t3Worktree]);

  const registry = new WorkspaceRegistry(config);
  const alphaWorkspace = await registry.openWorkspace("Alpha");
  assert.equal(alphaWorkspace.workspace.root, alpha);
  assert.equal(alphaWorkspace.workspace.mode, "checkout");

  const betaWorkspace = await registry.openWorkspace("/guessed/Beta");
  assert.equal(betaWorkspace.workspace.root, beta);

  const t3SourceWorkspace = await registry.openWorkspace("HealthClock");
  assert.equal(t3SourceWorkspace.workspace.root, sourceProject);

  const t3WorktreeWorkspace = await registry.openWorkspace({
    path: "HealthClock",
    mode: "worktree",
    worktreeName: "T3 Lane",
  });
  assert.equal(t3WorktreeWorkspace.workspace.mode, "worktree");
  assert.equal(t3WorktreeWorkspace.workspace.sourceRoot, sourceProject);
  assert.equal(t3WorktreeWorkspace.workspace.root, join(worktreeRoot, "T3-Lane"));
} finally {
  await rm(root, { recursive: true, force: true });
}

async function makeGitRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "README.md"), `# ${path.split(/[\\/]/).pop() ?? "repo"}\n`);
  await git(path, ["init"]);
  await git(path, ["config", "user.email", "devspace@example.com"]);
  await git(path, ["config", "user.name", "DevSpace Test"]);
  await git(path, ["add", "README.md"]);
  await git(path, ["commit", "-m", "Initial commit"]);
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}
