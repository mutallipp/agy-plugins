import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadCommandGuardConfig } from "./config.ts";
import { checkDangerRule } from "./rules/danger.ts";
import { checkExtraRules } from "./rules/extra.ts";
import { checkMavenRule } from "./rules/maven.ts";
import { checkNodeRule } from "./rules/node.ts";
import type { CommandGuardConfig, CommandRule, RuleHit } from "./rules/types.ts";

/** 统一规则注册表：所有规则都会被评估，任意 deny 严格优先于 force_ask。 */
export const RULES: CommandRule[] = [
  checkMavenRule,
  checkNodeRule,
  checkDangerRule,
  checkExtraRules,
];

export type GuardOutput =
  | { decision: "allow" }
  | { decision: "deny" | "force_ask"; reason: string };

interface HookInput {
  toolCall?: {
    name?: unknown;
    args?: {
      CommandLine?: unknown;
    };
  };
}

/** 评估单条 shell 命令。 */
export function evaluateCommand(command: string, config?: CommandGuardConfig): GuardOutput {
  const effectiveConfig = config ?? loadCommandGuardConfig();
  const hits: RuleHit[] = [];
  for (const rule of RULES) {
    const hit = rule(command, effectiveConfig);
    if (hit) hits.push(hit);
  }

  const firstDeny = hits.find((hit) => hit.decision === "deny");
  if (firstDeny) {
    return { decision: "deny", reason: firstDeny.reason };
  }

  const firstAsk = hits.find((hit) => hit.decision === "force_ask");
  if (firstAsk) {
    return { decision: "force_ask", reason: firstAsk.reason };
  }

  return { decision: "allow" };
}

/** 评估 Antigravity PreToolUse hook 输入载荷。 */
export function evaluateHookPayload(payload: unknown, config?: CommandGuardConfig): GuardOutput {
  if (!payload || typeof payload !== "object") {
    return { decision: "allow" };
  }
  const input = payload as HookInput;
  if (input.toolCall?.name !== "run_command") {
    return { decision: "allow" };
  }
  const command = input.toolCall?.args?.CommandLine;
  if (typeof command !== "string" || command.length === 0) {
    return { decision: "allow" };
  }
  return evaluateCommand(command, config);
}

function runCli(): void {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8").trim();
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }
  if (!raw) {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }

  try {
    const result = evaluateHookPayload(parsed);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

const isMainModule =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runCli();
}
