import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type UiStatusKind = "passed" | "issues" | "error";

export interface UiStatusEntry {
  filePath: string;
  absolutePath?: string;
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
    (record.absolutePath === undefined || typeof record.absolutePath === "string") &&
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

function resolveStatusIcon(status: UiStatusKind): string {
  if (status === "issues") return "⚠️";
  if (status === "error") return "ℹ️";
  return "✅";
}

function getEntryKeyPath(entry: UiStatusEntry): string {
  return entry.absolutePath ?? entry.filePath;
}

function collectDisambiguatedBasenames(entries: UiStatusEntry[]): Set<string> {
  const pathsByBase = new Map<string, Set<string>>();
  for (const entry of entries) {
    const full = getEntryKeyPath(entry);
    const base = path.basename(full);
    const seen = pathsByBase.get(base) ?? new Set<string>();
    seen.add(full);
    pathsByBase.set(base, seen);
  }
  const duplicates = new Set<string>();
  for (const [base, seen] of pathsByBase.entries()) {
    if (seen.size > 1) duplicates.add(base);
  }
  return duplicates;
}

function formatFileLink(entry: UiStatusEntry, duplicateBasenames: Set<string>): string {
  const rawPath = getEntryKeyPath(entry);
  const base = path.basename(rawPath);
  const parent = path.basename(path.dirname(rawPath));
  const label = duplicateBasenames.has(base) && parent && parent !== "."
    ? `${parent}/${base}`
    : base;
  const absPath = entry.absolutePath ?? (path.isAbsolute(entry.filePath) ? entry.filePath : undefined);
  return absPath ? `[${label}](${pathToFileURL(absPath).href})` : `\`${label}\``;
}

function resolveSharedModel(entries: UiStatusEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  let shared: string | undefined;
  for (const entry of entries) {
    if (entry.models.length !== 1) return undefined;
    if (shared === undefined) shared = entry.models[0];
    else if (shared !== entry.models[0]) return undefined;
  }
  return shared;
}

function formatEntryBody(entry: UiStatusEntry, includeModels: boolean): string {
  const seconds = formatDurationSeconds(entry.durationMs);
  const modelPart = includeModels && entry.models.length > 0 ? ` · \`${entry.models.join(", ")}\`` : "";
  if (entry.status === "issues") {
    return `**发现 ${entry.findingCount} 条问题**（已反馈修正） · ${entry.reviewerCount} 组${modelPart} · ${seconds}s`;
  }
  if (entry.status === "error") {
    return `审查异常已放行（${entry.errorCount}/${entry.reviewerCount} 组失败 · 详见日志）`;
  }
  const errSuffix = entry.errorCount > 0 ? ` · ${entry.errorCount} 组失败已忽略` : "";
  return `通过 · ${entry.reviewerCount} 组${modelPart} · ${seconds}s${errSuffix}`;
}

function formatBatchHeader(entries: UiStatusEntry[], sharedModel?: string): string {
  let passedCount = 0;
  let issueCount = 0;
  let errorCount = 0;
  for (const entry of entries) {
    if (entry.status === "issues") issueCount += 1;
    else if (entry.status === "error") errorCount += 1;
    else passedCount += 1;
  }
  const parts: string[] = [];
  if (issueCount === 0 && errorCount === 0) {
    parts.push("全部通过");
  } else {
    if (issueCount > 0) parts.push(`${issueCount} 项发现问题`);
    if (errorCount > 0) parts.push(`${errorCount} 项异常放行`);
    if (passedCount > 0) parts.push(`${passedCount} 项通过`);
  }
  if (sharedModel) parts.push(`\`${sharedModel}\``);
  return parts.join(" · ");
}

/** 将队列记录格式化为紧凑的 Markdown 引用块（单条一行，多条分组列表）。 */
export function formatUiStatusMarkdown(entries: UiStatusEntry[]): string {
  if (entries.length === 0) return "";
  const duplicateBasenames = collectDisambiguatedBasenames(entries);
  if (entries.length === 1) {
    const entry = entries[0];
    const icon = resolveStatusIcon(entry.status);
    const link = formatFileLink(entry, duplicateBasenames);
    return `> ${icon} **Tool Supervisor** · ${link} · ${formatEntryBody(entry, true)}`;
  }

  const sharedModel = resolveSharedModel(entries);
  const header = formatBatchHeader(entries, sharedModel);
  const includeModels = sharedModel === undefined;
  const rows = entries.map((entry): string => {
    const icon = resolveStatusIcon(entry.status);
    const link = formatFileLink(entry, duplicateBasenames);
    return `> - ${icon} ${link} · ${formatEntryBody(entry, includeModels)}`;
  });
  return [`> **Tool Supervisor** · ${header}`, ...rows].join("\n");
}
