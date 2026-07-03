import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ServerConfig } from "./config.js";
import { expandHomePath, isPathInsideRoot } from "./roots.js";
import { formatPathForPrompt, loadWorkspaceSkills } from "./skills.js";

const SKILL_DESCRIPTION_LIMIT = 280;

export interface CodexSkillCatalogEntry {
  name: string;
  rawName: string;
  description: string;
  path: string;
  baseDir: string;
  source: "user" | "system" | "plugin";
  plugin?: string;
  pluginSource?: string;
  pluginVersion?: string;
}

export interface PublicCodexSkill {
  name: string;
  rawName: string;
  description: string;
  path: string;
  source: "user" | "system" | "plugin";
  plugin?: string;
}

export interface PluginCatalogEntry {
  name: string;
  source: string;
  version: string;
  path: string;
  skills: string[];
  skillCount: number;
  availability: string;
}

interface SkillFrontmatter {
  name?: string;
  description?: string;
}

export function globalRulesPath(config: ServerConfig): string {
  return resolve(config.agentDir, "AGENTS.md");
}

export function listCodexSkills(config: ServerConfig): CodexSkillCatalogEntry[] {
  const catalog: CodexSkillCatalogEntry[] = [];
  const workspaceSkills = loadWorkspaceSkills(config, config.agentDir).skills;

  for (const skill of workspaceSkills) {
    if (skill.disableModelInvocation) continue;
    const path = resolve(skill.filePath);
    catalog.push({
      name: skill.name,
      rawName: skill.name,
      description: trimDescription(skill.description ?? ""),
      path,
      baseDir: resolve(skill.baseDir),
      source: isPathInsideRoot(path, resolve(config.agentDir, "skills", ".system")) ? "system" : "user",
    });
  }

  for (const skill of listPluginSkills(config)) {
    catalog.push(skill);
  }

  const byName = new Map<string, CodexSkillCatalogEntry>();
  for (const skill of catalog.sort((left, right) => skillSortKey(left).localeCompare(skillSortKey(right)))) {
    if (!byName.has(skill.name)) byName.set(skill.name, skill);
  }
  return Array.from(byName.values());
}

export function filterSkills(
  skills: CodexSkillCatalogEntry[],
  query: string | undefined,
): CodexSkillCatalogEntry[] {
  const normalizedQuery = query?.trim().toLowerCase();
  return normalizedQuery
    ? skills.filter((skill) => skillMatchesQuery(skill, normalizedQuery))
    : skills;
}

export function skillCatalogResult(
  skills: CodexSkillCatalogEntry[],
  continuationNotice: string,
): string {
  if (skills.length === 0) return "No matching Codex skills found.";
  const lines = skills.map((skill) => {
    const source = skill.plugin ? `plugin:${skill.plugin}` : skill.source;
    return `- ${skill.name} (${source}) - ${skill.description}`;
  });
  return `Codex skills available through DevSpace:\n${lines.join("\n")}${continuationNotice}`;
}

export function publicCodexSkill(skill: CodexSkillCatalogEntry): PublicCodexSkill {
  return {
    name: skill.name,
    rawName: skill.rawName,
    description: skill.description,
    path: formatPathForPrompt(skill.path),
    source: skill.source,
    plugin: skill.plugin,
  };
}

export function findCodexSkill(config: ServerConfig, requestedName: string): CodexSkillCatalogEntry {
  const skills = listCodexSkills(config);
  const exact = skills.find((skill) => skill.name === requestedName);
  if (exact) return exact;

  const rawMatches = skills.filter((skill) => skill.rawName === requestedName);
  if (rawMatches.length === 1) return rawMatches[0];
  if (rawMatches.length > 1) {
    throw new Error(
      `Skill name is ambiguous: ${requestedName}. Use one of: ${rawMatches.map((skill) => skill.name).join(", ")}`,
    );
  }

  throw new Error(`Unknown skill: ${requestedName}. Call list_skills first.`);
}

export function readSkillContent(skill: CodexSkillCatalogEntry): string {
  return readFileSync(resolveSkillPath(skill.path), "utf8");
}

export function readSkillRelativeFile(skill: CodexSkillCatalogEntry, relativePath: string): string {
  if (relativePath.startsWith("/") || relativePath.startsWith("~")) {
    throw new Error("Skill file path must be relative to the skill directory.");
  }

  const baseDir = realpathSync(resolveSkillPath(skill.baseDir ?? dirname(resolveSkillPath(skill.path))));
  const absolutePath = realpathSync(resolve(baseDir, relativePath));
  if (!isPathInsideRoot(absolutePath, baseDir)) {
    throw new Error(`Skill file is outside skill directory: ${relativePath}`);
  }

  return readFileSync(absolutePath, "utf8");
}

export function listPluginCatalog(config: ServerConfig): PluginCatalogEntry[] {
  const pluginSkills = listPluginSkills(config);
  const plugins = new Map<string, PluginCatalogEntry>();

  for (const skill of pluginSkills) {
    if (!skill.plugin || !skill.pluginSource || !skill.pluginVersion) continue;
    const key = `${skill.pluginSource}/${skill.plugin}/${skill.pluginVersion}`;
    const existing = plugins.get(key) ?? {
      name: skill.plugin,
      source: skill.pluginSource,
      version: skill.pluginVersion,
      path: pluginRootFromSkill(skill.path),
      skills: [],
      skillCount: 0,
      availability: "metadata-only in DevSpace unless a matching DevSpace tool explicitly exposes this capability",
    };
    existing.skills.push(skill.name);
    plugins.set(key, existing);
  }

  return Array.from(plugins.values())
    .map((plugin) => {
      const skills = Array.from(new Set(plugin.skills)).sort();
      return {
        ...plugin,
        path: formatPathForPrompt(plugin.path),
        skills,
        skillCount: skills.length,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
}

export function pluginCatalogResult(
  plugins: PluginCatalogEntry[],
  continuationNotice: string,
): string {
  if (plugins.length === 0) return "No Codex plugin cache entries found.";
  const lines = plugins.map(
    (plugin) =>
      `- ${plugin.name}@${plugin.version} (${plugin.source}) - ${plugin.skillCount} skills, ${plugin.availability}`,
  );
  return `Codex plugin metadata available through DevSpace:\n${lines.join("\n")}${continuationNotice}`;
}

function listPluginSkills(config: ServerConfig): CodexSkillCatalogEntry[] {
  const pluginCacheRoot = resolve(config.agentDir, "plugins", "cache");
  const skillFiles = walkSkillFiles(pluginCacheRoot, 10);
  const skills: CodexSkillCatalogEntry[] = [];

  for (const filePath of skillFiles) {
    const pluginInfo = pluginInfoFromSkillPath(filePath, pluginCacheRoot);
    if (!pluginInfo) continue;
    const frontmatter = readSkillFrontmatter(filePath);
    const rawName = frontmatter.name ?? pluginInfo.skillDir;
    skills.push({
      name: `${pluginInfo.plugin}:${rawName}`,
      rawName,
      description: trimDescription(frontmatter.description ?? ""),
      path: resolve(filePath),
      baseDir: dirname(resolve(filePath)),
      source: "plugin",
      plugin: pluginInfo.plugin,
      pluginSource: pluginInfo.source,
      pluginVersion: pluginInfo.version,
    });
  }

  return skills;
}

function walkSkillFiles(root: string, maxDepth: number): string[] {
  const resolvedRoot = resolve(root);
  const files: string[] = [];

  function walk(current: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = resolve(current, entry.name);
      if (entry.isDirectory()) {
        walk(child, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md" && isPathInsideRoot(child, resolvedRoot)) {
        files.push(child);
      }
    }
  }

  walk(resolvedRoot, 0);
  return files.sort();
}

function pluginInfoFromSkillPath(
  filePath: string,
  pluginCacheRoot: string,
): { source: string; plugin: string; version: string; skillDir: string } | undefined {
  const rel = relative(pluginCacheRoot, filePath);
  if (rel.startsWith("..") || rel === ".." || rel.includes(`..${sep}`)) return undefined;
  const parts = rel.split(sep);
  const skillsIndex = parts.indexOf("skills");
  if (skillsIndex < 3 || skillsIndex + 2 >= parts.length) return undefined;
  return {
    source: parts[0] ?? "",
    plugin: parts[1] ?? "",
    version: parts[2] ?? "",
    skillDir: parts[skillsIndex + 1] ?? "",
  };
}

function readSkillFrontmatter(filePath: string): SkillFrontmatter {
  try {
    const content = readFileSync(filePath, "utf8");
    const match = content.match(/^---\n([\s\S]*?)\n---/);
    if (!match) return {};

    const values: SkillFrontmatter = {};
    for (const line of match[1].split("\n")) {
      const fieldMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!fieldMatch) continue;
      const key = fieldMatch[1];
      const value = fieldMatch[2]?.trim() ?? "";
      if (key === "name" || key === "description") {
        values[key] = unquoteYamlString(value);
      }
    }
    return values;
  } catch {
    return {};
  }
}

function unquoteYamlString(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function skillSortKey(skill: CodexSkillCatalogEntry): string {
  const sourceRank = skill.source === "user" ? "0" : skill.source === "system" ? "1" : "2";
  return `${sourceRank}:${skill.name}`;
}

function trimDescription(description: string): string {
  const compact = description.replace(/\s+/g, " ").trim();
  return compact.length > SKILL_DESCRIPTION_LIMIT
    ? `${compact.slice(0, SKILL_DESCRIPTION_LIMIT - 1)}...`
    : compact;
}

function skillMatchesQuery(skill: CodexSkillCatalogEntry, normalizedQuery: string): boolean {
  return [
    skill.name,
    skill.rawName,
    skill.description,
    skill.plugin ?? "",
  ].join("\n").toLowerCase().includes(normalizedQuery);
}

function pluginRootFromSkill(skillPath: string): string {
  const parts = resolveSkillPath(skillPath).split(sep);
  const skillsIndex = parts.lastIndexOf("skills");
  return skillsIndex > 0 ? parts.slice(0, skillsIndex).join(sep) : resolveSkillPath(skillPath);
}

function resolveSkillPath(path: string): string {
  return resolve(expandHomePath(path));
}
