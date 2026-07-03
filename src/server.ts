import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import { serverInstructions, workspaceUseInstruction } from "./bobobox-instructions.js";
import {
  catalogContinuationNotice,
  catalogPage,
  continuationMeta,
  normalizeCatalogPageInput,
  sliceTextLines,
} from "./catalog-utils.js";
import {
  filterSkills,
  findCodexSkill,
  globalRulesPath,
  listCodexSkills,
  listPluginCatalog,
  pluginCatalogResult,
  publicCodexSkill,
  readSkillContent,
  readSkillRelativeFile,
  skillCatalogResult,
} from "./codex-catalog.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import { listMcpToolCatalog, mcpToolCatalogResult } from "./devspace-tool-catalog.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import {
  budgetCardPayload,
  budgetMcpContent,
  budgetText,
  DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES,
  mergeResponseBudgets,
  responseBudgetMeta,
} from "./response-budget.js";
import {
  attachTaskHeartbeatStatus,
  TaskCheckpointManager,
  taskHeartbeatText,
} from "./task-checkpoint.js";
import {
  copyReadyPrBlocks,
  createPullRequest,
  gitBaselineSnapshot,
  gitInitRepo,
  gitStatus,
  requireManagedTaskWorkspace,
  syncDefaultBranch,
} from "./git-workflow-tools.js";
import {
  captureMacosWindow,
  commandOutput,
  detectMacosAppWorkspace,
  lastNonEmptyLine,
  listMacosWindows,
  runCapabilityCommand,
  shellQuote,
  summarizeDetection,
  windowLine,
} from "./macos-capabilities.js";
import {
  filterProjects,
  listProjectCatalog,
  projectCatalogDescription,
  projectCatalogResult,
  publicProjectCatalogProject,
} from "./project-catalog.js";
import { formatPathForPrompt } from "./skills.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";

type Transport = StreamableHTTPServerTransport;
const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";
const DEVSPACE_MCP_SERVER_VERSION = "0.1.12";
const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const EDIT_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const SHELL_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  close(): void;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

interface DiffStats {
  additions: number;
  removals: number;
}

type ToolWidgetKind =
  | "workspace"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "show_changes";

interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri: string;
    visibility: ["model"];
  };
}

type EmptyToolDefinitionMeta = Record<string, unknown> & {
  "ui/resourceUri"?: string;
};

interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta | EmptyToolDefinitionMeta;
}

function shouldAttachWidget(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return kind === "workspace" || kind === "show_changes";
    case "full":
      return true;
  }
}

function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
): ToolWidgetDescriptorMeta {
  if (!shouldAttachWidget(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: {
      ui: {
        resourceUri: WORKSPACE_APP_URI,
        visibility: ["model"],
      },
    },
  };
}

interface ToolNames {
  openWorkspace: "open_workspace";
  read: "read_file" | "read";
  write: "write_file" | "write";
  edit: "edit_file" | "edit";
  grep: "grep_files" | "grep";
  glob: "find_files" | "glob";
  ls: "list_directory" | "ls";
  shell: "run_shell" | "bash";
}

interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

type ToolResponseWithMetadata = {
  content: ToolContent[];
  _meta?: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
};

function toolNamesFor(config: ServerConfig): ToolNames {
  return config.toolNaming === "short" || config.toolMode === "codex"
    ? {
        openWorkspace: "open_workspace",
        read: "read",
        write: "write",
        edit: "edit",
        grep: "grep",
        glob: "glob",
        ls: "ls",
        shell: "bash",
      }
    : {
        openWorkspace: "open_workspace",
        read: "read_file",
        write: "write_file",
        edit: "edit_file",
        grep: "grep_files",
        glob: "find_files",
        ls: "list_directory",
        shell: "run_shell",
      };
}

function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

function continuationOutputSchema(): z.ZodOptional<z.ZodObject<z.ZodRawShape>> {
  return z.object({
    required: z.boolean(),
    instruction: z.string(),
    stopCondition: z.string(),
    tool: z.string().optional(),
    nextOffset: z.number().optional(),
  }).optional();
}

const codexSkillOutputSchema = z.object({
  name: z.string(),
  rawName: z.string(),
  description: z.string(),
  path: z.string(),
  source: z.enum(["user", "system", "plugin"]),
  plugin: z.string().optional(),
});

const pluginCatalogOutputSchema = z.object({
  name: z.string(),
  source: z.string(),
  version: z.string(),
  path: z.string(),
  skills: z.array(z.string()),
  skillCount: z.number(),
  availability: z.string(),
});

const mcpToolCatalogOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  availability: z.string(),
});

const projectCatalogOutputSchema = z.object({
  alias: z.string(),
  roots: z.array(z.string()),
  ambiguous: z.boolean(),
  usage: z.enum(["source-checkout", "inspection-only", "trusted-task-worktree", "folder-only", "ambiguous"]),
  recommendedOpenWorkspace: z.string(),
});

const reviewFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.enum(["change", "rename-pure", "rename-changed", "new", "deleted"]),
  additions: z.number(),
  removals: z.number(),
});

const reviewSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function requestLogFields(req: Request, config: ServerConfig): Record<string, unknown> {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    commandPreview: config.logging.shellCommands && command ? commandPreview(command) : undefined,
  });
}

function contentText(content: ToolContent[]): string {
  return content
    .filter(
      (item): item is { type: "text"; text: string } => item.type === "text",
    )
    .map((item) => item.text)
    .join("\n");
}

function budgetToolResponse<T extends ToolResponseWithMetadata>(
  tool: string,
  response: T,
): T {
  const contentBudget = budgetMcpContent(response.content, undefined, `${tool}.content`);
  const resultSource =
    typeof response.structuredContent?.result === "string"
      ? response.structuredContent.result
      : contentText(contentBudget.content);
  const structuredBudget = budgetText(
    resultSource,
    DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES,
    `${tool}.structuredContent.result`,
  );
  const meta = response._meta ?? {};
  const card = typeof meta.card === "object" && meta.card !== null
    ? (meta.card as Record<string, unknown>)
    : undefined;
  const payload = typeof card?.payload === "object" && card.payload !== null
    ? (card.payload as Record<string, unknown>)
    : undefined;
  const payloadBudget = payload ? budgetCardPayload(payload, `${tool}.card.payload`) : undefined;
  const responseBudget = mergeResponseBudgets(
    contentBudget.responseBudget,
    payloadBudget?.responseBudget,
    responseBudgetMeta(structuredBudget.budget),
  );

  return {
    ...response,
    content: contentBudget.content,
    _meta: {
      ...meta,
      ...(responseBudget ? { responseBudget } : {}),
      ...(card
        ? {
            card: {
              ...card,
              ...(payload
                ? {
                    payload: {
                      ...payload,
                      ...(payloadBudget?.payload ?? {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    },
    structuredContent: {
      ...(response.structuredContent ?? {}),
      result: structuredBudget.text,
    },
  };
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  const text = contentText(content).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

function textToolResponse(
  tool: string,
  result: string,
  structuredContent: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
): ToolResponseWithMetadata {
  return budgetToolResponse(tool, {
    content: [textBlock(result)],
    _meta: { tool, ...meta },
    structuredContent: {
      result,
      ...structuredContent,
    },
  });
}

function structuredText(value: string, label: string): string {
  return budgetText(value, DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES, label).text;
}

function textSummary(content: ToolContent[]): {
  lines: number;
  characters: number;
} {
  const text = contentText(content);
  return {
    lines: text.length === 0 ? 0 : text.split("\n").length,
    characters: text.length,
  };
}

function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n").length
    : content.split("\n").length;
}

function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }

  return { additions, removals };
}

function newFilePatch(path: string, content: string): string {
  const lines =
    content.length === 0
      ? []
      : content.endsWith("\n")
        ? content.slice(0, -1).split("\n")
        : content.split("\n");
  const hunkLength = lines.length;
  const hunkRange = hunkLength === 0 ? "+0,0" : `+1,${hunkLength}`;
  const body = lines.map((line) => `+${line}`).join("\n");

  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 ${hunkRange} @@`,
    body,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();
  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig): {
  resourceDomains: string[];
  connectDomains: string[];
} {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();
  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

function processResult(snapshot: ProcessSnapshot): string {
  const status = snapshot.running
    ? `Process running with session ID ${snapshot.sessionId}.`
    : snapshot.signal
      ? `Process exited after signal ${snapshot.signal}.`
      : `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
  return snapshot.output ? `${snapshot.output.replace(/\n$/, "")}\n${status}` : status;
}

function processOutputSchema(): z.ZodRawShape {
  return resultOutputSchema({
    taskHeartbeat: taskHeartbeatOutputSchema().optional(),
    sessionId: z.number().optional(),
    running: z.boolean(),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
    wallTimeMs: z.number().nonnegative(),
    outputTruncated: z.boolean(),
  });
}

function taskHeartbeatOutputSchema(): z.ZodType {
  return z.object({
    workspaceRoot: z.string(),
    checkpointCount: z.number(),
    maxSourceFiles: z.number(),
    editedSourceFileCount: z.number(),
    editedSourcePaths: z.array(z.string()),
    maxMinutes: z.number(),
    elapsedMinutes: z.number(),
    due: z.boolean(),
    hardGuards: z.boolean(),
    dueReasons: z.array(z.string()),
    lastCheckpointAt: z.string().optional(),
    nextCheckpointDueAt: z.string().optional(),
    planPath: z.string().optional(),
    instruction: z.string(),
  });
}

function processToolResponse(
  tool: "exec_command" | "write_stdin",
  workspaceId: string,
  snapshot: ProcessSnapshot,
  summary: Record<string, unknown>,
) {
  const result = processResult(snapshot);
  const content = [textBlock(result)];
  const outputSummary = textSummary(snapshot.output ? [textBlock(snapshot.output)] : []);
  return budgetToolResponse(tool, {
    content,
    _meta: {
      tool,
      card: {
        workspaceId,
        summary: { ...summary, ...outputSummary },
        payload: { content },
      },
    },
    structuredContent: {
      result,
      sessionId: snapshot.sessionId,
      running: snapshot.running,
      exitCode: snapshot.exitCode,
      signal: snapshot.signal,
      wallTimeMs: snapshot.wallTimeMs,
      outputTruncated: snapshot.outputTruncated,
    },
  });
}

function registerBoboboxCatalogTools(
  server: McpServer,
  config: ServerConfig,
  toolNames: ToolNames,
): void {
  registerAppTool(
    server,
    "list_skills",
    {
      title: "List Codex skills",
      description:
        "List Codex skills visible to DevSpace. Use this at the start of non-trivial tasks to choose relevant skills before working. Skill metadata is not compliance; read selected skills fully with read_skill before relying on them. If truncated=true, call again with nextOffset/offset and the same query/limit until truncated=false with no nextOffset.",
      inputSchema: {
        query: z.string().optional().describe("Optional search text to filter skills by name, plugin, or description."),
        offset: z.number().int().positive().optional().describe("1-indexed catalog item offset."),
        limit: z.number().int().positive().optional().describe("Maximum skills to return."),
      },
      outputSchema: resultOutputSchema({
        total: z.number(),
        filteredTotal: z.number(),
        offset: z.number(),
        limit: z.number(),
        returnedCount: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
        skills: z.array(codexSkillOutputSchema),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ query, offset, limit }) => {
      const allSkills = listCodexSkills(config);
      const filtered = filterSkills(allSkills, query);
      const page = catalogPage(filtered, normalizeCatalogPageInput({ offset, limit }));
      const continuation = continuationMeta("list_skills", page.nextOffset);
      const result = skillCatalogResult(
        page.items,
        catalogContinuationNotice("list_skills", page, "skills"),
      );
      return textToolResponse(
        "list_skills",
        result,
        {
          total: allSkills.length,
          filteredTotal: page.total,
          offset: page.offset,
          limit: page.limit,
          returnedCount: page.returnedCount,
          truncated: page.truncated,
          nextOffset: page.nextOffset,
          continuation,
          skills: page.items.map(publicCodexSkill),
        },
        continuation ? { continuation } : {},
      );
    },
  );

  registerAppTool(
    server,
    "read_global_rules",
    {
      title: "Read Codex global rules",
      description:
        "Read Codex global rules from the configured Codex agent directory. For non-trivial ChatGPT work, call this before planning, editing, validating, or claiming Codex-rule compliance. If truncated=true, call again with offset=nextOffset until truncated=false with no nextOffset.",
      inputSchema: {
        offset: z.number().int().positive().optional().describe("1-indexed line number to start reading from."),
        limit: z.number().int().positive().optional().describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema({
        path: z.string(),
        content: z.string(),
        offset: z.number(),
        returnedLines: z.number(),
        totalLines: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ offset, limit }) => {
      const path = globalRulesPath(config);
      const file = sliceTextLines(readFileSync(path, "utf8"), offset, limit);
      const continuation = continuationMeta("read_global_rules", file.nextOffset);
      const endLine = file.returnedLines > 0 ? file.offset + file.returnedLines - 1 : file.offset - 1;
      const result = [
        `Loaded Codex global rules from ${path}. Follow them only after reading all chunks.`,
        `lines=${file.offset}-${endLine} of ${file.totalLines}`,
        file.truncated
          ? `truncated=true nextOffset=${file.nextOffset}\n[DevSpace partial read_global_rules: call read_global_rules again with offset=${file.nextOffset} and repeat until truncated=false with no nextOffset.]`
          : "truncated=false",
      ].join("\n");

      return budgetToolResponse("read_global_rules", {
        content: [textBlock(result), textBlock(file.text)],
        structuredContent: {
          result: structuredText(result, "read_global_rules.structuredContent.result"),
          path,
          content: structuredText(file.text, "read_global_rules.structuredContent.content"),
          offset: file.offset,
          returnedLines: file.returnedLines,
          totalLines: file.totalLines,
          truncated: file.truncated,
          nextOffset: file.nextOffset,
          continuation,
        },
        _meta: { tool: "read_global_rules", ...(continuation ? { continuation } : {}) },
      });
    },
  );

  registerAppTool(
    server,
    "read_skill",
    {
      title: "Read Codex skill",
      description:
        "Read a Codex SKILL.md by name. Call this before applying a skill selected from list_skills; if truncated=true, call it again with offset=nextOffset until truncated=false with no nextOffset before relying on that skill.",
      inputSchema: {
        name: z.string().describe("Skill name from list_skills."),
        offset: z.number().int().positive().optional().describe("1-indexed line number to start reading from."),
        limit: z.number().int().positive().optional().describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema({
        name: z.string(),
        path: z.string(),
        content: z.string(),
        offset: z.number(),
        returnedLines: z.number(),
        totalLines: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ name, offset, limit }) => {
      const skill = findCodexSkill(config, name);
      const file = sliceTextLines(readSkillContent(skill), offset, limit);
      const continuation = continuationMeta("read_skill", file.nextOffset);
      const endLine = file.returnedLines > 0 ? file.offset + file.returnedLines - 1 : file.offset - 1;
      const result = [
        `Loaded skill ${skill.name} from ${formatPathForPrompt(skill.path)}. Follow it only after reading all chunks.`,
        `lines=${file.offset}-${endLine} of ${file.totalLines}`,
        file.truncated
          ? `truncated=true nextOffset=${file.nextOffset}\n[DevSpace partial read_skill:${skill.name}: call read_skill again with offset=${file.nextOffset} and repeat until truncated=false with no nextOffset.]`
          : "truncated=false",
      ].join("\n");

      return budgetToolResponse("read_skill", {
        content: [textBlock(result), textBlock(file.text)],
        structuredContent: {
          result: structuredText(result, "read_skill.structuredContent.result"),
          name: skill.name,
          path: formatPathForPrompt(skill.path),
          content: structuredText(file.text, "read_skill.structuredContent.content"),
          offset: file.offset,
          returnedLines: file.returnedLines,
          totalLines: file.totalLines,
          truncated: file.truncated,
          nextOffset: file.nextOffset,
          continuation,
        },
        _meta: { tool: "read_skill", ...(continuation ? { continuation } : {}) },
      });
    },
  );

  registerAppTool(
    server,
    "read_skill_file",
    {
      title: "Read skill file",
      description:
        "Read a file under a selected Codex skill directory, for references or scripts named by SKILL.md. Path must be relative to the skill directory. If truncated=true, continue with offset=nextOffset until truncated=false with no nextOffset.",
      inputSchema: {
        name: z.string().describe("Skill name from list_skills or read_skill."),
        path: z.string().describe("Relative path inside the skill directory."),
        offset: z.number().int().positive().optional().describe("1-indexed line number to start reading from."),
        limit: z.number().int().positive().optional().describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema({
        name: z.string(),
        path: z.string(),
        content: z.string(),
        offset: z.number(),
        returnedLines: z.number(),
        totalLines: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ name, path, offset, limit }) => {
      const skill = findCodexSkill(config, name);
      const file = sliceTextLines(readSkillRelativeFile(skill, path), offset, limit);
      const continuation = continuationMeta("read_skill_file", file.nextOffset);
      const endLine = file.returnedLines > 0 ? file.offset + file.returnedLines - 1 : file.offset - 1;
      const result = [
        `Read ${path} from skill ${skill.name}. Rely on it only after reading all chunks.`,
        `lines=${file.offset}-${endLine} of ${file.totalLines}`,
        file.truncated
          ? `truncated=true nextOffset=${file.nextOffset}\n[DevSpace partial read_skill_file:${skill.name}/${path}: call read_skill_file again with offset=${file.nextOffset} and repeat until truncated=false with no nextOffset.]`
          : "truncated=false",
      ].join("\n");

      return budgetToolResponse("read_skill_file", {
        content: [textBlock(result), textBlock(file.text)],
        structuredContent: {
          result: structuredText(result, "read_skill_file.structuredContent.result"),
          name: skill.name,
          path,
          content: structuredText(file.text, "read_skill_file.structuredContent.content"),
          offset: file.offset,
          returnedLines: file.returnedLines,
          totalLines: file.totalLines,
          truncated: file.truncated,
          nextOffset: file.nextOffset,
          continuation,
        },
        _meta: { tool: "read_skill_file", ...(continuation ? { continuation } : {}) },
      });
    },
  );

  registerAppTool(
    server,
    "list_plugins",
    {
      title: "List Codex plugins",
      description:
        "List Codex plugin cache metadata and the skills each plugin contributes. This is metadata-only; plugins are not callable unless DevSpace exposes a matching tool. If truncated=true, call again with nextOffset/offset until truncated=false with no nextOffset.",
      inputSchema: {
        offset: z.number().int().positive().optional().describe("1-indexed catalog item offset."),
        limit: z.number().int().positive().optional().describe("Maximum plugins to return."),
      },
      outputSchema: resultOutputSchema({
        total: z.number(),
        filteredTotal: z.number(),
        offset: z.number(),
        limit: z.number(),
        returnedCount: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
        plugins: z.array(pluginCatalogOutputSchema),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ offset, limit }) => {
      const allPlugins = listPluginCatalog(config);
      const page = catalogPage(allPlugins, normalizeCatalogPageInput({ offset, limit }));
      const continuation = continuationMeta("list_plugins", page.nextOffset);
      const result = pluginCatalogResult(
        page.items,
        catalogContinuationNotice("list_plugins", page, "plugins"),
      );
      return textToolResponse(
        "list_plugins",
        result,
        {
          total: allPlugins.length,
          filteredTotal: page.total,
          offset: page.offset,
          limit: page.limit,
          returnedCount: page.returnedCount,
          truncated: page.truncated,
          nextOffset: page.nextOffset,
          continuation,
          plugins: page.items,
        },
        continuation ? { continuation } : {},
      );
    },
  );

  registerAppTool(
    server,
    "list_mcp_tools",
    {
      title: "List MCP tools",
      description:
        "List DevSpace-callable MCP tools plus metadata-only Codex plugin capabilities. Use this before claiming a plugin or MCP capability exists. If truncated=true, call again with nextOffset/offset until truncated=false with no nextOffset.",
      inputSchema: {
        offset: z.number().int().positive().optional().describe("1-indexed catalog item offset."),
        limit: z.number().int().positive().optional().describe("Maximum tools to return."),
      },
      outputSchema: resultOutputSchema({
        total: z.number(),
        filteredTotal: z.number(),
        offset: z.number(),
        limit: z.number(),
        returnedCount: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
        tools: z.array(mcpToolCatalogOutputSchema),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ offset, limit }) => {
      const allTools = listMcpToolCatalog(config, toolNames);
      const page = catalogPage(allTools, normalizeCatalogPageInput({ offset, limit }));
      const continuation = continuationMeta("list_mcp_tools", page.nextOffset);
      const result = mcpToolCatalogResult(
        page.items,
        catalogContinuationNotice("list_mcp_tools", page, "tools"),
      );
      return textToolResponse(
        "list_mcp_tools",
        result,
        {
          total: allTools.length,
          filteredTotal: page.total,
          offset: page.offset,
          limit: page.limit,
          returnedCount: page.returnedCount,
          truncated: page.truncated,
          nextOffset: page.nextOffset,
          continuation,
          tools: page.items,
        },
        continuation ? { continuation } : {},
      );
    },
  );

  registerAppTool(
    server,
    "list_projects",
    {
      title: "List projects",
      description:
        "List configured project aliases that can be passed directly as open_workspace path. Use this before guessing common absolute paths. If truncated=true, call again with nextOffset/offset and the same query/limit until truncated=false with no nextOffset.",
      inputSchema: {
        query: z.string().optional().describe("Optional search text to filter by alias or root path."),
        offset: z.number().int().positive().optional().describe("1-indexed catalog item offset."),
        limit: z.number().int().positive().optional().describe("Maximum projects to return."),
      },
      outputSchema: resultOutputSchema({
        total: z.number(),
        filteredTotal: z.number(),
        offset: z.number(),
        limit: z.number(),
        returnedCount: z.number(),
        truncated: z.boolean(),
        nextOffset: z.number().optional(),
        continuation: continuationOutputSchema(),
        projects: z.array(projectCatalogOutputSchema),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ query, offset, limit }) => {
      const allProjects = listProjectCatalog(config);
      const filtered = filterProjects(allProjects, query);
      const page = catalogPage(filtered, normalizeCatalogPageInput({ offset, limit }));
      const continuation = continuationMeta("list_projects", page.nextOffset);
      const result = projectCatalogResult(
        page.items,
        page,
        catalogContinuationNotice("list_projects", page, "project aliases"),
      );
      return textToolResponse(
        "list_projects",
        result,
        {
          total: allProjects.length,
          filteredTotal: page.total,
          offset: page.offset,
          limit: page.limit,
          returnedCount: page.returnedCount,
          truncated: page.truncated,
          nextOffset: page.nextOffset,
          continuation,
          projects: page.items.map(publicProjectCatalogProject),
        },
        continuation ? { continuation } : {},
      );
    },
  );
}

function registerMacosCapabilityTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  taskCheckpoints: TaskCheckpointManager,
): void {
  const capabilityReadOnlyAnnotations = { readOnlyHint: true };
  const capabilityMutatingAnnotations = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };
  const capabilityBuildAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  };
  const visualCaptureAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  };

  registerAppTool(
    server,
    "macos_app_detect",
    {
      title: "Detect macOS app",
      description:
        "Detect the macOS app build/install strategy for an open workspace. Read-only; does not build, install, launch, or quit anything.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityReadOnlyAnnotations,
    },
    async ({ workspaceId }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      const detection = await detectMacosAppWorkspace(workspace.root);
      return textToolResponse(
        "macos_app_detect",
        `macOS app detection for ${workspace.root}\n${summarizeDetection(detection)}`,
      );
    },
  );

  registerAppTool(
    server,
    "macos_app_build",
    {
      title: "Build macOS app",
      description:
        "Build a macOS app workspace using the repo-native strategy. Prefers scripts/build-app.sh when present, otherwise SwiftPM. Does not install, launch, click, or visually inspect the app.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        configuration: z.enum(["debug", "release"]).optional().describe("Build configuration."),
        dryRun: z.boolean().optional().describe("When true, only report the command that would run."),
        timeout: z.number().int().positive().optional().describe("Timeout in seconds. Defaults to 300."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityBuildAnnotations,
    },
    async ({ workspaceId, configuration, dryRun, timeout }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "macos_app_build");
      const taskHeartbeat = taskCheckpoints.requireClear(workspace, "macos_app_build", {
        initialCheckpointRequired: true,
      });
      const detection = await detectMacosAppWorkspace(workspace.root);
      let command = "";
      if (detection.scripts.buildApp) {
        command = shellQuote(detection.scripts.buildApp);
      } else if (detection.buildKind === "swiftpm") {
        command = configuration === "release" ? "swift build -c release" : "swift build";
      } else {
        return attachTaskHeartbeatStatus(
          "macos_app_build",
          textToolResponse("macos_app_build", `No supported macOS build strategy found.\n${summarizeDetection(detection)}`),
          taskHeartbeat,
        );
      }

      if (dryRun) {
        return attachTaskHeartbeatStatus(
          "macos_app_build",
          textToolResponse("macos_app_build", `Dry run only. Would run in ${workspace.root}:\n${command}`),
          taskHeartbeat,
        );
      }

      const run = await runCapabilityCommand(command, workspace.root, timeout ?? 300);
      const appPath = lastNonEmptyLine(run.stdout).endsWith(".app") ? lastNonEmptyLine(run.stdout) : "";
      const result = [
        `command=${command}`,
        `exitCode=${run.exitCode}`,
        run.timedOut ? "timedOut=true" : "timedOut=false",
        appPath ? `appPath=${appPath}` : undefined,
        "output:",
        commandOutput(run) || "(no output)",
      ].filter(Boolean).join("\n");
      return attachTaskHeartbeatStatus("macos_app_build", textToolResponse("macos_app_build", result), taskHeartbeat);
    },
  );

  registerAppTool(
    server,
    "macos_app_install",
    {
      title: "Install macOS app",
      description:
        "Install a built macOS .app bundle. Prefers scripts/install-app.sh when present and no appPath is supplied. This mutates local application files but does not drive the UI.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        appPath: z.string().optional().describe("Path to a built .app bundle."),
        installPath: z.string().optional().describe("Destination .app path."),
        replaceRunningProcess: z.boolean().optional().describe("Attempt to quit the matching running app after install."),
        timeout: z.number().int().positive().optional().describe("Timeout in seconds. Defaults to 300."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityMutatingAnnotations,
    },
    async ({ workspaceId, appPath, installPath, replaceRunningProcess, timeout }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "macos_app_install");
      const taskHeartbeat = taskCheckpoints.requireClear(workspace, "macos_app_install", {
        initialCheckpointRequired: true,
      });
      const detection = await detectMacosAppWorkspace(workspace.root);
      let command = "";
      if (!appPath && detection.scripts.installApp) {
        command = shellQuote(detection.scripts.installApp);
      } else if (appPath) {
        const appName = appPath.split("/").pop() || "App.app";
        const destination = installPath || `$HOME/Applications/${appName}`;
        const destinationDir = destination.replace(/\/[^/]+\.app$/, "");
        command = [
          `mkdir -p ${shellQuote(destinationDir)}`,
          `rm -rf ${shellQuote(destination)}`,
          `cp -R ${shellQuote(appPath)} ${shellQuote(destination)}`,
          `printf '%s\\n' ${shellQuote(destination)}`,
        ].join(" && ");
      } else {
        return attachTaskHeartbeatStatus(
          "macos_app_install",
          textToolResponse("macos_app_install", `No install path supplied and no scripts/install-app.sh found.\n${summarizeDetection(detection)}`),
          taskHeartbeat,
        );
      }

      const run = await runCapabilityCommand(command, workspace.root, timeout ?? 300);
      const installedPath = lastNonEmptyLine(run.stdout);
      let quitOutput = "";
      if (replaceRunningProcess && installedPath.endsWith(".app")) {
        const appName = installedPath.split("/").pop()?.replace(/\.app$/, "") || "";
        const quit = await runCapabilityCommand(`osascript -e ${shellQuote(`quit app "${appName}"`)} || true`, workspace.root, 30);
        quitOutput = commandOutput(quit);
      }
      const result = [
        `command=${command}`,
        `exitCode=${run.exitCode}`,
        installedPath ? `installedPath=${installedPath}` : undefined,
        quitOutput ? `quitOutput=${quitOutput}` : undefined,
        "output:",
        commandOutput(run) || "(no output)",
      ].filter(Boolean).join("\n");
      return attachTaskHeartbeatStatus("macos_app_install", textToolResponse("macos_app_install", result), taskHeartbeat);
    },
  );

  registerAppTool(
    server,
    "macos_app_status",
    {
      title: "macOS app status",
      description:
        "Inspect installed/running macOS app bundle and process state. Read-only; does not launch, quit, click, or visually inspect the UI.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        appName: z.string().optional().describe("App name without .app, used for process lookup."),
        installPath: z.string().optional().describe("Installed .app path to inspect."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityReadOnlyAnnotations,
    },
    async ({ workspaceId, appName, installPath }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      const checks: string[] = [];
      if (installPath) {
        checks.push(`if [ -d ${shellQuote(installPath)} ]; then echo 'installed=true'; stat -f 'mtime=%Sm' ${shellQuote(installPath)}; else echo 'installed=false'; fi`);
      }
      if (appName) {
        checks.push(`pgrep -fl ${shellQuote(appName)} || true`);
      }
      if (checks.length === 0) {
        checks.push("echo 'No appName or installPath supplied.'");
      }
      const run = await runCapabilityCommand(checks.join("\n"), workspace.root, 30);
      return textToolResponse("macos_app_status", commandOutput(run) || "(no output)");
    },
  );

  registerAppTool(
    server,
    "macos_app_launch",
    {
      title: "Launch macOS app",
      description:
        "Launch a local macOS app process without clicking, navigating, or visually inspecting the UI. Requires an appPath or appName.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        appPath: z.string().optional().describe("Path to .app bundle to open."),
        appName: z.string().optional().describe("Application name for open -a."),
        waitForProcess: z.boolean().optional().describe("After launch, run a process lookup."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityMutatingAnnotations,
    },
    async ({ workspaceId, appPath, appName, waitForProcess }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      const command = appPath ? `open ${shellQuote(appPath)}` : appName ? `open -a ${shellQuote(appName)}` : "";
      if (!command) {
        return textToolResponse("macos_app_launch", "Supply appPath or appName.");
      }
      const run = await runCapabilityCommand(command, workspace.root, 30);
      let processOutput = "";
      if (waitForProcess) {
        const lookup = appName || (appPath ? appPath.split("/").pop()?.replace(/\.app$/, "") : "") || "";
        const status = await runCapabilityCommand(`pgrep -fl ${shellQuote(lookup)} || true`, workspace.root, 30);
        processOutput = commandOutput(status);
      }
      const result = [
        `command=${command}`,
        `exitCode=${run.exitCode}`,
        processOutput ? `process=${processOutput}` : undefined,
        commandOutput(run) ? `output=${commandOutput(run)}` : undefined,
      ].filter(Boolean).join("\n");
      return textToolResponse("macos_app_launch", result);
    },
  );

  registerAppTool(
    server,
    "macos_app_quit",
    {
      title: "Quit macOS app",
      description:
        "Quit a local macOS app by app name without clicking, navigating, or visually inspecting the UI.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        appName: z.string().describe("App name without .app."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityMutatingAnnotations,
    },
    async ({ workspaceId, appName }) => {
      const workspace = workspaces.getWorkspace(workspaceId);
      const command = `osascript -e ${shellQuote(`quit app "${appName}"`)} || true`;
      const run = await runCapabilityCommand(command, workspace.root, 30);
      return textToolResponse(
        "macos_app_quit",
        [`command=${command}`, `exitCode=${run.exitCode}`, commandOutput(run) || "(no output)"].join("\n"),
      );
    },
  );

  registerAppTool(
    server,
    "macos_window_list",
    {
      title: "List macOS windows",
      description:
        "List visible macOS windows for explicit visual-inspection targeting. Read-only; does not capture screenshots or drive UI.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        ownerName: z.string().optional().describe("Optional app/process owner name filter."),
        titleContains: z.string().optional().describe("Optional window title substring filter."),
        includeOffscreen: z.boolean().optional().describe("Include offscreen windows reported by CoreGraphics."),
        includeLayered: z.boolean().optional().describe("Include non-layer-0 windows such as panels and menus."),
        limit: z.number().int().positive().optional().describe("Maximum matching windows to return."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: capabilityReadOnlyAnnotations,
    },
    async ({ workspaceId, ownerName, titleContains, includeOffscreen, includeLayered, limit }) => {
      workspaces.getWorkspace(workspaceId);
      const windows = await listMacosWindows({ ownerName, titleContains, includeOffscreen, includeLayered, limit });
      const result = windows.length === 0
        ? "No matching visible macOS windows."
        : windows.map(windowLine).join("\n");
      return textToolResponse("macos_window_list", result);
    },
  );

  registerAppTool(
    server,
    "macos_window_capture",
    {
      title: "Capture macOS window",
      description:
        "Capture one visible macOS window by windowId after explicit user request for visual inspection. Writes a PNG under DevSpace local runtime state and returns image content when possible.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        windowId: z.number().int().positive().describe("CoreGraphics window id from macos_window_list."),
        fileName: z.string().optional().describe("Optional output PNG filename."),
        timeout: z.number().int().positive().optional().describe("Timeout in seconds. Defaults to 30."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: visualCaptureAnnotations,
    },
    async ({ workspaceId, windowId, fileName, timeout }) => {
      workspaces.getWorkspace(workspaceId);
      const capture = await captureMacosWindow({
        windowId,
        fileName,
        stateDir: config.stateDir,
        timeoutSeconds: timeout,
      });
      return budgetToolResponse("macos_window_capture", {
        content: capture.content,
        structuredContent: { result: capture.result },
        _meta: { tool: "macos_window_capture", capturePath: capture.capturePath },
      });
    },
  );
}

function registerCodexProcessTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  taskCheckpoints: TaskCheckpointManager,
): void {
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, cmd, tty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const taskHeartbeat = taskCheckpoints.requireClear(workspace, "exec_command", {
        initialCheckpointRequired: false,
      });
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const snapshot = await processSessions.start({
        workspaceId,
        command: cmd,
        cwd,
        tty,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return attachTaskHeartbeatStatus("exec_command", processToolResponse("exec_command", workspaceId, snapshot, {
        command: cmd,
        workingDirectory: workingDirectory ?? ".",
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      }), taskHeartbeat);
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.number().describe("Process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const taskHeartbeat = taskCheckpoints.status(workspace, {
        initialCheckpointRequired: false,
      });
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return attachTaskHeartbeatStatus("write_stdin", processToolResponse("write_stdin", workspaceId, snapshot, {
        sessionId,
        charactersWritten: chars?.length ?? 0,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      }), taskHeartbeat);
    },
  );
}

function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
): McpServer {
  const toolNames = toolNamesFor(config);
  const server = new McpServer(
    {
      name: "devspace",
      title: "DevSpace",
      version: DEVSPACE_MCP_SERVER_VERSION,
      description:
        "Secure local coding workspace for MCP clients. Provides workspace-scoped file, search, edit, write, and shell tools.",
    },
    {
      instructions: serverInstructions(config, toolNames),
    },
  );
  const taskCheckpoints = new TaskCheckpointManager();

  registerAppResource(
    server,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();
      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  registerBoboboxCatalogTools(server, config, toolNames);
  registerMacosCapabilityTools(server, config, workspaces, taskCheckpoints);

  const catalogDescription = projectCatalogDescription(config);

  registerAppTool(
    server,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        [
          "Open a local project directory as a coding workspace. Call this once per project folder or worktree before reading, editing, searching, writing, showing changes, or running commands.",
          catalogDescription,
          "If the user names a local project without a path, pass the project directory name directly; DevSpace resolves that alias inside configured allowed roots. If the caller supplies a guessed path, DevSpace resolves the final segment as a project alias only when that project exists under an allowed root.",
          "Reuse the returned workspaceId for later calls in the same folder; do not call open_workspace again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. For ChatGPT coding/editing/debugging tasks, default to mode=\"worktree\" with baseRef and a clear worktreeName before editing. T3 and other external worktree roots are not valid task workspaces; use them for read-only inspection or reopen the original source project alias in mode=\"worktree\".",
          "Returns a workspaceId, loaded root project instructions, and nested instruction file paths the model should read before working in those directories.",
        ].join(" "),
      inputSchema: {
        path: z
          .string()
          .describe(
            "Project alias from list_projects; a guessed path whose final segment is that project name; an absolute/leading-tilde path to a local project directory inside an allowed root; or an explicitly attached existing trusted task worktree path under worktreeRoot or a trusted Codex task-worktree root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout. Use checkout to work in the actual directory. Use worktree to create an isolated managed Git worktree for parallel work.",
          ),
        baseRef: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
        worktreeName: z
          .string()
          .optional()
          .describe("Optional managed worktree folder name. Only used with mode=\"worktree\"; unsafe characters are replaced."),
      },
      outputSchema: {
        workspaceId: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        sourceRoot: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            baseRef: z.string(),
            baseSha: z.string(),
            dirtySource: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agentsFiles: z.array(workspaceAgentsFileOutputSchema),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema),
        skills: z.array(workspaceSkillOutputSchema),
        skillDiagnostics: z.array(z.unknown()),
        instruction: z.string(),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, baseRef, worktreeName }) => {
      const startedAt = performance.now();
      const { workspace, agentsFiles, availableAgentsFiles } = await workspaces.openWorkspace({ path, mode, baseRef, worktreeName });
      if (config.widgets === "changes") {
        void reviewCheckpoints.initializeWorkspace({
          workspaceId: workspace.id,
          root: workspace.root,
        });
      }
      const visibleSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const loadedAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const availableAgentsFileOutputs = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const instruction = workspaceUseInstruction(config, toolNames, workspace);
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            `Opened workspace ${workspace.id}`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            instruction,
          ].filter(Boolean).join("\n"),
        },
      ];
      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse("open_workspace", {
        content: resultContent,
        _meta: {
          tool: "open_workspace",
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            summary: {
              agentsFiles: loadedAgentsFiles.length,
              availableAgentsFiles: availableAgentsFileOutputs.length,
              skills: visibleSkills.length,
              skillDiagnostics: workspace.skillDiagnostics.length,
            },
          },
        },
        structuredContent: {
          workspaceId: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          sourceRoot: workspace.sourceRoot,
          worktree: workspace.worktree,
          agentsFiles: loadedAgentsFiles,
          availableAgentsFiles: availableAgentsFileOutputs,
          skills: visibleSkills,
          skillDiagnostics: workspace.skillDiagnostics,
          instruction,
        },
      });
    },
  );

  registerAppTool(
    server,
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read a file inside an open workspace. Use this for file inspection instead of shell commands like cat or sed. Call open_workspace first and pass workspaceId.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read that skill's path before proceeding. Skill paths may be outside the workspace; only advertised SKILL.md files and files under already-loaded skill directories are readable."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path to read, relative to the workspace root. May also be an advertised skill path from open_workspace skills."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const readPath = workspaces.resolveReadPath(workspace, input.path);
      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }
      const returnedLines = textSummary(response.content).lines;
      taskCheckpoints.recordRead(
        workspace,
        input.path,
        {
          offset: input.offset ?? 1,
          returnedLines,
          truncated: input.limit !== undefined && returnedLines >= input.limit,
        },
        response,
      );
      workspaces.markReadPathLoaded(workspace, readPath);

      const summary = {
        lines: returnedLines,
        characters: textSummary(response.content).characters,
        offset: input.offset ?? 1,
        limited: input.limit !== undefined,
      };
      const taskHeartbeat = taskCheckpoints.status(workspace);
      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse(toolNames.read, attachTaskHeartbeatStatus(toolNames.read, {
        ...response,
        _meta: {
          tool: toolNames.read,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      }, taskHeartbeat));
    },
  );

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.write,
    {
      title: "Write file",
      description:
        `Create or completely overwrite a file inside an open workspace. Prefer ${toolNames.edit} for targeted changes to existing files. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, toolNames.write);
      workspaces.resolvePath(workspace, input.path);
      taskCheckpoints.requireClear(workspace, toolNames.write, {
        path: input.path,
        initialCheckpointRequired: true,
      });
      const response = await writeFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const patch = newFilePatch(input.path, input.content);
      const stats = countDiffStats(patch);
      const summary = {
        ...stats,
        lines: contentLineCount(input.content),
        characters: input.content.length,
      };
      const taskHeartbeat = taskCheckpoints.recordMutation(workspace, input.path);
      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse(toolNames.write, attachTaskHeartbeatStatus(toolNames.write, {
        ...response,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: response.content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      }, taskHeartbeat));
    },
  );

  registerAppTool(
    server,
    toolNames.edit,
    {
      title: "Edit file",
      description:
        `Edit one file inside an open workspace by replacing exact text blocks. Prefer this over ${toolNames.write} for targeted changes. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and keep oldText as small as possible while still unique. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              newText: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "edit"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, toolNames.edit);
      workspaces.resolvePath(workspace, input.path);
      taskCheckpoints.requireClear(workspace, toolNames.edit, {
        path: input.path,
        initialCheckpointRequired: true,
      });
      const response = await editFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.edit,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );
      const summary = {
        ...stats,
        editCount: input.edits.length,
      };
      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      const taskHeartbeat = taskCheckpoints.recordMutation(workspace, input.path);
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse(toolNames.edit, attachTaskHeartbeatStatus(toolNames.edit, {
        content: editContent,
        _meta: {
          tool: toolNames.edit,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              diff: response.details?.diff,
              patch: response.details?.patch,
            },
          },
        },
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      }, taskHeartbeat));
    },
  );
  }

  if (config.toolMode === "codex") {
    registerAppTool(
      server,
      "apply_patch",
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch inside an open workspace. Supports adding, overwriting, updating, deleting, and moving files. Earlier successful file changes remain if a later patch action fails. Use this for all file modifications. Paths must be relative to the workspace. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          patch: z
            .string()
            .describe("Patch text enclosed by *** Begin Patch and *** End Patch markers."),
        },
        outputSchema: resultOutputSchema({
          taskHeartbeat: taskHeartbeatOutputSchema().optional(),
          additions: z.number(),
          removals: z.number(),
          files: z.array(
            z.object({
              path: z.string(),
              previousPath: z.string().optional(),
              operation: z.enum(["add", "update", "delete", "move"]),
            }),
          ),
        }),
        ...toolWidgetDescriptorMeta(config, "edit"),
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspaceId, patch }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        requireManagedTaskWorkspace(workspace, "apply_patch");
        let taskHeartbeat = taskCheckpoints.requireClear(workspace, "apply_patch", {
          initialCheckpointRequired: true,
        });
        const applied = await applyPatch(workspace.root, patch);
        for (const file of applied.files) {
          taskHeartbeat = taskCheckpoints.recordMutation(workspace, file.path);
        }
        const paths = applied.files.map((file) => file.path).join(", ");
        const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
        const content = [textBlock(result)];
        const displayPath = applied.files.length === 1
          ? applied.files[0]?.path
          : `${applied.files.length} files`;

        logToolCall(config, {
          tool: "apply_patch",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return budgetToolResponse("apply_patch", attachTaskHeartbeatStatus("apply_patch", {
          content,
          _meta: {
            tool: "apply_patch",
            card: {
              workspaceId,
              path: displayPath,
              summary: {
                files: applied.files.length,
                additions: applied.additions,
                removals: applied.removals,
              },
              payload: { patch: applied.patch },
            },
          },
          structuredContent: {
            result,
            additions: applied.additions,
            removals: applied.removals,
            files: applied.files,
          },
        }, taskHeartbeat));
      },
    );
  }

  registerAppTool(
    server,
    "task_checkpoint",
    {
      title: "Task checkpoint",
      description:
        "Reset the task checkpoint heartbeat after rereading the active plan/checkpoint file. Due before first source edit, after every 3 unique source files, after 10 server-side minutes, and before finalization when due. Runtime hard-fails overdue tools only when DEVSPACE_TASK_CHECKPOINT_HARD_GUARDS=1.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        planPath: z
          .string()
          .describe("Workspace-relative active plan/checkpoint file path. It must have been read completely with read after the previous checkpoint or task start."),
        planReadEvidence: z
          .string()
          .min(1)
          .describe("Brief evidence that planPath was reread completely, including truncated=false/no missing ranges."),
        changedFiles: z
          .array(z.string())
          .optional()
          .describe("Workspace-relative files changed since the previous checkpoint."),
        remainingWork: z.string().min(1).describe("Concrete remaining work after this checkpoint."),
        doneCriteriaStatus: z.string().min(1).describe("How the task will be considered done."),
        notEnoughStatus: z.string().min(1).describe("What would still be insufficient or partial."),
        sameOwnerResidue: z.string().min(1).describe("Same-owner residue scan result and whether codeable residue remains."),
        nextAction: z.string().min(1).describe("Exact next tool/action after the checkpoint."),
        confirm: z.literal("TASK_CHECKPOINT").describe("Required exact confirmation token."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, confirm: _confirm, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "task_checkpoint");
      workspaces.resolvePath(workspace, input.planPath);
      const taskHeartbeat = taskCheckpoints.complete(workspace, input);
      const result = ["Task checkpoint accepted.", taskHeartbeatText(taskHeartbeat)].join("\n");

      logToolCall(config, {
        tool: "task_checkpoint",
        workspaceId,
        path: input.planPath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse("task_checkpoint", {
        content: [textBlock(result)],
        _meta: {
          tool: "task_checkpoint",
          taskHeartbeat,
        },
        structuredContent: {
          result,
          taskHeartbeat,
        },
      });
    },
  );

  registerAppTool(
    server,
    "git_status",
    {
      title: "Git status",
      description: "Read Git status for an open workspace. Read-only.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const result = await gitStatus(workspace);
      logToolCall(config, {
        tool: "git_status",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return budgetToolResponse("git_status", {
        content: [textBlock(result)],
        _meta: { tool: "git_status" },
        structuredContent: { result },
      });
    },
  );

  registerAppTool(
    server,
    "git_init_repo",
    {
      title: "Initialize Git repo",
      description:
        "Initialize a Git repo for a managed task worktree only after explicit confirmation. Does not add, commit, push, or create a PR.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        defaultBranch: z.string().optional().describe("Default branch name. Defaults to main."),
        confirm: z.literal("INIT_GIT_REPO").describe("Required exact confirmation token."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, defaultBranch, confirm: _confirm }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "git_init_repo");
      const taskHeartbeat = taskCheckpoints.requireClear(workspace, "git_init_repo", {
        initialCheckpointRequired: true,
      });
      const result = await gitInitRepo(workspace, defaultBranch);
      logToolCall(config, {
        tool: "git_init_repo",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return budgetToolResponse("git_init_repo", attachTaskHeartbeatStatus("git_init_repo", {
        content: [textBlock(result)],
        _meta: { tool: "git_init_repo" },
        structuredContent: { result },
      }, taskHeartbeat));
    },
  );

  registerAppTool(
    server,
    "git_baseline_snapshot",
    {
      title: "Create Git baseline snapshot",
      description:
        "Create a scoped baseline Git commit after explicit confirmation. Stages only supplied paths; never runs git add . and never pushes.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        paths: z.array(z.string()).min(1).describe("Explicit paths to stage for the baseline snapshot."),
        message: z.string().optional().describe("Commit message. Defaults to Baseline snapshot."),
        confirm: z.literal("CREATE_BASELINE_SNAPSHOT").describe("Required exact confirmation token."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, paths, message, confirm: _confirm }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "git_baseline_snapshot");
      taskCheckpoints.requireClear(workspace, "git_baseline_snapshot", {
        initialCheckpointRequired: true,
      });
      for (const path of paths) {
        workspaces.resolvePath(workspace, path);
      }
      const result = await gitBaselineSnapshot(workspace, paths, message);
      const taskHeartbeat = taskCheckpoints.status(workspace);
      logToolCall(config, {
        tool: "git_baseline_snapshot",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return budgetToolResponse("git_baseline_snapshot", attachTaskHeartbeatStatus("git_baseline_snapshot", {
        content: [textBlock(result)],
        _meta: { tool: "git_baseline_snapshot" },
        structuredContent: { result },
      }, taskHeartbeat));
    },
  );

  registerAppTool(
    server,
    "git_sync_default_branch",
    {
      title: "Sync default branch",
      description:
        "Fast-forward a clean source checkout default branch after a PR merge. This is the bounded replacement for checkout-mode git pull; it refuses dirty, diverged, task-worktree, and external-worktree roots.",
      inputSchema: {
        workspaceId: z.string().describe("Checkout workspace identifier returned by open_workspace for the original source repo."),
        remote: z.string().optional().describe("Git remote to fetch from. Defaults to origin."),
        branch: z.string().optional().describe("Branch to sync. Defaults to the current branch; must match the current clean checkout branch and be a protected/default branch."),
        timeout: z.number().int().positive().optional().describe("Timeout in seconds. Defaults to 180."),
        confirm: z.literal("SYNC_DEFAULT_BRANCH").describe("Required exact confirmation token."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, remote, branch, timeout, confirm: _confirm }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const sync = await syncDefaultBranch({
        workspace,
        config,
        remote,
        branch,
        timeoutSeconds: timeout,
      });
      const result = [
        `action=${sync.action}`,
        `workspace=${sync.workspace}`,
        `remote=${sync.remote}`,
        `branch=${sync.branch}`,
        sync.remoteDefault ? `remoteDefault=${sync.remoteDefault}` : "remoteDefault=unknown",
        `before=${sync.before}`,
        `after=${sync.after}`,
        `status:\n${sync.status}`,
      ].join("\n");
      logToolCall(config, {
        tool: "git_sync_default_branch",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return budgetToolResponse("git_sync_default_branch", {
        content: [textBlock(result)],
        _meta: { tool: "git_sync_default_branch" },
        structuredContent: { result },
      });
    },
  );

  registerAppTool(
    server,
    "git_create_pr",
    {
      title: "Create GitHub PR",
      description:
        "Create or update the required ChatGPT task pull request from an open managed worktree without requiring ChatGPT bash. Uses explicit workspace-relative paths for staging, creates/switches to a safe pr/<slug> branch when needed, commits, pushes to origin, and calls gh with argument arrays. Does not merge PRs.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        title: z.string().describe("Pull request title."),
        body: z.string().optional().describe("Pull request body. Multiline Markdown is safe; the tool writes it to a temp body file."),
        base: z.string().optional().describe("Base branch for the PR. Defaults to main."),
        branchName: z.string().optional().describe("Branch to create or use. Must use pr/<slug>; codex/<slug> is rewritten to pr/<slug>. Defaults to pr/<title-slug> when current branch is protected, detached, or starts with codex/."),
        paths: z.array(z.string()).min(1).optional().describe("Explicit workspace-relative paths to stage and commit before pushing. Omit only when the branch already has committed changes and the workspace is clean."),
        commitMessage: z.string().optional().describe("Commit message. Defaults to the PR title when paths are staged."),
        draft: z.boolean().optional().describe("Create a draft PR when true."),
        confirm: z.literal("CREATE_PR").describe("Required exact confirmation token."),
      },
      outputSchema: resultOutputSchema({
        taskHeartbeat: taskHeartbeatOutputSchema().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, confirm: _confirm, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      requireManagedTaskWorkspace(workspace, "git_create_pr");
      const taskHeartbeat = taskCheckpoints.requireClear(workspace, "git_create_pr", {
        initialCheckpointRequired: true,
      });
      for (const path of input.paths ?? []) {
        workspaces.resolvePath(workspace, path);
      }
      const pr = await createPullRequest({ workspace, ...input });
      const result = [
        copyReadyPrBlocks(pr.prUrl, pr.cdCommand),
        "",
        "details:",
        `branch=${pr.branch}`,
        `base=${pr.base}`,
        pr.commitSha ? `commit=${pr.commitSha}` : "commit=none-created",
        pr.stagedPaths ? `stagedPaths:\n${pr.stagedPaths}` : "stagedPaths=none",
        `prAction=${pr.prAction}`,
        `ghUser=${pr.ghUser}`,
        `prJson:\n${pr.prJson}`,
        `status:\n${pr.status}`,
      ].join("\n");
      logToolCall(config, {
        tool: "git_create_pr",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return budgetToolResponse("git_create_pr", attachTaskHeartbeatStatus("git_create_pr", {
        content: [textBlock(result)],
        _meta: { tool: "git_create_pr" },
        structuredContent: { result },
      }, taskHeartbeat));
    },
  );

  if (config.widgets === "changes") {
    registerAppTool(
      server,
      "show_changes",
      {
        title: "Show changes",
        description:
          "Show aggregate file changes in an open workspace since the last shown checkpoint or since the workspace was opened. After you create, edit, or overwrite files, call this once when the related file changes are complete so the user can inspect the combined diff.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          since: z
            .enum(["last_shown", "workspace_open"])
            .optional()
            .describe("Defaults to last_shown. Use workspace_open to compare against the initial open_workspace checkpoint."),
          markReviewed: z
            .boolean()
            .optional()
            .describe("Defaults to true. When true, advances the last shown checkpoint to the current workspace state."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "show_changes"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, since, markReviewed }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const review = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          since: since ?? "last_shown",
          markReviewed: markReviewed ?? true,
        });

        const content = [textBlock(review.result)];
        logToolCall(config, {
          tool: "show_changes",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return budgetToolResponse("show_changes", {
          content,
          _meta: {
            tool: "show_changes",
            card: {
              workspaceId,
              summary: review.summary,
              files: review.files,
              payload: {
                patch: review.patch,
              },
            },
          },
          structuredContent: {
            result: contentText(content),
          },
        });
      },
    );
  }

  if (config.toolMode === "full") {
    registerAppTool(
      server,
      toolNames.grep,
      {
        title: config.toolNaming === "short" ? "Grep" : "Grep files",
        description:
          "Search file contents inside an open workspace. Use this before broad reads when looking for symbols, text, or usage sites. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("Search pattern."),
          path: z
            .string()
            .optional()
            .describe(
              "Optional path or glob scope relative to the workspace root.",
            ),
          include: z.string().optional().describe("Optional include glob."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await grepFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.grep,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.grep,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return budgetToolResponse(toolNames.grep, {
          ...response,
          _meta: {
            tool: toolNames.grep,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        });
      },
    );

    registerAppTool(
      server,
      toolNames.glob,
      {
        title: config.toolNaming === "short" ? "Glob" : "Find files",
        description:
          "Find files by glob pattern inside an open workspace. Use this to discover filenames or narrow file sets before reading. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("File glob pattern."),
          path: z
            .string()
            .optional()
            .describe("Optional path scope relative to the workspace root."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await findFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.glob,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.glob,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return budgetToolResponse(toolNames.glob, {
          ...response,
          _meta: {
            tool: toolNames.glob,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        });
      },
    );

    registerAppTool(
      server,
      toolNames.ls,
      {
        title: config.toolNaming === "short" ? "Ls" : "List directory",
        description:
          "List a directory inside an open workspace. Use this for directory inspection before reading files. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          path: z
            .string()
            .describe(
              "Directory path to list, relative to the workspace root.",
            ),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "directory"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        workspaces.resolvePath(workspace, input.path);
        const response = await listDirectoryTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.ls,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = textSummary(response.content);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return budgetToolResponse(toolNames.ls, {
          ...response,
          _meta: {
            tool: toolNames.ls,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        });
      },
    );
  }

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.shell,
    {
      title: config.toolNaming === "short" ? "Bash" : "Run shell",
      description: config.toolMode !== "full"
        ? `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, search, file discovery, and directory inspection. In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use command-line tools such as grep, rg, find, ls, and tree for those read-only inspection actions. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read} for direct file reads. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`
        : `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        command: z
          .string()
          .describe(
            `Shell command to run. Must not create or modify project files; use ${toolNames.edit} or ${toolNames.write} for file changes.`,
          ),
        workingDirectory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive()
          .max(300)
          .optional()
          .describe("Timeout in seconds. Defaults to 30, max 300."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, workingDirectory, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      const response = await runShellTool(input, {
        cwd,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: input.command,
          commandLength: input.command.length,
        }, response.content, startedAt);
        return response;
      }

      const summary = {
        command: input.command,
        workingDirectory: workingDirectory ?? ".",
        ...textSummary(response.content),
      };
      logToolCall(config, {
        tool: toolNames.shell,
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: input.command,
        commandLength: input.command.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return budgetToolResponse(toolNames.shell, {
        ...response,
        _meta: {
          tool: toolNames.shell,
          card: {
            workspaceId,
            path: workingDirectory,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      });
    },
  );
  }

  if (config.toolMode === "codex") {
    registerCodexProcessTools(server, config, workspaces, processSessions, taskCheckpoints);
  }

  return server;
}

export function createServer(config = loadConfig()): RunningServer {
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new Map<string, Transport>();
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const processSessions = new ProcessSessionManager();

  if (config.logging.trustProxy) {
    app.set("trust proxy", 1);
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    res.locals.requestId = requestId;

    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (!config.logging.assets && path.startsWith("/mcp-app-assets")) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
      });
    });

    next();
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  app.use(
    "/mcp-app-assets",
    express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: "devspace" });
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);

    await new Promise<void>((resolve, reject) => {
      bearerAuth(req, res, (error?: unknown) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (res.headersSent) return;

    if (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl })) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
    });

    try {
      let transport: Transport | undefined;

      if (sessionId) {
        transport = transports.get(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
      } else if (initializeRequest) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) transports.set(newSessionId, transport);
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId) {
            transports.delete(closedSessionId);
            logEvent(config.logging, "info", "mcp_session_closed", {
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        const server = createMcpServer(config, workspaces, reviewCheckpoints, processSessions);
        await server.connect(transport);
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closed = false;
  return {
    app,
    config,
    close: () => {
      if (closed) return;
      closed = true;
      processSessions.shutdown();
      oauthProvider.close();
      workspaceStore.close?.();
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close } = createServer();
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ? "enabled" : "disabled"}`);
  });

  const shutdown = () => {
    httpServer.close(() => {
      close();
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
