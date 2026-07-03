import type { ServerConfig, ToolMode } from "./config.js";
import { listPluginCatalog } from "./codex-catalog.js";

export interface CatalogToolNames {
  openWorkspace: string;
  read: string;
  write: string;
  edit: string;
  grep: string;
  glob: string;
  ls: string;
  shell: string;
}

export interface McpToolCatalogEntry {
  name: string;
  description: string;
  availability: string;
}

export const BOBOBOX_REQUIRED_TOOL_NAMES = [
  "list_projects",
  "list_skills",
  "read_global_rules",
  "read_skill",
  "read_skill_file",
  "list_plugins",
  "list_mcp_tools",
  "macos_app_detect",
  "macos_app_build",
  "macos_app_install",
  "macos_app_status",
  "macos_app_launch",
  "macos_app_quit",
  "macos_window_list",
  "macos_window_capture",
  "task_checkpoint",
  "git_status",
  "git_init_repo",
  "git_baseline_snapshot",
  "git_sync_default_branch",
  "git_create_pr",
] as const;

export function listMcpToolCatalog(
  config: ServerConfig,
  toolNames: CatalogToolNames,
): McpToolCatalogEntry[] {
  const devspaceTools: McpToolCatalogEntry[] = [
    callable("list_projects", "List configured project aliases for open_workspace."),
    callable("list_skills", "List Codex skills visible to DevSpace."),
    callable("read_global_rules", "Read Codex global rules from the configured Codex agent directory."),
    callable("read_skill", "Read a selected Codex SKILL.md."),
    callable("read_skill_file", "Read a file under an already selected skill directory."),
    callable("list_plugins", "List Codex plugin cache metadata."),
    callable("list_mcp_tools", "List DevSpace-exposed MCP tools and metadata-only plugin capabilities."),
    callable(toolNames.openWorkspace, "Open a local checkout or managed worktree."),
    callable(toolNames.read, "Read files inside an open workspace or activated skill directory."),
    ...modeToolCatalog(config.toolMode, toolNames),
    ...fullModeToolCatalog(config.toolMode, toolNames),
    ...widgetToolCatalog(config),
    callable("macos_app_detect", "Detect macOS app build/install strategy for an open workspace."),
    callable("macos_app_build", "Build a macOS app workspace using the repo-native strategy."),
    callable("macos_app_install", "Install a built macOS .app bundle to a local install path."),
    callable("macos_app_status", "Inspect installed/running macOS app bundle and process state."),
    callable("macos_app_launch", "Launch a local macOS .app bundle without driving the UI."),
    callable("macos_app_quit", "Quit a local macOS app process without driving the UI."),
    callable("macos_window_list", "List visible macOS windows for visual inspection targeting."),
    callable("macos_window_capture", "Capture a visible macOS window screenshot after explicit user request."),
    callable("task_checkpoint", "Reset the task checkpoint heartbeat after rereading the active plan/checkpoint file."),
    callable("git_status", "Read Git status for an open workspace."),
    callable("git_init_repo", "Initialize Git for a workspace after explicit confirmation."),
    callable("git_baseline_snapshot", "Create a scoped baseline Git commit after explicit confirmation."),
    callable("git_sync_default_branch", "Fast-forward a clean source checkout default branch after PR merge."),
    callable(
      "git_create_pr",
      "Create or update the required ChatGPT task pull request from an open workspace without requiring ChatGPT bash.",
    ),
  ];

  const pluginTools = listPluginCatalog(config).map((plugin) => ({
    name: `plugin:${plugin.name}`,
    description: `${plugin.skillCount} cached skills from ${plugin.source}@${plugin.version}.`,
    availability: plugin.availability,
  }));

  return [...devspaceTools, ...pluginTools];
}

export function mcpToolCatalogResult(
  tools: McpToolCatalogEntry[],
  continuationNotice: string,
): string {
  const lines = tools.map(
    (tool) => `- ${tool.name}: ${tool.description} (${tool.availability})`,
  );
  return [
    "MCP/tool capabilities known to DevSpace:",
    lines.join("\n"),
    "Only entries marked callable through this DevSpace MCP server are callable tools. Plugin entries are metadata-only unless a callable DevSpace tool explicitly exposes that capability. If no callable spawn/thread/subagent tool is listed, record exactly `0 subagents: no callable spawn/thread route discovered`.",
  ].join("\n") + continuationNotice;
}

function modeToolCatalog(mode: ToolMode, toolNames: CatalogToolNames): McpToolCatalogEntry[] {
  if (mode === "codex") {
    return [
      callable("apply_patch", "Apply a Codex-style file patch inside an open workspace."),
      callable("exec_command", "Run commands inside an open workspace with resumable process sessions."),
      callable("write_stdin", "Poll or write to a running exec_command session."),
    ];
  }

  return [
    callable(toolNames.write, "Create or overwrite files inside an open workspace."),
    callable(toolNames.edit, "Patch files inside an open workspace by exact replacement."),
    callable(toolNames.shell, "Run shell commands inside an open workspace."),
  ];
}

function fullModeToolCatalog(mode: ToolMode, toolNames: CatalogToolNames): McpToolCatalogEntry[] {
  if (mode !== "full") return [];
  return [
    callable(toolNames.grep, "Search file contents inside an open workspace."),
    callable(toolNames.glob, "Find files inside an open workspace by glob pattern."),
    callable(toolNames.ls, "List a directory inside an open workspace."),
  ];
}

function widgetToolCatalog(config: ServerConfig): McpToolCatalogEntry[] {
  return config.widgets === "changes"
    ? [callable("show_changes", "Show aggregate file changes since the last shown checkpoint.")]
    : [];
}

function callable(name: string, description: string): McpToolCatalogEntry {
  return {
    name,
    description,
    availability: "callable through this DevSpace MCP server",
  };
}
