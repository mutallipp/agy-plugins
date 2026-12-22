import { sanitizeCommand } from "../lib/danger-utils.ts";
import type { CommandRule, RuleHit } from "./types.ts";

/** 执行用户本地 command-guard.json 中配置的 extraRules 正则规则。 */
export const checkExtraRules: CommandRule = (command, config) => {
  if (config.extraRules.length === 0) return undefined;
  let sanitized: string | undefined;
  let firstAsk: RuleHit | undefined;

  for (const extra of config.extraRules) {
    if (config.disabledRules.has(extra.id)) continue;
    let regex: RegExp;
    try {
      regex = new RegExp(extra.pattern, extra.flags);
    } catch {
      continue;
    }

    const target = extra.matchSanitized === false
      ? command
      : (sanitized ??= sanitizeCommand(command));
    if (!regex.test(target)) continue;

    const hit: RuleHit = {
      decision: extra.decision,
      rule: `extra:${extra.id}`,
      reason: extra.reason,
    };
    if (hit.decision === "deny") return hit;
    if (!firstAsk) firstAsk = hit;
  }

  return firstAsk;
};
