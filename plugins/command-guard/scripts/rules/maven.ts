import { sanitizeCommand } from "../lib/danger-utils.ts";
import type { CommandRule } from "./types.ts";

const MAVEN_CMDS = new Set(["mvn", "mvndebug", "mvnw", "mvnd", "maven"]);
const ALLOWED_VERSION_FLAGS = new Set(["-v", "-version", "--version"]);

const CONTROL_PREFIX_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "}",
  "time",
  "exec",
  "nohup",
  "builtin",
  "command",
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const WRAPPER_VALUE_OPTIONS: Record<string, Set<string>> = {
  sudo: new Set([
    "-u", "--user",
    "-g", "--group",
    "-h", "--host",
    "-p", "--prompt",
    "-r", "--role",
    "-t", "--type",
    "-T", "--command-timeout",
    "-C", "--close-from",
    "-D", "--chdir",
    "-R", "--chroot",
  ]),
  env: new Set([
    "-u", "--unset",
    "-C", "--chdir",
    "-S", "--split-string",
    "-P",
    "-a", "--argv0",
  ]),
  time: new Set(["-o", "--output", "-f", "--format"]),
};

const DEFAULT_MAVEN_DENY_REASON = [
  "Direct Maven command blocked by command-guard.",
  "",
  "Running mvn directly floods context with build/test logs and may pick the wrong JDK.",
  "Use your project's managed Maven build wrapper/skill instead (or disable the \"maven\" rule in ~/.gemini/config/command-guard.json).",
].join("\n");

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | undefined;

  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function findClosingBacktick(text: string, openIndex: number): number {
  for (let i = openIndex + 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "`") return i;
  }
  return text.length;
}

function parseSanitizedCommands(sanitized: string): { statements: string[][]; nested: string[] } {
  const statements: string[][] = [];
  const nested: string[] = [];
  let currentTokens: string[] = [];
  let currentWord = "";

  const flushWord = (): void => {
    if (currentWord.length > 0) {
      currentTokens.push(currentWord);
      currentWord = "";
    }
  };

  const flushStatement = (): void => {
    flushWord();
    if (currentTokens.length > 0) {
      statements.push(currentTokens);
      currentTokens = [];
    }
  };

  let index = 0;
  let quote: "'" | '"' | undefined;

  while (index < sanitized.length) {
    const ch = sanitized[index];

    if (quote === "'") {
      currentWord += ch;
      if (ch === "'") quote = undefined;
      index += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && index + 1 < sanitized.length) {
        currentWord += sanitized.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (ch === "$" && sanitized[index + 1] === "(") {
        const closeIdx = findMatchingParen(sanitized, index + 1);
        nested.push(sanitized.slice(index + 2, closeIdx));
        currentWord += sanitized.slice(index, closeIdx + 1);
        index = closeIdx + 1;
        continue;
      }
      if (ch === "`") {
        const closeIdx = findClosingBacktick(sanitized, index);
        nested.push(sanitized.slice(index + 1, closeIdx));
        currentWord += sanitized.slice(index, closeIdx + 1);
        index = closeIdx + 1;
        continue;
      }
      currentWord += ch;
      if (ch === '"') quote = undefined;
      index += 1;
      continue;
    }

    if (ch === "\\" && index + 1 < sanitized.length) {
      currentWord += sanitized.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      currentWord += ch;
      index += 1;
      continue;
    }
    if (ch === "$" && sanitized[index + 1] === "(") {
      const closeIdx = findMatchingParen(sanitized, index + 1);
      nested.push(sanitized.slice(index + 2, closeIdx));
      currentWord += sanitized.slice(index, closeIdx + 1);
      index = closeIdx + 1;
      continue;
    }
    if (ch === "`") {
      const closeIdx = findClosingBacktick(sanitized, index);
      nested.push(sanitized.slice(index + 1, closeIdx));
      flushStatement();
      index = closeIdx + 1;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      flushStatement();
      if ((ch === "&" || ch === "|") && sanitized[index + 1] === ch) {
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      index += 1;
      continue;
    }

    currentWord += ch;
    index += 1;
  }

  flushStatement();
  return { statements, nested };
}

function findCommandStartIndex(tokens: string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    const unescaped = token.startsWith("\\") ? token.slice(1) : token;

    if (ENV_ASSIGNMENT_RE.test(unescaped)) {
      index += 1;
      continue;
    }

    if (unescaped in WRAPPER_VALUE_OPTIONS) {
      const valueOptions = WRAPPER_VALUE_OPTIONS[unescaped];
      index += 1;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const opt = tokens[index];
        index += 1;
        if (opt === "--") break;
        if (valueOptions.has(opt) && index < tokens.length) {
          index += 1;
        }
      }
      continue;
    }

    if (CONTROL_PREFIX_WORDS.has(unescaped)) {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const opt = tokens[index];
        index += 1;
        if (opt === "--") break;
      }
      continue;
    }

    return index;
  }
  return tokens.length;
}

function normalizeCommandBasename(rawToken: string): string {
  const withoutQuotes = rawToken.replace(/^['"]+|['"]+$/g, "");
  const unescaped = withoutQuotes.replace(/\\/g, "");
  const lastSlash = unescaped.lastIndexOf("/");
  const base = lastSlash >= 0 ? unescaped.slice(lastSlash + 1) : unescaped;
  return base.toLowerCase();
}

function isPureVersionCheck(args: string[]): boolean {
  return args.length === 1 && ALLOWED_VERSION_FLAGS.has(args[0]);
}

function hasDisallowedMavenInSanitized(sanitized: string): boolean {
  const { statements, nested } = parseSanitizedCommands(sanitized);

  for (const tokens of statements) {
    const cmdIndex = findCommandStartIndex(tokens);
    if (cmdIndex >= tokens.length) continue;

    const cmdName = normalizeCommandBasename(tokens[cmdIndex]);
    if (MAVEN_CMDS.has(cmdName)) {
      const args = tokens.slice(cmdIndex + 1);
      if (!isPureVersionCheck(args)) {
        return true;
      }
    }
  }

  return nested.some((inner) => hasDisallowedMavenInSanitized(inner));
}

/** 拦截直接调用 Maven（放行纯版本查询 -v / -version / --version）。 */
export const checkMavenRule: CommandRule = (command, config) => {
  if (config.disabledRules.has("maven")) return undefined;
  const sanitized = sanitizeCommand(command);
  if (hasDisallowedMavenInSanitized(sanitized)) {
    return {
      decision: "deny",
      rule: "maven",
      reason: config.reasons.maven ?? DEFAULT_MAVEN_DENY_REASON,
    };
  }
  return undefined;
};
