import { appendFileSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadSupervisorConfig, resolveReviewerModel, type SupervisorConfig } from "./lib/config.ts";
import { buildCurrentFileContext, buildUnifiedDiff } from "./lib/diff.ts";
import { callModel, loadModelsConfig, type AgyModelsConfig } from "./lib/model-client.ts";
import { buildReviewPrompt, parseReviewResponse, type ReviewFinding } from "./lib/prompt.ts";
import { resolveMatchedReviewers } from "./lib/rules.ts";
import { extractTargetFilePath, takeSnapshot } from "./lib/snapshot.ts";
import { enqueueUiStatus } from "./lib/ui-notice.ts";

interface PostToolHookInput {
  conversationId?: unknown;
  cwd?: unknown;
  error?: unknown;
  result?: unknown;
  toolResult?: unknown;
  toolCall?: {
    id?: unknown;
    name?: unknown;
    args?: unknown;
  };
}

interface ReviewerFailure {
  reviewerName: string;
  error: string;
}

interface ReviewerFindings {
  reviewerName: string;
  model: string;
  summary: string;
  findings: ReviewFinding[];
}

export interface PostToolDeps {
  supervisorConfig?: SupervisorConfig;
  modelsConfig?: AgyModelsConfig;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  disableLog?: boolean;
  uiQueueDir?: string;
}

const LOG_PATH = path.join(os.tmpdir(), "agy-tool-supervisor.log");

function appendLog(message: string, disabled?: boolean): void {
  if (disabled) return;
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // 日志写入失败不影响主流程
  }
}

/** 限制并发数量执行异步任务。 */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex;
        nextIndex += 1;
        results[current] = await worker(items[current]);
      }
    }),
  );

  return results;
}

function formatOriginalResult(payload: PostToolHookInput, targetPath: string): string {
  const raw = payload.result ?? payload.toolResult;
  if (typeof raw === "string") return raw;
  if (raw !== undefined && raw !== null) {
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return `File updated: ${targetPath}`;
}

function formatFindingsBlock(filePath: string, issues: ReviewerFindings[]): string {
  const lines: string[] = [
    `[tool-supervisor] 发现以下规则问题（${filePath}），请立即检查并修正：`,
  ];
  for (const item of issues) {
    lines.push(`- ${item.reviewerName} (${item.model}): ${item.summary}`);
    for (const finding of item.findings) {
      const loc = finding.line !== undefined ? `L${finding.line}` : "-";
      const group = finding.ruleGroup ? `[${finding.ruleGroup}] ` : "";
      lines.push(`  * ${loc}: ${group}${finding.message}`);
    }
  }
  return lines.join("\n");
}

/**
 * PostToolUse 入口：对比编辑前后快照、并发调用模型审查、通过 overwriteResult 回传问题。
 * 任何异常或未配置均 fail-open 返回 {}。
 */
export async function handlePostToolUse(
  payload: unknown,
  deps: PostToolDeps = {},
): Promise<{ overwriteResult?: string }> {
  if (!payload || typeof payload !== "object") return {};
  const input = payload as PostToolHookInput;

  const convId = typeof input.conversationId === "string" ? input.conversationId : "default";
  const toolCallId = typeof input.toolCall?.id === "string" ? input.toolCall.id : "";
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  const toolName = typeof input.toolCall?.name === "string" ? input.toolCall.name : "edit_file";

  // 先取出并清理快照，避免后续提前返回导致临时文件泄漏
  const snapshot = toolCallId ? takeSnapshot(convId, toolCallId) : undefined;

  if (input.error) return {};

  const targetPath = snapshot?.targetPath ?? extractTargetFilePath(input.toolCall?.args, cwd);
  if (!targetPath || !existsSync(targetPath)) return {};

  const env = deps.env ?? process.env;
  let supervisorConfig = deps.supervisorConfig;
  if (!supervisorConfig) {
    try {
      supervisorConfig = loadSupervisorConfig(undefined, env);
    } catch (error) {
      appendLog(`config load failed: ${error instanceof Error ? error.message : String(error)}`, deps.disableLog);
      return {};
    }
  }
  if (!supervisorConfig || !supervisorConfig.enabled || supervisorConfig.reviewers.length === 0) {
    return {};
  }

  let afterContent: string;
  try {
    afterContent = readFileSync(targetPath, "utf8");
  } catch {
    return {};
  }

  const beforeContent = snapshot ? (snapshot.existed ? snapshot.content : undefined) : undefined;
  const diff = buildUnifiedDiff(
    cwd && targetPath.startsWith(path.resolve(cwd)) ? path.relative(path.resolve(cwd), targetPath) : targetPath,
    beforeContent,
    afterContent,
  );
  if (!diff) return {};

  const matchedReviewers = resolveMatchedReviewers({
    reviewers: supervisorConfig.reviewers,
    targetFilePath: targetPath,
    cwd,
    maxRuleLines: supervisorConfig.maxRuleLines,
  });
  if (matchedReviewers.length === 0) return {};

  let modelsConfig = deps.modelsConfig;
  if (!modelsConfig) {
    try {
      modelsConfig = loadModelsConfig(undefined, env);
    } catch (error) {
      appendLog(`models config load failed: ${error instanceof Error ? error.message : String(error)}`, deps.disableLog);
      return {};
    }
  }

  const currentFileContext = buildCurrentFileContext(beforeContent, afterContent, supervisorConfig.maxFileContextChars);
  const displayPath = cwd && targetPath.startsWith(path.resolve(cwd))
    ? path.relative(path.resolve(cwd), targetPath)
    : targetPath;

  const startedAt = performance.now();
  const usedModels = new Set<string>();
  const outcomes = await runWithConcurrency(
    matchedReviewers,
    supervisorConfig.maxConcurrency,
    async (entry): Promise<ReviewerFindings | ReviewerFailure | undefined> => {
      const model = resolveReviewerModel(supervisorConfig, entry.reviewer) ?? modelsConfig.defaultModel;
      if (!model) {
        return { reviewerName: entry.reviewer.name, error: "no model configured" };
      }
      usedModels.add(model);
      try {
        const prompt = buildReviewPrompt({
          reviewerName: entry.reviewer.name,
          toolName,
          filePath: displayPath,
          diff,
          currentFileContext,
          rules: entry.rules,
        });
        const response = await callModel({
          model,
          prompt,
          timeoutMs: supervisorConfig.timeoutMs,
          config: modelsConfig,
          env,
          fetchImpl: deps.fetchImpl,
        });
        const parsed = parseReviewResponse(response.text);
        if (parsed.passed || parsed.findings.length === 0) return undefined;
        return {
          reviewerName: entry.reviewer.name,
          model,
          summary: parsed.summary,
          findings: parsed.findings,
        };
      } catch (error) {
        return {
          reviewerName: entry.reviewer.name,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  const issues: ReviewerFindings[] = [];
  const failures: ReviewerFailure[] = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if ("error" in outcome) {
      failures.push(outcome);
      appendLog(`reviewer ${outcome.reviewerName} failed: ${outcome.error}`, deps.disableLog);
      continue;
    }
    issues.push(outcome);
  }

  const hasIssues = issues.length > 0;
  const hasFailures = failures.length > 0;
  const findingCount = issues.reduce((sum, item) => sum + item.findings.length, 0);
  if (supervisorConfig.showUiStatus) {
    const base = {
      filePath: displayPath,
      absolutePath: targetPath,
      reviewerCount: matchedReviewers.length,
      findingCount,
      errorCount: failures.length,
      models: [...usedModels],
      durationMs: Math.round(performance.now() - startedAt),
      createdAt: Date.now(),
    };
    const entry = hasIssues
      ? { ...base, status: "issues" as const, issues, ...(hasFailures ? { errors: failures } : {}) }
      : failures.length === matchedReviewers.length
        ? { ...base, status: "error" as const, errors: failures }
        : { ...base, status: "passed" as const, ...(hasFailures ? { errors: failures } : {}) };
    enqueueUiStatus(convId, entry, deps.uiQueueDir);
  }

  if (!hasIssues) return {};

  const original = formatOriginalResult(input, targetPath);
  const feedback = formatFindingsBlock(displayPath, issues);
  return {
    overwriteResult: `${original}\n\n${feedback}`,
  };
}

async function runCli(): Promise<void> {
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (!raw) {
      process.stdout.write("{}\n");
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    const result = await handlePostToolUse(parsed);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    appendLog(`unhandled post-tool error: ${error instanceof Error ? error.message : String(error)}`);
    process.stdout.write("{}\n");
  }
}

const isMainModule =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  void runCli();
}
