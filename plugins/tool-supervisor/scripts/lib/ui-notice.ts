import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type UiStatusKind = "passed" | "issues" | "error";

export interface UiStatusFinding {
  line?: number;
  ruleGroup?: string;
  message: string;
}

export interface UiStatusIssueGroup {
  reviewerName: string;
  model: string;
  summary: string;
  findings: UiStatusFinding[];
}

export interface UiStatusErrorItem {
  reviewerName: string;
  error: string;
}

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
  issues?: UiStatusIssueGroup[];
  errors?: UiStatusErrorItem[];
}

const DEFAULT_QUEUE_DIR = path.join(os.tmpdir(), "agy-tool-supervisor-ui");
const MAX_FILE_AGE_MS = 60 * 60 * 1000;
const MAX_ENTRY_AGE_MS = 10 * 60 * 1000;
const MAX_SUMMARY_RULES = 3;
const MAX_DETAIL_TEXT_CHARS = 240;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidFinding(value: unknown): value is UiStatusFinding {
  if (!isRecord(value)) return false;
  return (
    typeof value.message === "string" &&
    (value.line === undefined || (typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0)) &&
    (value.ruleGroup === undefined || typeof value.ruleGroup === "string")
  );
}

function isValidIssueGroup(value: unknown): value is UiStatusIssueGroup {
  if (!isRecord(value)) return false;
  return (
    typeof value.reviewerName === "string" &&
    typeof value.model === "string" &&
    typeof value.summary === "string" &&
    Array.isArray(value.findings) &&
    value.findings.every(isValidFinding)
  );
}

function isValidErrorItem(value: unknown): value is UiStatusErrorItem {
  if (!isRecord(value)) return false;
  return typeof value.reviewerName === "string" && typeof value.error === "string";
}

function isValidUiStatusEntry(value: unknown): value is UiStatusEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.filePath === "string" &&
    (value.absolutePath === undefined || typeof value.absolutePath === "string") &&
    (value.status === "passed" || value.status === "issues" || value.status === "error") &&
    typeof value.reviewerCount === "number" &&
    typeof value.findingCount === "number" &&
    typeof value.errorCount === "number" &&
    Array.isArray(value.models) &&
    value.models.every((item): item is string => typeof item === "string") &&
    typeof value.durationMs === "number" &&
    typeof value.createdAt === "number" &&
    (value.issues === undefined || (Array.isArray(value.issues) && value.issues.every(isValidIssueGroup))) &&
    (value.errors === undefined || (Array.isArray(value.errors) && value.errors.every(isValidErrorItem)))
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

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function truncateText(text: string, maxChars = MAX_DETAIL_TEXT_CHARS): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function formatDurationSeconds(durationMs: number): string {
  return (Math.max(0, durationMs) / 1000).toFixed(1);
}

function getEntryKeyPath(entry: UiStatusEntry): string {
  return entry.absolutePath ?? entry.filePath;
}

function resolveAbsoluteFileUrl(entry: UiStatusEntry): string | undefined {
  const absPath = entry.absolutePath ?? (path.isAbsolute(entry.filePath) ? entry.filePath : undefined);
  return absPath ? pathToFileURL(absPath).href : undefined;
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

function resolveDisplayLabel(entry: UiStatusEntry, duplicateBasenames: Set<string>): string {
  const rawPath = getEntryKeyPath(entry);
  const base = path.basename(rawPath);
  const parent = path.basename(path.dirname(rawPath));
  return duplicateBasenames.has(base) && parent && parent !== "." ? `${parent}/${base}` : base;
}

function formatFileLink(label: string, fileUrl?: string): string {
  return fileUrl ? `[${label}](${fileUrl})` : `\`${label}\``;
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

function summarizeHitRules(entry: UiStatusEntry): string[] {
  const unique = new Set<string>();
  for (const group of entry.issues ?? []) {
    if (group.findings.length === 0) {
      unique.add(group.reviewerName);
      continue;
    }
    for (const finding of group.findings) {
      unique.add(finding.ruleGroup ?? group.reviewerName);
    }
  }
  return [...unique];
}

function formatRuleSummaryHtml(ruleNames: string[]): string {
  if (ruleNames.length === 0) return "";
  const shown = ruleNames.slice(0, MAX_SUMMARY_RULES).map((name): string => `<code>${escapeHtml(name)}</code>`);
  const suffix = ruleNames.length > MAX_SUMMARY_RULES ? ` 等 ${ruleNames.length} 项` : "";
  return `（${shown.join("、")}${suffix}）`;
}

function formatFindingLine(finding: UiStatusFinding, reviewerName: string, fileUrl?: string): string {
  const linePrefix = finding.line !== undefined
    ? (fileUrl ? `[L${finding.line}](${fileUrl}#L${finding.line}) ` : `\`L${finding.line}\` `)
    : "";
  const groupPrefix = finding.ruleGroup && finding.ruleGroup !== reviewerName
    ? `\`[${finding.ruleGroup}]\` `
    : "";
  return `  - ${linePrefix}${groupPrefix}${truncateText(finding.message)}`;
}

function formatErrorLines(errors: UiStatusErrorItem[] | undefined, fallbackCount: number): string[] {
  if (!errors || errors.length === 0) {
    return fallbackCount > 0 ? [`- ${fallbackCount} 组审查失败，详见临时目录日志 \`agy-tool-supervisor.log\`。`] : [];
  }
  return errors.map((item): string => `- **${item.reviewerName}**：\`${truncateText(item.error)}\``);
}

function formatDetailsBlock(summaryHtml: string, bodyLines: string[]): string {
  return [
    "<details>",
    `<summary>${summaryHtml}</summary>`,
    "",
    ...bodyLines,
    "",
    "</details>",
  ].join("\n");
}

function formatIssueDetailsBody(entry: UiStatusEntry, fileLink: string, fileUrl?: string): string[] {
  const bodyLines: string[] = [`文件：${fileLink}（已反馈给 Agent 修正）`];
  const groups = entry.issues ?? [];
  if (groups.length > 0) {
    bodyLines.push("");
    for (const group of groups) {
      bodyLines.push(`- **${group.reviewerName}**`);
      for (const finding of group.findings) {
        bodyLines.push(formatFindingLine(finding, group.reviewerName, fileUrl));
      }
    }
  }
  const errorLines = formatErrorLines(entry.errors, 0);
  if (errorLines.length > 0) {
    bodyLines.push("", "失败规则组：", ...errorLines);
  }
  return bodyLines;
}

function formatExpandableEntry(entry: UiStatusEntry, duplicateBasenames: Set<string>): string {
  const label = resolveDisplayLabel(entry, duplicateBasenames);
  const escapedLabel = `<code>${escapeHtml(label)}</code>`;
  const fileUrl = resolveAbsoluteFileUrl(entry);
  const fileLink = formatFileLink(label, fileUrl);
  const seconds = formatDurationSeconds(entry.durationMs);
  const modelHtml = entry.models.length > 0 ? ` · <code>${escapeHtml(entry.models.join(", "))}</code>` : "";

  if (entry.status === "issues") {
    const rulesHtml = formatRuleSummaryHtml(summarizeHitRules(entry));
    const summary = `⚠️ <strong>Tool Supervisor</strong> · ${escapedLabel} · <strong>发现 ${entry.findingCount} 条问题</strong>${rulesHtml} · ${entry.reviewerCount} 组${modelHtml} · ${seconds}s`;
    return formatDetailsBlock(summary, formatIssueDetailsBody(entry, fileLink, fileUrl));
  }

  const errorLines = formatErrorLines(entry.errors, entry.errorCount);
  if (entry.status === "error") {
    const summary = `ℹ️ <strong>Tool Supervisor</strong> · ${escapedLabel} · 审查异常已放行（${entry.errorCount}/${entry.reviewerCount} 组失败）· ${seconds}s`;
    return formatDetailsBlock(summary, [`文件：${fileLink}`, "", ...errorLines]);
  }

  const summary = `✅ <strong>Tool Supervisor</strong> · ${escapedLabel} · 通过（${entry.errorCount} 组失败已忽略）· ${entry.reviewerCount} 组${modelHtml} · ${seconds}s`;
  return formatDetailsBlock(summary, [`文件：${fileLink}`, "", ...errorLines]);
}

function formatPassedBlock(entries: UiStatusEntry[], duplicateBasenames: Set<string>): string {
  if (entries.length === 1) {
    const entry = entries[0];
    const label = resolveDisplayLabel(entry, duplicateBasenames);
    const link = formatFileLink(label, resolveAbsoluteFileUrl(entry));
    const modelPart = entry.models.length > 0 ? ` · \`${entry.models.join(", ")}\`` : "";
    const seconds = formatDurationSeconds(entry.durationMs);
    return `> ✅ **Tool Supervisor** · ${link} · 通过 · ${entry.reviewerCount} 组${modelPart} · ${seconds}s`;
  }

  const sharedModel = resolveSharedModel(entries);
  const modelHeader = sharedModel ? ` · \`${sharedModel}\`` : "";
  const rows = entries.map((entry): string => {
    const label = resolveDisplayLabel(entry, duplicateBasenames);
    const link = formatFileLink(label, resolveAbsoluteFileUrl(entry));
    const modelPart = sharedModel === undefined && entry.models.length > 0 ? ` · \`${entry.models.join(", ")}\`` : "";
    const seconds = formatDurationSeconds(entry.durationMs);
    return `> - ✅ ${link} · 通过 · ${entry.reviewerCount} 组${modelPart} · ${seconds}s`;
  });
  return [`> **Tool Supervisor** · 全部通过（${entries.length} 个文件）${modelHeader}`, ...rows].join("\n");
}

/** 将队列记录格式化为紧凑 UI：纯通过维持引用块，有问题/异常渲染可折叠 `<details>` 明细。 */
export function formatUiStatusMarkdown(entries: UiStatusEntry[]): string {
  if (entries.length === 0) return "";
  const duplicateBasenames = collectDisambiguatedBasenames(entries);
  const plainPassed = entries.filter((entry): boolean => entry.status === "passed" && entry.errorCount === 0);
  const expandable = entries.filter((entry): boolean => entry.status !== "passed" || entry.errorCount > 0);

  const blocks: string[] = [];
  if (plainPassed.length > 0) {
    blocks.push(formatPassedBlock(plainPassed, duplicateBasenames));
  }
  for (const entry of expandable) {
    blocks.push(formatExpandableEntry(entry, duplicateBasenames));
  }
  return blocks.join("\n\n");
}
