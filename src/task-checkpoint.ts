import { isAbsolute, relative, resolve } from "node:path";

export const DEVSPACE_TASK_CHECKPOINT_MAX_SOURCE_FILES = 3;
export const DEVSPACE_TASK_CHECKPOINT_MAX_MINUTES = 10;
export const DEVSPACE_TASK_CHECKPOINT_MAX_MS =
  DEVSPACE_TASK_CHECKPOINT_MAX_MINUTES * 60 * 1000;

export type TaskCheckpointDueReason =
  | "before_first_source_edit"
  | "edited_source_files"
  | "elapsed_minutes";

export interface TaskCheckpointWorkspace {
  root: string;
}

export interface TaskHeartbeatStatus {
  workspaceRoot: string;
  checkpointCount: number;
  maxSourceFiles: number;
  editedSourceFileCount: number;
  editedSourcePaths: string[];
  maxMinutes: number;
  elapsedMinutes: number;
  due: boolean;
  hardGuards: boolean;
  dueReasons: TaskCheckpointDueReason[];
  lastCheckpointAt?: string;
  nextCheckpointDueAt?: string;
  planPath?: string;
  instruction: string;
}

export interface TaskCheckpointInput {
  planPath: string;
  planReadEvidence: string;
  changedFiles?: string[];
  remainingWork: string;
  doneCriteriaStatus: string;
  notEnoughStatus: string;
  sameOwnerResidue: string;
  nextAction: string;
}

export interface TaskReadChunk {
  offset?: number;
  returnedLines?: number;
  totalLines?: number;
  truncated?: boolean;
  nextOffset?: number;
}

interface ReadRange {
  start: number;
  end: number;
}

interface ReadCoverage {
  ranges: ReadRange[];
  totalLines?: number;
}

interface TaskCheckpointState {
  workspaceRoot: string;
  startedAtMs: number;
  lastCheckpointAtMs: number;
  checkpointCount: number;
  lastPlanPath: string;
  lastCheckpointSummary: string;
  editedSourcePathsSinceCheckpoint: Set<string>;
  readCoverageByPath: Map<string, ReadCoverage>;
  fullReadAtByPath: Map<string, number>;
}

export interface TaskCheckpointManagerOptions {
  hardGuards?: boolean;
  now?: () => number;
}

interface ToolResponseLike {
  content?: Array<{ type: string; text?: string } | Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export class TaskCheckpointManager {
  private readonly states = new Map<string, TaskCheckpointState>();
  private readonly hardGuards: boolean;
  private readonly now: () => number;

  constructor(options: TaskCheckpointManagerOptions = {}) {
    this.hardGuards =
      options.hardGuards ?? process.env.DEVSPACE_TASK_CHECKPOINT_HARD_GUARDS === "1";
    this.now = options.now ?? (() => Date.now());
  }

  status(
    workspace: TaskCheckpointWorkspace,
    options: { now?: number; initialCheckpointRequired?: boolean } = {},
  ): TaskHeartbeatStatus {
    const state = this.state(workspace);
    const now = options.now ?? this.now();
    const initialCheckpointRequired = options.initialCheckpointRequired !== false;
    const basisMs = state.lastCheckpointAtMs || state.startedAtMs;
    const elapsedMs = Math.max(0, now - basisMs);
    const dueReasons: TaskCheckpointDueReason[] = [];

    if (initialCheckpointRequired && !state.lastCheckpointAtMs) {
      dueReasons.push("before_first_source_edit");
    }
    if (
      state.editedSourcePathsSinceCheckpoint.size >=
      DEVSPACE_TASK_CHECKPOINT_MAX_SOURCE_FILES
    ) {
      dueReasons.push("edited_source_files");
    }
    if (elapsedMs >= DEVSPACE_TASK_CHECKPOINT_MAX_MS) {
      dueReasons.push("elapsed_minutes");
    }

    const status: TaskHeartbeatStatus = {
      workspaceRoot: state.workspaceRoot,
      checkpointCount: state.checkpointCount,
      maxSourceFiles: DEVSPACE_TASK_CHECKPOINT_MAX_SOURCE_FILES,
      editedSourceFileCount: state.editedSourcePathsSinceCheckpoint.size,
      editedSourcePaths: Array.from(state.editedSourcePathsSinceCheckpoint).sort(),
      maxMinutes: DEVSPACE_TASK_CHECKPOINT_MAX_MINUTES,
      elapsedMinutes: Math.round((elapsedMs / 60000) * 100) / 100,
      due: dueReasons.length > 0,
      hardGuards: this.hardGuards,
      dueReasons,
      lastCheckpointAt: state.lastCheckpointAtMs
        ? new Date(state.lastCheckpointAtMs).toISOString()
        : undefined,
      nextCheckpointDueAt: state.lastCheckpointAtMs
        ? new Date(state.lastCheckpointAtMs + DEVSPACE_TASK_CHECKPOINT_MAX_MS).toISOString()
        : undefined,
      planPath: state.lastPlanPath || undefined,
      instruction: "",
    };
    status.instruction = taskHeartbeatInstruction(status);
    return status;
  }

  requireClear(
    workspace: TaskCheckpointWorkspace,
    action: string,
    options: {
      path?: string;
      now?: number;
      initialCheckpointRequired?: boolean;
    } = {},
  ): TaskHeartbeatStatus {
    if (options.path && isTaskCheckpointExemptPath(options.path)) {
      return this.status(workspace, {
        now: options.now,
        initialCheckpointRequired: false,
      });
    }

    const status = this.status(workspace, options);
    if (status.due && this.hardGuards) {
      throw new Error(
        `Task checkpoint heartbeat required before ${action}. ` +
          `reasons=${status.dueReasons.join(",")} ` +
          `editedSourceFiles=${status.editedSourceFileCount}/${status.maxSourceFiles} ` +
          `elapsedMinutes=${status.elapsedMinutes}/${status.maxMinutes}. ` +
          status.instruction,
      );
    }
    return status;
  }

  recordRead(
    workspace: TaskCheckpointWorkspace,
    inputPath: string,
    readChunk: TaskReadChunk = {},
    response?: ToolResponseLike,
  ): void {
    const state = this.state(workspace);
    const relativePath = workspaceRelativePath(workspace, inputPath);
    if (!relativePath) return;

    const now = this.now();
    const coverage = state.readCoverageByPath.get(relativePath) ?? {
      ranges: [],
      totalLines: undefined,
    };
    const start = Math.max(Number(readChunk.offset ?? 1), 1);
    const returnedLines = Math.max(
      Number(readChunk.returnedLines ?? responseContentLineCount(response) ?? 0),
      0,
    );

    if (returnedLines > 0) {
      coverage.ranges.push({ start, end: start + returnedLines - 1 });
      coverage.ranges = mergeRanges(coverage.ranges);
    }
    if (Number.isFinite(readChunk.totalLines)) {
      coverage.totalLines = readChunk.totalLines;
    }
    if (
      !readChunk.truncated &&
      !readChunk.nextOffset &&
      !Number.isFinite(coverage.totalLines)
    ) {
      coverage.totalLines = returnedLines > 0 ? start + returnedLines - 1 : 0;
    }

    state.readCoverageByPath.set(relativePath, coverage);
    if (coverageComplete(coverage)) {
      state.fullReadAtByPath.set(relativePath, now);
    }
  }

  recordMutation(
    workspace: TaskCheckpointWorkspace,
    inputPath: string,
  ): TaskHeartbeatStatus {
    const state = this.state(workspace);
    const relativePath = normalizeTaskCheckpointPath(inputPath);
    if (relativePath && !isTaskCheckpointExemptPath(relativePath)) {
      state.editedSourcePathsSinceCheckpoint.add(relativePath);
    }
    return this.status(workspace);
  }

  complete(
    workspace: TaskCheckpointWorkspace,
    input: TaskCheckpointInput,
  ): TaskHeartbeatStatus {
    const state = this.state(workspace);
    const planPath = workspaceRelativePath(workspace, input.planPath);
    const fullReadAt = state.fullReadAtByPath.get(planPath) ?? 0;
    const requiredAfter = state.lastCheckpointAtMs || state.startedAtMs;

    if (fullReadAt < requiredAfter) {
      throw new Error(
        "task_checkpoint requires planPath to be fully reread after the previous checkpoint/task start. " +
          `planPath=${planPath} ` +
          `fullReadAt=${fullReadAt ? new Date(fullReadAt).toISOString() : "none"} ` +
          `requiredAfter=${new Date(requiredAfter).toISOString()}`,
      );
    }

    const now = this.now();
    state.lastCheckpointAtMs = now;
    state.checkpointCount += 1;
    state.lastPlanPath = planPath;
    state.lastCheckpointSummary = [
      `planReadEvidence=${input.planReadEvidence}`,
      `changedFiles=${(input.changedFiles ?? []).join(",")}`,
      `remainingWork=${input.remainingWork}`,
      `doneCriteriaStatus=${input.doneCriteriaStatus}`,
      `notEnoughStatus=${input.notEnoughStatus}`,
      `sameOwnerResidue=${input.sameOwnerResidue}`,
      `nextAction=${input.nextAction}`,
    ]
      .join("\n")
      .slice(0, 4000);
    state.readCoverageByPath = new Map();
    state.fullReadAtByPath = new Map();
    state.editedSourcePathsSinceCheckpoint = new Set();
    return this.status(workspace, { now });
  }

  private state(workspace: TaskCheckpointWorkspace): TaskCheckpointState {
    const key = resolve(workspace.root || "");
    let state = this.states.get(key);
    if (!state) {
      const now = this.now();
      state = {
        workspaceRoot: key,
        startedAtMs: now,
        lastCheckpointAtMs: 0,
        checkpointCount: 0,
        lastPlanPath: "",
        lastCheckpointSummary: "",
        editedSourcePathsSinceCheckpoint: new Set(),
        readCoverageByPath: new Map(),
        fullReadAtByPath: new Map(),
      };
      this.states.set(key, state);
    }
    return state;
  }
}

export function normalizeTaskCheckpointPath(value: string): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

export function isTaskCheckpointExemptPath(inputPath: string): boolean {
  const normalized = normalizeTaskCheckpointPath(inputPath);
  const lower = normalized.toLowerCase();
  const basename = lower.split("/").filter(Boolean).pop() ?? "";
  if (!normalized || normalized === ".") return false;
  if (
    lower.startsWith("brainstorm/") ||
    lower.startsWith(".agent/") ||
    lower.startsWith("plans/") ||
    lower.startsWith("planning/") ||
    lower.startsWith("docs/plans/")
  ) {
    return true;
  }
  if (
    basename.endsWith(".md") &&
    (basename.includes("checkpoint") ||
      basename.includes("plan") ||
      basename.includes("execplan"))
  ) {
    return true;
  }
  return [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "pubspec.lock",
  ].includes(basename);
}

export function taskHeartbeatText(status: TaskHeartbeatStatus): string {
  return [
    "Task checkpoint heartbeat:",
    `status=${status.due ? "due" : "clear"}`,
    `editedSourceFiles=${status.editedSourceFileCount}/${status.maxSourceFiles}`,
    `elapsedMinutes=${status.elapsedMinutes}/${status.maxMinutes}`,
    status.dueReasons.length > 0
      ? `dueReasons=${status.dueReasons.join(",")}`
      : undefined,
    status.lastCheckpointAt
      ? `lastCheckpointAt=${status.lastCheckpointAt}`
      : "lastCheckpointAt=none",
    status.planPath ? `planPath=${status.planPath}` : undefined,
    status.instruction,
  ]
    .filter(Boolean)
    .join("\n");
}

export function attachTaskHeartbeatStatus<T extends ToolResponseLike>(
  tool: string,
  response: T,
  status: TaskHeartbeatStatus,
): T {
  const heartbeatContent = [
    ...(response.content ?? []),
    { type: "text", text: taskHeartbeatText(status) },
  ];

  return {
    ...response,
    content: heartbeatContent,
    structuredContent: {
      ...(response.structuredContent ?? {}),
      taskHeartbeat: status,
    },
    _meta: {
      ...(response._meta ?? {}),
      tool,
      taskHeartbeat: status,
    },
  };
}

function taskHeartbeatInstruction(status: TaskHeartbeatStatus): string {
  if (status.due) {
    const plan = status.planPath || "<active-plan-or-checkpoint-file>";
    const mode = status.hardGuards
      ? "Task checkpoint required before the next mutation/finalization."
      : "Task checkpoint due before the next mutation/finalization; default runtime keeps tools callable because some ChatGPT hosts list task_checkpoint before exposing it as a direct action.";
    return (
      `${mode} Read ${plan} completely with read until truncated=false/no missing ranges, ` +
      "then call task_checkpoint confirm=TASK_CHECKPOINT with planPath, planReadEvidence, " +
      "changedFiles, remainingWork, doneCriteriaStatus, notEnoughStatus, sameOwnerResidue, and nextAction. " +
      "If task_checkpoint is not exposed as a direct action, continue the task, keep taskHeartbeat status visible, " +
      "and report checkpoint-direct-tool unavailable instead of treating edit/write/PR as blocked."
    );
  }
  return (
    "Task checkpoint clear. Continue until 3 unique source files are edited or " +
    "10 server-side minutes elapse, then reread the plan and call task_checkpoint again."
  );
}

function workspaceRelativePath(
  workspace: TaskCheckpointWorkspace,
  inputPath: string,
): string {
  const workspaceRoot = resolve(workspace.root);
  const candidate = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(workspaceRoot, inputPath);
  const relationship = relative(workspaceRoot, candidate);
  if (
    relationship.startsWith("..") ||
    relationship === ".." ||
    isAbsolute(relationship)
  ) {
    return "";
  }
  return normalizeTaskCheckpointPath(relationship || ".");
}

function mergeRanges(ranges: ReadRange[]): ReadRange[] {
  const sorted = ranges
    .filter(
      (range) =>
        Number.isFinite(range.start) &&
        Number.isFinite(range.end) &&
        range.end >= range.start,
    )
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: ReadRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (!last || range.start > last.end + 1) {
      merged.push({ ...range });
      continue;
    }
    last.end = Math.max(last.end, range.end);
  }
  return merged;
}

function coverageComplete(coverage: ReadCoverage): boolean {
  if (coverage.totalLines === 0) return true;
  if (!Number.isFinite(coverage.totalLines) || (coverage.totalLines ?? 0) < 1) {
    return false;
  }

  let coveredUntil = 0;
  for (const range of mergeRanges(coverage.ranges)) {
    if (range.start > coveredUntil + 1) return false;
    coveredUntil = Math.max(coveredUntil, range.end);
    if (coveredUntil >= (coverage.totalLines ?? 0)) return true;
  }
  return false;
}

function responseContentLineCount(response?: ToolResponseLike): number {
  const text = (response?.content ?? [])
    .filter((item): item is { type: string; text: string } =>
      item.type === "text" && typeof item.text === "string",
    )
    .map((item) => item.text)
    .join("\n");
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}
