import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type UiStatusKind = "passed" | "issues" | "error";

export interface UiStatusEntry {
  filePath: string;
  status: UiStatusKind;
  reviewerCount: number;
  findingCount: number;
  errorCount: number;
  models: string[];
  durationMs: number;
  createdAt: number;
}

const DEFAULT_QUEUE_DIR = path.join(os.tmpdir(), "agy-tool-supervisor-ui");
const MAX_FILE_AGE_MS = 60 * 60 * 1000;
const MAX_ENTRY_AGE_MS = 10 * 60 * 1000;

function sanitizeKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "default";
}

function getQueueFilePath(conversationId: string, queueDir = DEFAULT_QUEUE_DIR): string {
  return path.join(queueDir, `${sanitizeKey(conversationId)}.jsonl`);
}

function cleanupOldQueueFiles(queueDir: string, now: number): void {
  if (!existsSync(queueDir)) return;
  try {
    for (const entry of readdirSync(queueDir)) {
      const fullPath = path.join(queueDir, entry);
      try {
        if (now - statSync(fullPath).mtimeMs > MAX_FILE_AGE_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // 忽略并发删除
      }
    }
  } catch {
    // 忽略清理异常
  }
}

/** 将一条审查 UI 状态写入会话队列（NDJSON），失败静默忽略。 */
export function enqueueUiStatus(
  conversationId: string,
  entry: UiStatusEntry,
  queueDir = DEFAULT_QUEUE_DIR,
): void {
  try {
    cleanupOldQueueFiles(queueDir, entry.createdAt);
    mkdirSync(queueDir, { recursive: true });
    appendFileSync(getQueueFilePath(conversationId, queueDir), `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // UI 提示写入失败绝不影响主流程
  }
}

function isValidUiStatusEntry(value: unknown): value is UiStatusEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.filePath === "string" &&
    (record.status === "passed" || record.status === "issues" || record.status === "error") &&
    typeof record.reviewerCount === "number" &&
    typeof record.findingCount === "number" &&
    typeof record.errorCount === "number" &&
    Array.isArray(record.models) &&
    record.models.every((item): item is string => typeof item === "string") &&
    typeof record.durationMs === "number" &&
    typeof record.createdAt === "number"
  );
}

function claimQueueFile(queueFile: string, claimFile: string): string | null {
  try {
    renameSync(queueFile, claimFile);
    return readFileSync(claimFile, "utf8");
  } catch {
    return null;
  } finally {
    try {
      rmSync(claimFile, { force: true });
    } catch {
      // 忽略删除异常
    }
  }
}

function parseValidEntries(raw: string, now: number): UiStatusEntry[] {
  const entries: UiStatusEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidUiStatusEntry(parsed) && now - parsed.createdAt <= MAX_ENTRY_AGE_MS) {
        entries.push(parsed);
      }
    } catch {
      // 跳过损坏行
    }
  }
  return entries;
}

/** 原子读取并清空会话 UI 状态队列，过滤超过 10 分钟的过期记录。 */
export function drainUiStatuses(
  conversationId: string,
  queueDir = DEFAULT_QUEUE_DIR,
  now = Date.now(),
): UiStatusEntry[] {
  const queueFile = getQueueFilePath(conversationId, queueDir);
  if (!existsSync(queueFile)) return [];
  const raw = claimQueueFile(queueFile, `${queueFile}.drain-${process.pid}-${now}`);
  return raw === null ? [] : parseValidEntries(raw, now);
}

function formatDurationSeconds(durationMs: number): string {
  return (Math.max(0, durationMs) / 1000).toFixed(1);
}

/** 将队列记录格式化为简洁的内联 Markdown 状态行。 */
export function formatUiStatusMarkdown(entries: UiStatusEntry[]): string {
  return entries
    .map((entry): string => {
      const modelsLabel = entry.models.length > 0 ? entry.models.join(", ") : "unknown";
      const seconds = formatDurationSeconds(entry.durationMs);
      if (entry.status === "issues") {
        return `⚠️ \`tool-supervisor\`：\`${entry.filePath}\` 发现 ${entry.findingCount} 条规则问题（${entry.reviewerCount} 个规则组，${modelsLabel}，${seconds}s，已反馈给 Agent 修正）`;
      }
      if (entry.status === "error") {
        return `ℹ️ \`tool-supervisor\`：\`${entry.filePath}\` 审查异常已放行（${entry.errorCount}/${entry.reviewerCount} 组失败，详见日志）`;
      }
      const errSuffix = entry.errorCount > 0 ? `，${entry.errorCount} 组失败已忽略` : "";
      return `✅ \`tool-supervisor\`：\`${entry.filePath}\` 通过（${entry.reviewerCount} 个规则组，${modelsLabel}，${seconds}s${errSuffix}）`;
    })
    .join("\n");
}
