import { findNodeCommand } from "../lib/node-matcher.ts";
import type { CommandRule } from "./types.ts";

function defaultNodeDenyReason(tool: string): string {
  return [
    `Direct Node toolchain command (${tool}) blocked by command-guard.`,
    "",
    "Use your project's managed Node runner/build skill instead (version checks and inline `node -e/-p` remain allowed).",
    "You can customize this message or disable the \"node\" rule in ~/.gemini/config/command-guard.json.",
  ].join("\n");
}

/** 拦截直接调用 Node 工具链命令（放行版本查询与 node -e/-p 内联片段）。 */
export const checkNodeRule: CommandRule = (command, config) => {
  if (config.disabledRules.has("node")) return undefined;
  const hit = findNodeCommand(command);
  if (!hit) return undefined;
  const customReason = config.reasons.node;
  const reason = customReason
    ? customReason.replaceAll("{tool}", hit.tool).replaceAll("{command}", command)
    : defaultNodeDenyReason(hit.tool);
  return {
    decision: "deny",
    rule: "node",
    reason,
  };
};
