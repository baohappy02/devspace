import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES, DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES, budgetText } from "./response-budget.js";
import type { ToolContent } from "./response-budget.js";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface MacosAppDetection {
  buildKind: "script" | "xcode-workspace" | "xcode-project" | "swiftpm" | "unknown";
  packagePath?: string;
  xcodeProjects: string[];
  xcodeWorkspaces: string[];
  scripts: {
    buildApp?: string;
    installApp?: string;
  };
  appBundles: string[];
  recommendedBuild: string;
}

export interface MacosWindow {
  order: number;
  windowId: number;
  ownerName: string;
  title: string;
  layer: number;
  alpha: number;
  bounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface WindowListOptions {
  ownerName?: string;
  titleContains?: string;
  includeOffscreen?: boolean;
  includeLayered?: boolean;
  limit?: number;
}

export interface WindowCaptureResult {
  result: string;
  content: ToolContent[];
  capturePath: string;
}

export function shellQuote(value: string | number): string {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] ?? "" : "";
}

export async function runCapabilityCommand(
  command: string,
  cwd: string,
  timeoutSeconds = 120,
): Promise<CommandResult> {
  return await new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, Math.max(1, timeoutSeconds) * 1000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

export function commandOutput(result: CommandResult): string {
  const output = [result.stdout, result.stderr]
    .filter((part) => part && part.trim().length > 0)
    .join("\n")
    .trim();
  return budgetText(output, DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES, "commandOutput").text;
}

export async function detectMacosAppWorkspace(root: string): Promise<MacosAppDetection> {
  const packagePath = join(root, "Package.swift");
  const scriptsDir = join(root, "scripts");
  const buildScript = join(scriptsDir, "build-app.sh");
  const installScript = join(scriptsDir, "install-app.sh");
  const entries = readdirSync(root, { withFileTypes: true });
  const xcodeProjects = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcodeproj")).map((entry) => entry.name);
  const xcodeWorkspaces = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcworkspace")).map((entry) => entry.name);
  const hasPackage = existsSync(packagePath);
  const hasBuildScript = existsSync(buildScript);
  const hasInstallScript = existsSync(installScript);
  let buildKind: MacosAppDetection["buildKind"] = "unknown";

  if (hasBuildScript) {
    buildKind = "script";
  } else if (xcodeWorkspaces.length > 0) {
    buildKind = "xcode-workspace";
  } else if (xcodeProjects.length > 0) {
    buildKind = "xcode-project";
  } else if (hasPackage) {
    buildKind = "swiftpm";
  }

  const buildDir = join(root, "build");
  const appBundles = existsSync(buildDir)
    ? readdirSync(buildDir).filter((name) => name.endsWith(".app")).map((name) => join(buildDir, name))
    : [];

  return {
    buildKind,
    packagePath: hasPackage ? packagePath : undefined,
    xcodeProjects,
    xcodeWorkspaces,
    scripts: {
      buildApp: hasBuildScript ? buildScript : undefined,
      installApp: hasInstallScript ? installScript : undefined,
    },
    appBundles,
    recommendedBuild: hasBuildScript
      ? "scripts/build-app.sh"
      : hasPackage
        ? "swift build"
        : xcodeWorkspaces.length > 0
          ? "xcodebuild -workspace"
          : xcodeProjects.length > 0
            ? "xcodebuild -project"
            : "none",
  };
}

export function summarizeDetection(detection: MacosAppDetection): string {
  return [
    `buildKind=${detection.buildKind}`,
    `recommendedBuild=${detection.recommendedBuild}`,
    detection.packagePath ? `packagePath=${detection.packagePath}` : undefined,
    detection.xcodeWorkspaces.length ? `xcodeWorkspaces=${detection.xcodeWorkspaces.join(",")}` : undefined,
    detection.xcodeProjects.length ? `xcodeProjects=${detection.xcodeProjects.join(",")}` : undefined,
    detection.scripts.buildApp ? `buildScript=${detection.scripts.buildApp}` : undefined,
    detection.scripts.installApp ? `installScript=${detection.scripts.installApp}` : undefined,
    detection.appBundles.length ? `appBundles=${detection.appBundles.join(",")}` : undefined,
  ].filter(Boolean).join("\n");
}

export async function listMacosWindows(options: WindowListOptions = {}): Promise<MacosWindow[]> {
  const run = await runCapabilityCommand(windowListCommand(Boolean(options.includeOffscreen)), process.cwd(), 45);
  if (run.exitCode !== 0) {
    throw new Error(`window list failed: ${commandOutput(run) || `exitCode=${run.exitCode}`}`);
  }

  let windows: MacosWindow[] = [];
  try {
    windows = JSON.parse(run.stdout || "[]") as MacosWindow[];
  } catch (error) {
    throw new Error(`window list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}\n${commandOutput(run)}`);
  }

  const ownerName = visualString(options.ownerName);
  const titleContains = visualString(options.titleContains);
  const maxResults = Math.max(1, Math.min(Number(options.limit ?? 40), 200));
  return windows
    .filter((window) => window.layer === 0 || Boolean(options.includeLayered))
    .filter((window) => visualMatches(window.ownerName, ownerName))
    .filter((window) => visualMatches(window.title, titleContains))
    .slice(0, maxResults);
}

export function windowLine(window: MacosWindow): string {
  const title = window.title ? ` title="${window.title}"` : "";
  const bounds = window.bounds
    ? ` bounds=${[window.bounds.x, window.bounds.y, window.bounds.width, window.bounds.height].join(",")}`
    : "";
  return `windowId=${window.windowId} owner="${window.ownerName}"${title}${bounds} layer=${window.layer}`;
}

export async function captureMacosWindow(input: {
  windowId: number;
  stateDir: string;
  fileName?: string;
  timeoutSeconds?: number;
}): Promise<WindowCaptureResult> {
  const id = Number(input.windowId);
  if (!Number.isInteger(id) || id <= 0) {
    const result = `Invalid windowId: ${input.windowId}`;
    return { result, content: [{ type: "text", text: result }], capturePath: "" };
  }

  const captureRoot = join(input.stateDir, "captures");
  mkdirSync(captureRoot, { recursive: true });
  const safeName = visualString(input.fileName)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/\.png$/i, "");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outputName = `${safeName || `macos-window-${id}-${stamp}`}.png`;
  const outputPath = join(captureRoot, outputName);
  const capture = captureCommand(id, outputPath);
  const run = await runCapabilityCommand(capture.command, process.cwd(), input.timeoutSeconds ?? 45);

  if (run.exitCode !== 0 || !existsSync(outputPath)) {
    const output = commandOutput(run);
    const result = [
      `capturePath=${outputPath}`,
      `windowId=${id}`,
      `captureBackend=${capture.backend}`,
      `exitCode=${run.exitCode}`,
      run.timedOut ? "timedOut=true" : "timedOut=false",
      "output:",
      output || "(no output)",
      capturePermissionHint(output, capture.backend),
    ].filter(Boolean).join("\n");
    return { result, content: [{ type: "text", text: result }], capturePath: outputPath };
  }

  const size = statSync(outputPath).size;
  const result = [
    `capturePath=${outputPath}`,
    `windowId=${id}`,
    `bytes=${size}`,
    `exitCode=${run.exitCode}`,
    `captureBackend=${capture.backend}`,
    `inlineImageMaxBytes=${DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES}`,
    size <= DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES ? "inlineImage=included" : "inlineImage=omitted-response-budget",
  ].join("\n");
  const content: ToolContent[] = [{ type: "text", text: result }];
  if (size <= DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES) {
    content.push({ type: "image", data: readFileSync(outputPath).toString("base64"), mimeType: "image/png" });
  }

  return { result, content, capturePath: outputPath };
}

function captureCommand(windowId: number, outputPath: string): { backend: string; command: string } {
  const helper = process.env.DEVSPACE_CAPTURE_HELPER || "/Users/macbook/Applications/DevSpace Control.app/Contents/MacOS/DevSpaceControl";
  if (helper && existsSync(helper)) {
    return {
      backend: "DevSpaceControl-helper",
      command: `${shellQuote(helper)} --devspace-capture-window ${windowId} ${shellQuote(outputPath)}`,
    };
  }

  return {
    backend: "screencapture-window",
    command: `/usr/sbin/screencapture -x -o -l${windowId} ${shellQuote(outputPath)}`,
  };
}

function capturePermissionHint(output: string, backend: string): string {
  if (!looksLikeCapturePermissionFailure(output) && !/screenRecording=needed/i.test(output)) return "";
  const subject = backend === "DevSpaceControl-helper" ? "DevSpace Control.app" : process.execPath;
  const fix = backend === "DevSpaceControl-helper"
    ? "Open DevSpace Control, click Setup Capture, approve Screen Recording / Screen & System Audio Recording, then retry macos_window_capture."
    : "Grant Screen Recording / Screen & System Audio Recording permission to the Node/DevSpace process shown by macOS, then restart DevSpace and retry macos_window_capture.";
  return [
    "diagnosis=macOS Screen Recording permission is missing or unavailable for the capture helper.",
    `permissionSubject=${subject}`,
    `fix=${fix}`,
    "settings=System Settings > Privacy & Security > Screen & System Audio Recording",
    "note=This cannot be bypassed by the MCP tool; macOS TCC requires user approval.",
  ].join("\n");
}

function looksLikeCapturePermissionFailure(output: string): boolean {
  return /could not create image from (window|display)/i.test(output);
}

function visualString(value: unknown): string {
  return String(value ?? "").trim();
}

function visualMatches(value: unknown, needle: string): boolean {
  if (!needle) return true;
  return visualString(value).toLowerCase().includes(needle.toLowerCase());
}

function windowListCommand(includeOffscreen: boolean): string {
  const swiftSource = String.raw`import Foundation
import CoreGraphics

func stringValue(_ value: Any?) -> String {
    if let value = value as? String { return value }
    return ""
}

func doubleValue(_ value: Any?) -> Double {
    if let value = value as? NSNumber { return value.doubleValue }
    if let value = value as? Double { return value }
    if let value = value as? Int { return Double(value) }
    return 0
}

let includeOffscreen = ProcessInfo.processInfo.environment["DEVSPACE_INCLUDE_OFFSCREEN"] == "1"
let options: CGWindowListOption = includeOffscreen ? [.optionAll] : [.optionOnScreenOnly, .excludeDesktopElements]
let rawList = (CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]) ?? []
var windows: [[String: Any]] = []

for (index, item) in rawList.enumerated() {
    let ownerName = stringValue(item[kCGWindowOwnerName as String])
    let title = stringValue(item[kCGWindowName as String])
    let layer = Int(doubleValue(item[kCGWindowLayer as String]))
    let alpha = doubleValue(item[kCGWindowAlpha as String])
    let windowId = Int(doubleValue(item[kCGWindowNumber as String]))
    let boundsRaw = item[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let x = doubleValue(boundsRaw["X"])
    let y = doubleValue(boundsRaw["Y"])
    let width = doubleValue(boundsRaw["Width"])
    let height = doubleValue(boundsRaw["Height"])

    if windowId <= 0 || ownerName.isEmpty || alpha <= 0 || width <= 1 || height <= 1 {
        continue
    }

    windows.append([
        "order": index,
        "windowId": windowId,
        "ownerName": ownerName,
        "title": title,
        "layer": layer,
        "alpha": alpha,
        "bounds": ["x": x, "y": y, "width": width, "height": height]
    ])
}

let data = try JSONSerialization.data(withJSONObject: windows, options: [])
FileHandle.standardOutput.write(data)
`;

  return [
    "tmp=$(mktemp -t devspace-window-list.XXXXXX.swift)",
    `cat > "$tmp" <<'SWIFT'\n${swiftSource}\nSWIFT`,
    `DEVSPACE_INCLUDE_OFFSCREEN=${includeOffscreen ? "1" : "0"} /usr/bin/swift "$tmp"`,
    "status=$?",
    "rm -f \"$tmp\"",
    "exit $status",
  ].join("\n");
}
