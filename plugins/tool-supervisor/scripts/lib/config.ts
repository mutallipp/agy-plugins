import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./model-client.ts";

export interface ReviewerConfig {
  name: string;
  enabled: boolean;
  backend: string;
  model?: string;
  rulesFiles: string[];
  filePatterns?: string[];
  excludePatterns?: string[];
}

export interface SupervisorConfig {
  enabled: boolean;
  showUiStatus: boolean;
  timeoutMs: number;
  maxConcurrency: number;
  maxRuleLines: number;
  maxFileContextChars: number;
  defaultModel?: string;
  modelOverride?: string;
  reviewers: ReviewerConfig[];
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENCY = 6;
const DEFAULT_MAX_RULE_LINES = 100;
const DEFAULT_MAX_FILE_CONTEXT_CHARS = 16_000;

export function getDefaultSupervisorConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGY_TOOL_SUPERVISOR_CONFIG?.trim();
  if (fromEnv) return expandHome(fromEnv);
  return path.join(os.homedir(), ".gemini", "config", "tool-supervisor.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim());
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

function normalizeReviewer(value: unknown): ReviewerConfig | undefined {
  if (!isRecord(value)) return undefined;
  const name = nonEmptyString(value.name);
  if (!name) return undefined;

  const rulesFiles = [
    ...(nonEmptyString(value.rulesFile) ? [nonEmptyString(value.rulesFile)!] : []),
    ...stringList(value.rulesFiles),
  ];
  const uniqueRules = [...new Set(rulesFiles)];
  if (uniqueRules.length === 0) return undefined;

  const filePatterns = stringList(value.filePatterns);
  const excludePatterns = stringList(value.excludePatterns);

  return {
    name,
    enabled: value.enabled !== false,
    backend: nonEmptyString(value.backend) ?? "model",
    ...(nonEmptyString(value.model) ? { model: nonEmptyString(value.model) } : {}),
    rulesFiles: uniqueRules,
    ...(filePatterns.length > 0 ? { filePatterns } : {}),
    ...(excludePatterns.length > 0 ? { excludePatterns } : {}),
  };
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  const resolved = expandHome(filePath);
  if (!existsSync(resolved)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(resolved, "utf8"));
  return isRecord(parsed) ? parsed : undefined;
}

function resolveExtendsList(value: unknown): string[] {
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return stringList(value);
}

/**
 * 加载 tool-supervisor 配置，支持通过 extends 继承外部 JSON 的 reviewers 列表。
 * 同名 reviewer 以当前文件为准；非 "model" 后端在执行阶段会被安全跳过。
 */
export function loadSupervisorConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): SupervisorConfig | undefined {
  const resolvedPath = configPath ? expandHome(configPath) : getDefaultSupervisorConfigPath(env);
  const root = readJsonObject(resolvedPath);
  if (!root) return undefined;

  const mergedReviewers = new Map<string, ReviewerConfig>();
  const extendedPaths = resolveExtendsList(root.extends);

  const visited = new Set<string>([path.resolve(resolvedPath)]);
  const ingestReviewers = (rawObj: Record<string, unknown>, baseDir: string): void => {
    for (const ext of resolveExtendsList(rawObj.extends)) {
      const extPath = path.resolve(baseDir, expandHome(ext));
      if (visited.has(extPath)) continue;
      visited.add(extPath);
      const extObj = readJsonObject(extPath);
      if (extObj) ingestReviewers(extObj, path.dirname(extPath));
    }

    if (Array.isArray(rawObj.reviewers)) {
      for (const entry of rawObj.reviewers) {
        const reviewer = normalizeReviewer(entry);
        if (reviewer) mergedReviewers.set(reviewer.name, reviewer);
      }
    }
  };

  for (const ext of extendedPaths) {
    const extPath = path.isAbsolute(expandHome(ext))
      ? path.resolve(expandHome(ext))
      : path.resolve(path.dirname(resolvedPath), expandHome(ext));
    if (visited.has(extPath)) continue;
    visited.add(extPath);
    const extObj = readJsonObject(extPath);
    if (extObj) ingestReviewers(extObj, path.dirname(extPath));
  }

  if (Array.isArray(root.reviewers)) {
    for (const entry of root.reviewers) {
      const reviewer = normalizeReviewer(entry);
      if (reviewer) mergedReviewers.set(reviewer.name, reviewer);
    }
  }

  const defaultModel = nonEmptyString(root.defaultModel);
  const modelOverride = nonEmptyString(root.modelOverride);

  return {
    enabled: root.enabled !== false,
    showUiStatus: root.showUiStatus !== false,
    timeoutMs: positiveInt(root.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxConcurrency: positiveInt(root.maxConcurrency, DEFAULT_MAX_CONCURRENCY),
    maxRuleLines: positiveInt(root.maxRuleLines, DEFAULT_MAX_RULE_LINES),
    maxFileContextChars: positiveInt(root.maxFileContextChars, DEFAULT_MAX_FILE_CONTEXT_CHARS),
    ...(defaultModel ? { defaultModel } : {}),
    ...(modelOverride ? { modelOverride } : {}),
    reviewers: [...mergedReviewers.values()],
  };
}

/** 计算单个 reviewer 最终生效的模型引用。 */
export function resolveReviewerModel(config: SupervisorConfig, reviewer: ReviewerConfig): string | undefined {
  return config.modelOverride ?? reviewer.model ?? config.defaultModel;
}
