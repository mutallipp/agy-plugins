import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { extractTargetFilePath, saveSnapshot } from "./lib/snapshot.ts";

interface PreToolHookInput {
  conversationId?: unknown;
  cwd?: unknown;
  toolCall?: {
    id?: unknown;
    args?: unknown;
  };
}

/** 仅记录编辑前快照，永远返回 allow，保证 Hook 异常绝不阻断文件写入。 */
export function handlePreToolUse(payload: unknown): { decision: "allow" } {
  try {
    if (!payload || typeof payload !== "object") return { decision: "allow" };
    const input = payload as PreToolHookInput;
    const convId = typeof input.conversationId === "string" ? input.conversationId : "default";
    const toolCallId = typeof input.toolCall?.id === "string" ? input.toolCall.id : "";
    const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
    if (!toolCallId) return { decision: "allow" };

    const targetPath = extractTargetFilePath(input.toolCall?.args, cwd);
    if (!targetPath) return { decision: "allow" };

    saveSnapshot(convId, toolCallId, targetPath);
  } catch {
    // 快照失败也必须放行
  }
  return { decision: "allow" };
}

function runCli(): void {
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (raw) {
      handlePreToolUse(JSON.parse(raw));
    }
  } catch {
    // 始终 fail-open
  }
  process.stdout.write('{"decision":"allow"}\n');
}

const isMainModule =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runCli();
}
