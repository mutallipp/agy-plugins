import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ReviewerConfig } from "./config.ts";
import { expandHome } from "./model-client.ts";

export interface RuleFrontmatter {
  name?: string;
  enabled: boolean;
  filePatterns: string[];
  excludePatterns: string[];
}

export interface LoadedRuleFile {
  filePath: string;
  frontmatter: RuleFrontmatter;
  content: string;
}

export interface MatchedReviewerRules {
  reviewer: ReviewerConfig;
  rules: LoadedRuleFile[];
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 零依赖解析 Markdown 顶部 YAML frontmatter（仅提取审查所需字段）。 */
export function parseRuleFrontmatter(raw: string): { frontmatter: RuleFrontmatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  const frontmatter: RuleFrontmatter = {
    enabled: true,
    filePatterns: [],
    excludePatterns: [],
  };
  if (!match) {
    return { frontmatter, body: raw.trim() };
  }

  const lines = match[1].split(/\r?\n/);
  let currentListKey: "filePatterns" | "excludePatterns" | undefined;

  for (const line of lines) {
    const listItemMatch = /^\s*-\s+(.+)$/.exec(line);
    if (listItemMatch && currentListKey) {
      frontmatter[currentListKey].push(unquoteYaml(listItemMatch[1]));
      continue;
    }

    const kvMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) {
      if (line.trim().length > 0 && !line.startsWith(" ")) currentListKey = undefined;
      continue;
    }

    const key = kvMatch[1];
    const value = kvMatch[2].trim();
    if (key === "filePatterns" || key === "excludePatterns") {
      currentListKey = key;
      if (value.startsWith("[") && value.endsWith("]")) {
        const inlineItems = value
          .slice(1, -1)
          .split(",")
          .map((item) => unquoteYaml(item))
          .filter(Boolean);
        frontmatter[key].push(...inlineItems);
        currentListKey = undefined;
      }
      continue;
    }

    currentListKey = undefined;
    if (key === "name" && value) {
      frontmatter.name = unquoteYaml(value);
    } else if (key === "enabled") {
      frontmatter.enabled = value.toLowerCase() !== "false";
    }
  }

  return { frontmatter, body: raw.slice(match[0].length).trim() };
}

/** 将简易 glob（**、*、?）转换为正则。 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  let source = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  source += "$";
  return new RegExp(source);
}

export function matchesAnyGlob(targetPath: string, patterns: string[], cwd?: string): boolean {
  if (patterns.length === 0) return false;
  const normalizedAbs = path.resolve(targetPath).replace(/\\/g, "/");
  const candidates = [normalizedAbs];
  if (cwd) {
    const rel = path.relative(path.resolve(cwd), path.resolve(targetPath)).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..")) {
      candidates.push(rel);
      candidates.push(`./${rel}`);
    }
  }

  return patterns.some((pattern) => {
    const re = globToRegExp(pattern);
    return candidates.some((candidate) => re.test(candidate));
  });
}

function truncateLines(text: string, maxLines: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  return `${lines.slice(0, maxLines).join("\n")}\n... (truncated to ${maxLines} lines)`;
}

function pathMatchesPatterns(
  filePath: string,
  includePatterns: string[],
  excludePatterns: string[],
  cwd?: string,
): boolean {
  if (excludePatterns.length > 0 && matchesAnyGlob(filePath, excludePatterns, cwd)) {
    return false;
  }
  if (includePatterns.length === 0) return true;
  return matchesAnyGlob(filePath, includePatterns, cwd);
}

/** 为指定文件路径筛选命中的 reviewer 及其规则内容。 */
export function resolveMatchedReviewers(options: {
  reviewers: ReviewerConfig[];
  targetFilePath: string;
  cwd?: string;
  maxRuleLines: number;
}): MatchedReviewerRules[] {
  const { reviewers, targetFilePath, cwd, maxRuleLines } = options;
  const matched: MatchedReviewerRules[] = [];

  for (const reviewer of reviewers) {
    if (!reviewer.enabled || reviewer.backend !== "model") continue;

    // 若 reviewer 级别配了过滤，先做快筛
    if (reviewer.excludePatterns?.length && matchesAnyGlob(targetFilePath, reviewer.excludePatterns, cwd)) {
      continue;
    }
    if (reviewer.filePatterns?.length && !matchesAnyGlob(targetFilePath, reviewer.filePatterns, cwd)) {
      continue;
    }

    const loadedRules: LoadedRuleFile[] = [];
    for (const rawRulePath of reviewer.rulesFiles) {
      const expanded = expandHome(rawRulePath);
      const resolvedRulePath = path.isAbsolute(expanded)
        ? expanded
        : path.resolve(cwd ?? process.cwd(), expanded);
      if (!existsSync(resolvedRulePath)) continue;

      let rawContent = "";
      try {
        rawContent = readFileSync(resolvedRulePath, "utf8");
      } catch {
        continue;
      }

      const { frontmatter, body } = parseRuleFrontmatter(rawContent);
      if (!frontmatter.enabled || !body) continue;
      if (!pathMatchesPatterns(targetFilePath, frontmatter.filePatterns, frontmatter.excludePatterns, cwd)) {
        continue;
      }

      loadedRules.push({
        filePath: resolvedRulePath,
        frontmatter,
        content: truncateLines(body, maxRuleLines),
      });
    }

    if (loadedRules.length > 0) {
      matched.push({ reviewer, rules: loadedRules });
    }
  }

  return matched;
}
