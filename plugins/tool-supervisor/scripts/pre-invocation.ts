import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { drainUiStatuses, formatUiStatusMarkdown } from "./lib/ui-notice.ts";

interface PreInvocationInput {
  conversationId?: unknown;
}

export interface PreInvocationOptions {
  uiQueueDir?: string;
}

/**
 * 消费当前会话待展示的 tool-supervisor 审查状态，通过 metadata.user_markdown
 * 仅向用户 UI 渲染，systemMessage 置空避免占上下文 token。
 */
export function handlePreInvocation(
  payload: unknown,
  options: PreInvocationOptions = {},
): Record<string, unknown> {
  try {
    if (!payload || typeof payload !== "object") return {};
    const input = payload as PreInvocationInput;
    const convId = typeof input.conversationId === "string" ? input.conversationId : "default";
    const entries = drainUiStatuses(convId, options.uiQueueDir);
    if (entries.length === 0) return {};

    const markdown = formatUiStatusMarkdown(entries);
    if (!markdown) return {};

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: markdown,
            },
          },
        },
      ],
    };
  } catch {
    return {};
  }
}

function runCli(): void {
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (!raw) {
      process.stdout.write("{}\n");
      return;
    }
    const result = handlePreInvocation(JSON.parse(raw));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

const isMainModule =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runCli();
}
