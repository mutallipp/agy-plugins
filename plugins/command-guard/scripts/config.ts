import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandGuardConfig, CustomReasonOverrides, ExtraCommandRule } from "./rules/types.ts";

function expandHome(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

export function getDefaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGY_COMMAND_GUARD_CONFIG?.trim();
  if (fromEnv) return expandHome(fromEnv);
  return path.join(os.homedir(), ".gemini", "config", "command-guard.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function createEmptyConfig(): CommandGuardConfig {
  return {
    disabledRules: new Set(),
    reasons: {},
    extraRules: [],
  };
}

/** 加载可选的本地 command-guard.json；文件缺失或格式异常时回退默认空配置。 */
export function loadCommandGuardConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): CommandGuardConfig {
  const resolved = configPath ? expandHome(configPath) : getDefaultConfigPath(env);
  if (!existsSync(resolved)) return createEmptyConfig();

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch {
    return createEmptyConfig();
  }
  if (!isRecord(parsed)) return createEmptyConfig();

  const disabledRules = new Set<string>();
  if (Array.isArray(parsed.disabledRules)) {
    for (const item of parsed.disabledRules) {
      if (typeof item === "string" && item.trim()) disabledRules.add(item.trim());
    }
  }

  const reasons: CustomReasonOverrides = {};
  if (isRecord(parsed.reasons)) {
    for (const key of ["maven", "node", "catWrite", "sedInPlace", "homeSearch", "rootSearch"] as const) {
      const value = stringValue(parsed.reasons[key]);
      if (value) reasons[key] = value;
    }
  }

  const extraRules: ExtraCommandRule[] = [];
  if (Array.isArray(parsed.extraRules)) {
    for (const entry of parsed.extraRules) {
      if (!isRecord(entry)) continue;
      const id = stringValue(entry.id);
      const pattern = stringValue(entry.pattern);
      const reason = stringValue(entry.reason);
      const decision = entry.decision === "deny" || entry.decision === "force_ask" ? entry.decision : undefined;
      if (!id || !pattern || !reason || !decision) continue;
      const flags = typeof entry.flags === "string" ? entry.flags : undefined;
      const matchSanitized = typeof entry.matchSanitized === "boolean" ? entry.matchSanitized : true;
      extraRules.push({ id, pattern, flags, decision, reason, matchSanitized });
    }
  }

  return { disabledRules, reasons, extraRules };
}
