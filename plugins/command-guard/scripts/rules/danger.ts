import {
  CAT_WRITE_RULE_LABEL,
  findDangerRule,
  HOME_SEARCH_RULE_LABEL,
  ROOT_SEARCH_RULE_LABEL,
  SED_IN_PLACE_RULE_LABEL,
} from "../lib/danger-utils.ts";
import type { CommandRule } from "./types.ts";

/**
 * 通用危险命令与工具误用检测。
 * - deny：cat 重定向写文件、sed -i 原地修改（/tmp 豁免）、直接搜索 ~ 或 / 根目录
 * - force_ask：chown、dd、mkfs、Fork 炸弹
 */
export const checkDangerRule: CommandRule = (command, config) => {
  if (config.disabledRules.has("danger")) return undefined;
  const matched = findDangerRule(command);
  if (!matched) return undefined;

  if (matched.label === CAT_WRITE_RULE_LABEL) {
    return {
      decision: "deny",
      rule: "danger:cat-write",
      reason: config.reasons.catWrite ?? "禁止使用 Bash 的 cat 重定向写文件。请改用 write_file 新建文件或 edit_file 修改已有文件。",
    };
  }

  if (matched.label === SED_IN_PLACE_RULE_LABEL) {
    return {
      decision: "deny",
      rule: "danger:sed-in-place",
      reason: config.reasons.sedInPlace ?? "禁止使用 sed -i 原地修改文件。请改用 edit_file 工具，更安全且可审查。",
    };
  }

  if (matched.label === HOME_SEARCH_RULE_LABEL) {
    return {
      decision: "deny",
      rule: "danger:home-search",
      reason: config.reasons.homeSearch ?? "禁止直接搜索 ~ 主目录，请指定具体子目录路径（例如 ls ~/project 或 rg foo ~/project/src）。",
    };
  }

  if (matched.label === ROOT_SEARCH_RULE_LABEL) {
    return {
      decision: "deny",
      rule: "danger:root-search",
      reason: config.reasons.rootSearch ?? "禁止从根目录 / 发起全盘搜索，请指定具体子目录路径（例如 find . -name '*.ts'）。",
    };
  }

  return {
    decision: "force_ask",
    rule: `danger:${matched.label}`,
    reason: `检测到高风险操作：${matched.label}。请确认是否允许执行。`,
  };
};
