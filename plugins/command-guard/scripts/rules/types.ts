export type GuardDecision = "allow" | "deny" | "force_ask";

export interface RuleHit {
  decision: "deny" | "force_ask";
  rule: string;
  reason: string;
}

export type CommandRule = (command: string, config: CommandGuardConfig) => RuleHit | undefined;

export interface CustomReasonOverrides {
  maven?: string;
  node?: string;
  catWrite?: string;
  sedInPlace?: string;
  homeSearch?: string;
  rootSearch?: string;
}

export interface ExtraCommandRule {
  id: string;
  pattern: string;
  flags?: string;
  decision: "deny" | "force_ask";
  reason: string;
  /** 默认为 true：对净化后的命令（清空引号/heredoc/注释）做匹配。 */
  matchSanitized?: boolean;
}

export interface CommandGuardConfig {
  disabledRules: Set<string>;
  reasons: CustomReasonOverrides;
  extraRules: ExtraCommandRule[];
}
