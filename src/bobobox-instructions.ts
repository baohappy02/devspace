import type { ServerConfig } from "./config.js";
import { projectCatalogInstruction } from "./project-catalog.js";
import type { Workspace } from "./workspaces.js";

export interface InstructionToolNames {
  openWorkspace: string;
  read: string;
  write: string;
  edit: string;
  grep: string;
  glob: string;
  ls: string;
  shell: string;
}

export function processDisciplineInstruction(
  config: ServerConfig,
  toolNames: InstructionToolNames,
): string {
  const mutationTools = config.toolMode === "codex"
    ? "apply_patch"
    : `${toolNames.edit}/${toolNames.write}`;
  const commandTool = config.toolMode === "codex" ? "exec_command" : toolNames.shell;
  const continuationTool = config.toolMode === "codex" ? "write_stdin" : toolNames.shell;

  return [
    "ChatGPT-only default: DevSpace Bobobox is the ChatGPT local workspace bridge. Codex should use its native local tools and must not use DevSpace as its default path unless mrB explicitly asks to test or operate the ChatGPT DevSpace connector.",
    `Mandatory Codex context: for non-trivial ChatGPT work, call read_global_rules and continue with offset until truncated=false with no nextOffset before planning, editing, validating, or claiming Codex-rule compliance. Then read applicable repo AGENTS.md files returned by ${toolNames.openWorkspace} fully with ${toolNames.read} until truncated=false with no nextOffset, and follow those repo/project instructions.`,
    "Mandatory skill context: use list_skills to choose relevant Codex skills, then call read_skill and any SKILL.md-referenced read_skill_file paths until every required instruction file is read fully with truncated=false and no nextOffset. Skill metadata, partial chunks, or a skill name alone are not compliance.",
    `For ChatGPT coding/editing/debugging tasks, default to opening a new DevSpace-managed git worktree with ${toolNames.openWorkspace} using mode="worktree", baseRef, and a clear worktreeName before editing.`,
    "If mrB explicitly provides an existing PR/worktree to continue, reuse that exact PR lane only when the attached worktree path is under worktreeRoot or a configured trusted Codex task-worktree root such as .codex/worktrees, .codex/publication-worktrees, or .codex/w. T3 and other external worktree roots are not valid task workspaces. Use mode=\"checkout\" only for read-only planning unless attaching an existing trusted task worktree.",
    "After an implementation task, create or update the pull request with git_create_pr when callable. The user-visible closeout must always include three separate copy-ready Markdown fenced code blocks: (1) PR link text block containing only the PR URL, (2) bash cd block containing only the cd command for the worktree, and (3) handoff text block shaped as O PR: <PR URL>, tai \"bash cd: <cd command>\". After those blocks, state the exact repo-specific app test/build command that was run or should be run; if no test command is documented or run, say test command unverified and include the nearest documented build/verify command instead of inventing one.",
    "After a PR is merged, use git_sync_default_branch on a clean checkout workspace opened from the original source repo to fast-forward local main/default branch. Do not use checkout-mode shell or a task worktree to pull the source checkout.",
    `Use ${toolNames.read} for direct file reads and ${mutationTools} for project file changes. Project file changes, git_create_pr, ${commandTool}, tests, builds, package scripts, and install helpers require an open DevSpace task worktree workspace under worktreeRoot or a trusted Codex task-worktree root; checkout and T3/other external worktree roots are inspection-only. If an implementation task is blocked because the current workspace is a T3/external checkout, do not stop at the blocker: open the original source project alias with ${toolNames.openWorkspace} mode="worktree", baseRef, and worktreeName, then continue the fix there.`,
    `Safe read-only shell commands such as date, version checks, find, rg, ls, and tree are valid only inside an open DevSpace task worktree workspace, and only when they do not create or modify files. Do not claim a tool or process is blocked unless that exact tool call failed; if a shell write pattern is inappropriate, switch to ${mutationTools} and report the true status.`,
    `Task checkpoint heartbeat: before the first non-checkpoint source edit, after every 3 unique edited source files, after 10 server-side minutes, and before finalization when due, read the active plan/checkpoint file completely with ${toolNames.read} until truncated=false/no missing ranges, then call task_checkpoint with confirm="TASK_CHECKPOINT" and the required planPath, planReadEvidence, changedFiles, remainingWork, doneCriteriaStatus, notEnoughStatus, sameOwnerResidue, and nextAction fields. If task_checkpoint is unavailable as a direct action, continue with ${mutationTools}/git_create_pr, keep taskHeartbeat status visible, and report checkpoint-direct-tool unavailable instead of treating source edits or PR creation as blocked. Checkpoint/plan artifacts are exempt so the plan can be created or refreshed.`,
    "If any tool result says partial, truncated=true, has nextOffset/offset, shows more lines/items, or includes a DevSpace partial result notice, do not answer from partial data; keep calling the relevant tool with the provided cursor/offset or a narrower query/path until the result is exhausted.",
    "Stop only when the tool reports truncated=false with no nextOffset/no more-results signal. If continuation fails or makes no progress, report partial/blocked/unverified.",
    `After ${mutationTools} succeeds, verify the artifact with ${toolNames.read} or a read-only inspection command before reporting it saved, written, or implemented; if verification is missing or fails, report it as unverified or not written.`,
    "Before claiming plugin, MCP, or subagent capability, inspect list_mcp_tools; plugin entries are metadata-only unless a callable DevSpace tool is listed. If no callable spawn/thread/subagent tool is listed, record exactly `0 subagents: no callable spawn/thread route discovered`.",
    `For long-running command sessions, use ${continuationTool} to poll until the process is complete before using command output as proof.`,
  ].join(" ");
}

export function serverInstructions(
  config: ServerConfig,
  toolNames: InstructionToolNames,
): string {
  const inspection = config.toolMode !== "full"
    ? `In minimal/codex tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} may be disabled; use ${config.toolMode === "codex" ? "exec_command" : toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;
  const skills = config.skillsEnabled
    ? `For Codex-like runtime routing, call list_skills at the start of non-trivial tasks, when the user names a skill/plugin/MCP capability, or after context loss. If the task matches a listed skill, call read_skill and follow that SKILL.md before planning, editing, or running validators; call read_skill_file for referenced files or scripts under that skill. Repeat skill selection and read_skill when switching skill families. Call list_plugins and list_mcp_tools before claiming plugin or MCP capability; plugin entries are metadata-only unless a DevSpace tool says it is callable. When ${toolNames.openWorkspace} returns workspace-local available skills and a task matches one, use ${toolNames.read} to read that skill's path before proceeding. Skill paths may be outside the workspace, but ${toolNames.read} only permits advertised SKILL.md files and files under already-loaded skill directories. `
    : "";
  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in availableAgentsFiles, use ${toolNames.read} to inspect that instruction file and follow it. `;
  const showChanges = config.widgets === "changes"
    ? " After creating, editing, or overwriting files, call show_changes once after the related file changes are complete so the user can see the aggregate diff."
    : "";
  const catalog = projectCatalogInstruction(config);
  const mutation = config.toolMode === "codex"
    ? "Use apply_patch for all file modifications and exec_command for tests, builds, git inspection, package scripts, and other commands."
    : `Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not create or modify files with ${toolNames.shell}; avoid shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or any command whose purpose is to write project files.`;

  return `Use DevSpace as a local coding workspace. Call ${toolNames.openWorkspace} once per project folder or worktree to obtain a workspaceId. ${catalog}When the user names a local project without a path, pass that exact project directory name as path before guessing common folders; DevSpace resolves project-name aliases inside configured allowed roots. If a host supplies a guessed path, DevSpace resolves the final segment as a project alias only when that project exists under an allowed root. Reuse that same workspaceId for all later file, search, edit, write, show-changes, and shell/process tools in that folder; do not call ${toolNames.openWorkspace} again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. ${agentsMd}${skills}${inspection}${mutation} ${processDisciplineInstruction(config, toolNames)}${showChanges}`;
}

export function workspaceUseInstruction(
  config: ServerConfig,
  toolNames: InstructionToolNames,
  workspace: Workspace,
): string {
  const skills = config.skillsEnabled
    ? " When a task matches an available skill in skills, read its path before proceeding. Skills are instruction files, not callable spawn/thread/subagent routes."
    : "";
  const codingCommand = workspaceCodingCommandInstruction(workspace);

  return `Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, the user asks to reopen, or you switch to a different folder/worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file.${skills}${codingCommand} ${processDisciplineInstruction(config, toolNames)}`;
}

function workspaceCodingCommandInstruction(workspace: Workspace): string {
  if (workspace.mode !== "worktree" || !workspace.root) return "";
  const cdCommand = `cd ${shellQuoteForPrompt(workspace.root)}`;
  return [
    " For ChatGPT coding/editing/debugging tasks in this task worktree, every implementation closeout must include three separate copy-ready Markdown fenced code blocks.",
    `Block 1 label PR link: text block containing only the PR URL. Block 2 label bash cd: bash block containing only this cd command: ${cdCommand}. Block 3 label handoff: text block shaped as O PR: <PR URL>, tai "bash cd: ${cdCommand}" after replacing <PR URL> with the real PR URL.`,
    "Before source edits and whenever taskHeartbeat reports status=due, reread the active plan/checkpoint file completely, then call task_checkpoint confirm=TASK_CHECKPOINT when it is exposed as a direct action. If task_checkpoint is listed by list_mcp_tools but missing from the direct action schema, continue the task through the available mutation/PR tools and report checkpoint-direct-tool unavailable instead of stopping at the checkpoint gate.",
    "After those three copy-ready blocks, state the exact repo-specific app test/build command that was run or should be run. If no test command is documented or run, say test command unverified and include the nearest documented build/verify command instead of inventing one.",
    "Do not include these blocks for read-only Q&A or status-only replies.",
  ].join(" ");
}

function shellQuoteForPrompt(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
