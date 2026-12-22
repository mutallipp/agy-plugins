import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FileSnapshot {
  existed: boolean;
  content?: string;
  targetPath: string;
  createdAt: number;
}

const SNAPSHOT_ROOT = path.join(os.tmpdir(), "agy-tool-supervisor-snapshots");
const MAX_SNAPSHOT_AGE_MS = 60 * 60 * 1000;

function sanitizeKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "default";
}

function getSnapshotFilePath(conversationId: string, toolCallId: string): string {
  return path.join(SNAPSHOT_ROOT, sanitizeKey(conversationId), `${sanitizeKey(toolCallId)}.json`);
}

/** 从工具参数中提取目标文件路径（兼容 edit_file/write_file/replace_file_content 等字段名）。 */
export function extractTargetFilePath(args: unknown, cwd?: string): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const raw = record.Path ?? record.TargetFile ?? record.file_path ?? record.path;
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const trimmed = raw.trim();
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd ?? process.cwd(), trimmed);
}

/** 清理超过 1 小时的过期快照。 */
export function cleanupOldSnapshots(now = Date.now()): void {
  if (!existsSync(SNAPSHOT_ROOT)) return;
  try {
    for (const convEntry of readdirSync(SNAPSHOT_ROOT)) {
      const convDir = path.join(SNAPSHOT_ROOT, convEntry);
      try {
        if (!statSync(convDir).isDirectory()) continue;
        for (const fileEntry of readdirSync(convDir)) {
          const full = path.join(convDir, fileEntry);
          try {
            if (now - statSync(full).mtimeMs > MAX_SNAPSHOT_AGE_MS) {
              rmSync(full, { force: true });
            }
          } catch {
            // 忽略并发删除
          }
        }
        if (readdirSync(convDir).length === 0) {
          rmSync(convDir, { recursive: true, force: true });
        }
      } catch {
        // 忽略单个目录错误
      }
    }
  } catch {
    // 忽略清理异常
  }
}

/** 在 PreToolUse 阶段保存文件修改前快照。 */
export function saveSnapshot(conversationId: string, toolCallId: string, targetPath: string): void {
  cleanupOldSnapshots();
  const existed = existsSync(targetPath);
  const content = existed ? readFileSync(targetPath, "utf8") : undefined;
  const snapshot: FileSnapshot = {
    existed,
    ...(content !== undefined ? { content } : {}),
    targetPath,
    createdAt: Date.now(),
  };
  const snapFile = getSnapshotFilePath(conversationId, toolCallId);
  mkdirSync(path.dirname(snapFile), { recursive: true });
  writeFileSync(snapFile, JSON.stringify(snapshot), "utf8");
}

/** 在 PostToolUse 阶段读取并删除快照。 */
export function takeSnapshot(conversationId: string, toolCallId: string): FileSnapshot | undefined {
  const snapFile = getSnapshotFilePath(conversationId, toolCallId);
  if (!existsSync(snapFile)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(snapFile, "utf8")) as FileSnapshot;
    return parsed && typeof parsed.targetPath === "string" ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      rmSync(snapFile, { force: true });
    } catch {
      // 忽略删除错误
    }
  }
}
