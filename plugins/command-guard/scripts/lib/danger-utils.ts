/**
 * 危险命令检测工具（零依赖通用版本）
 *
 * 匹配前先净化命令文本：引号内容、heredoc 正文和注释都不会被执行，
 * 替换成空格后不再误判为命令；命令替换（$(…)）与变量展开（$VAR）会真实执行，保留原文。
 */

export interface DangerRule {
  pattern: RegExp;
  label: string;
}

export interface DangerRuleMatch {
  label: string;
}

function createCommandPattern(
  commandName: string,
  requiredArg?: string,
  allowShellControlFlow = false,
): RegExp {
  const commandBoundary = allowShellControlFlow
    ? String.raw`(?:^|&&|\|\||[;|&\n]|\$\(|\()\s*`
    : String.raw`(?:^|&&|\|\||[;|&\n])\s*`;
  const commandPrefix = allowShellControlFlow
    ? String.raw`(?:(?:sudo|command|builtin|nohup|do|then|else|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*)\s+)*`
    : String.raw`(?:(?:sudo|command|builtin|nohup|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*)\s+)*`;
  const executablePath = String.raw`(?:[^\s;&|]+/)?`;
  const commandTail = requiredArg
    ? String.raw`\s+[^;&|\n]*${requiredArg}`
    : String.raw`(?=\s|$|[;&|])`;
  return new RegExp(`${commandBoundary}${commandPrefix}${executablePath}${commandName}${commandTail}`);
}

export const ROOT_SEARCH_RULE_LABEL = "根目录搜索（/）";
export const CAT_WRITE_RULE_LABEL = "cat 重定向写文件";
export const SED_IN_PLACE_RULE_LABEL = "sed -i（原地修改文件）";
export const HOME_SEARCH_RULE_LABEL = "直接搜索 ~ 目录";

const COMMAND_BOUNDARY = "(?:^|&&|\\|\\||[;|&(\\n]|\\$\\(|`)";
const COMMAND_PREFIX = String.raw`(?:(?:sudo|command|builtin|nohup|env)\s+|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*\s+)*`;
const EXECUTABLE_PATH = String.raw`(?:[^\s;&|]+/)?`;

type RootSearchKind = "find" | "grep" | "ls";

const ROOT_SEARCH_INVOCATIONS: { kind: RootSearchKind; commandName: string }[] = [
  { kind: "find", commandName: "find" },
  { kind: "grep", commandName: "(?:rg|grep)" },
  { kind: "ls", commandName: "ls" },
];

function createInvocationPattern(commandName: string, allowShellControlFlow = false): RegExp {
  const commandNameBoundary = String.raw`(?=\s|$|[;&|])`;
  const boundary = allowShellControlFlow
    ? String.raw`(?:^|&&|\|\||[;|&\n]|\$\(|\()\s*`
    : COMMAND_BOUNDARY + String.raw`\s*`;
  const prefix = allowShellControlFlow
    ? String.raw`(?:(?:sudo|command|builtin|nohup|do|then|else|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*)\s+)*`
    : COMMAND_PREFIX;
  return new RegExp(
    String.raw`${boundary}${prefix}${EXECUTABLE_PATH}${commandName}${commandNameBoundary}`,
    "g",
  );
}

function tokenizeArguments(sanitizedCommand: string, startIndex: number): string[] {
  const rest = sanitizedCommand.slice(startIndex);
  const end = rest.search(/[;&|\n)`]/);
  const argumentText = end === -1 ? rest : rest.slice(0, end);
  return argumentText.split(/\s+/).filter((token) => token.length > 0);
}

function findInvocationArguments(sanitizedCommand: string, commandName: string): string[][] {
  const pattern = createInvocationPattern(commandName);
  const argumentTokens: string[][] = [];
  for (let match = pattern.exec(sanitizedCommand); match; match = pattern.exec(sanitizedCommand)) {
    argumentTokens.push(tokenizeArguments(sanitizedCommand, match.index + match[0].length));
  }
  return argumentTokens;
}

function isOptionToken(token: string): boolean {
  return token.startsWith("-") && token.length > 1;
}

/** /、//、/.、/.. 等从根开始的路径都算根目录；/tmp 不算。 */
function isRootPath(token: string): boolean {
  if (!token.startsWith("/")) return false;
  return token.split("/").every((segment) => segment === "" || segment === "." || segment === "..");
}

const FIND_EXPRESSION_TOKENS = new Set(["(", ")", "!", ","]);
const FIND_GLOBAL_OPTIONS = new Set(["-H", "-L", "-P", "-D", "-O", "-E", "-X", "-d", "-s", "-x"]);

function hasRootFindPath(tokens: string[]): boolean {
  for (const token of tokens) {
    if (FIND_EXPRESSION_TOKENS.has(token)) return false;
    if (isOptionToken(token)) {
      if (!FIND_GLOBAL_OPTIONS.has(token)) return false;
      continue;
    }
    if (isRootPath(token)) return true;
  }
  return false;
}

const PATTERN_SOURCE_OPTIONS = new Set(["-e", "--regexp", "-f", "--file"]);
const GREP_VALUE_OPTIONS = new Set([
  "-g", "--glob", "-t", "--type", "-T", "--type-not", "-m", "--max-count",
  "-A", "--after-context", "-B", "--before-context", "-C", "--context",
  "-j", "--threads", "--max-depth", "--max-columns", "--max-filesize",
  "--ignore-file", "--path-separator", "--replace", "--sort", "--engine",
  "--pre", "--pre-glob", "--encoding",
]);
const INLINE_PATTERN_SOURCE = /^(?:--(?:regexp|file)=|-[ef].+)/;
const INLINE_OPTION_VALUE = /^--[^=\s]+=/;

function hasRootGrepPath(tokens: string[]): boolean {
  let hasPattern = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (isOptionToken(token)) {
      if (PATTERN_SOURCE_OPTIONS.has(token)) {
        hasPattern = true;
        index += 1;
        continue;
      }
      if (INLINE_PATTERN_SOURCE.test(token)) {
        hasPattern = true;
        continue;
      }
      if (GREP_VALUE_OPTIONS.has(token) && !INLINE_OPTION_VALUE.test(token)) index += 1;
      continue;
    }
    if (!hasPattern) {
      hasPattern = true;
      continue;
    }
    if (isRootPath(token)) return true;
  }
  return false;
}

const LIST_VALUE_OPTIONS = new Set([
  "-I", "-w", "-T", "--ignore", "--hide", "--tabsize", "--format",
  "--time-style", "--block-size", "--sort", "--quoting-style",
  "--indicator-style",
]);

function hasRootListPath(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (isOptionToken(token)) {
      if (LIST_VALUE_OPTIONS.has(token) && !INLINE_OPTION_VALUE.test(token)) index += 1;
      continue;
    }
    if (isRootPath(token)) return true;
  }
  return false;
}

function hasRootPathArgument(kind: RootSearchKind, tokens: string[]): boolean {
  if (kind === "find") return hasRootFindPath(tokens);
  if (kind === "grep") return hasRootGrepPath(tokens);
  return hasRootListPath(tokens);
}

function hasRootDirectorySearch(sanitizedCommand: string): boolean {
  return ROOT_SEARCH_INVOCATIONS.some((invocation) =>
    findInvocationArguments(sanitizedCommand, invocation.commandName).some((tokens) =>
      hasRootPathArgument(invocation.kind, tokens),
    ),
  );
}

const ROOT_SEARCH_MATCH: DangerRuleMatch = { label: ROOT_SEARCH_RULE_LABEL };
const CAT_WRITE_MATCH: DangerRuleMatch = { label: CAT_WRITE_RULE_LABEL };
const CAT_INVOCATION = new RegExp(
  String.raw`${COMMAND_BOUNDARY}[ \t]*${COMMAND_PREFIX}${EXECUTABLE_PATH}cat(?=$|[\s<>&;|)\x60]|\\\n)`,
  "g",
);

function hasCatFileRedirection(command: string, sanitizedCommand: string): boolean {
  const tokens = /\\[\s\S]|<&|[<>]\(|(&>>?|>>|>\||>&|>)|[;|&()\n`]/g;
  const targetEnd = String.raw`(?=$|[\s;|&()<>\x60])`;
  const ignoredDevice = new RegExp(String.raw`[ \t]*(?:/dev/null|"/dev/null"|'/dev/null')${targetEnd}`, "y");
  const fileDescriptor = new RegExp(String.raw`[ \t]*(?:[0-9]+|-)${targetEnd}`, "y");

  for (const invocation of sanitizedCommand.matchAll(CAT_INVOCATION)) {
    tokens.lastIndex = invocation.index + invocation[0].length;
    for (let token = tokens.exec(sanitizedCommand); token; token = tokens.exec(sanitizedCommand)) {
      if (token[0].startsWith("\\") || token[0] === "<&") continue;
      const redirection = token[1];
      if (redirection === undefined) break;

      ignoredDevice.lastIndex = fileDescriptor.lastIndex = tokens.lastIndex;
      if (ignoredDevice.test(command) || (redirection === ">&" && fileDescriptor.test(command))) continue;
      return true;
    }
  }
  return false;
}

const HARMLESS_DEVICE = String.raw`(?:null|stdout|stderr|tty)(?:\s|$|[;&|])`;
const DD_WRITE_TARGET = String.raw`(?:\bof=(?!/dev/${HARMLESS_DEVICE})|>\s*/dev/(?!${HARMLESS_DEVICE}))`;

export const DANGER_RULES: DangerRule[] = [
  { pattern: createCommandPattern("chown"), label: "chown（修改所有者）" },
  { pattern: createCommandPattern("dd", DD_WRITE_TARGET), label: "dd（底层磁盘写入）" },
  { pattern: createCommandPattern(String.raw`mkfs(?:\.[a-z0-9]+)?`), label: "mkfs（格式化磁盘）" },
  { pattern: /:\(\)\s*\{/, label: "Fork 炸弹" },
  { pattern: /\bsed\b[^|&;\n]+-i\b/, label: SED_IN_PLACE_RULE_LABEL },
  { pattern: /(?:^|\s)~(?:\s|$|[|&;])/, label: HOME_SEARCH_RULE_LABEL },
];

function unquoteRootPathArgument(command: string): string {
  const quotedToken = /(^|[\s;&|(`])('([^'\s]*)'|"([^"\s]*)")(?=$|[\s;&|)`])/g;
  return command.replace(
    quotedToken,
    (whole: string, prefix: string, _token: string, singleQuoted: string, doubleQuoted: string) => {
      const targetPath = singleQuoted ?? doubleQuoted;
      return targetPath !== undefined && isRootPath(targetPath) ? `${prefix}/` : whole;
    },
  );
}

interface LiteralArgument {
  value: string;
}

function normalizeAbsolutePath(targetPath: string): string | undefined {
  if (!targetPath.startsWith("/")) return undefined;

  const segments: string[] = [];
  for (const segment of targetPath.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function hasUncertainPathExpansion(targetPath: string): boolean {
  return targetPath.split("/").some((segment) =>
    /[?\[\]{}]/.test(segment) || (segment.includes("*") && segment.startsWith(".")),
  );
}

function isTemporaryDirectoryPath(targetPath: string): boolean {
  if (hasUncertainPathExpansion(targetPath)) return false;

  const normalized = normalizeAbsolutePath(targetPath);
  return normalized !== undefined
    && (normalized === "/tmp" || normalized.startsWith("/tmp/")
      || normalized === "/private" || normalized.startsWith("/private/"));
}

function isHarmlessDdTarget(targetPath: string): boolean {
  return targetPath === "/dev/null" || targetPath === "/dev/stdout" || targetPath === "/dev/stderr" || targetPath === "/dev/tty";
}

function parseLiteralArguments(argumentText: string): LiteralArgument[] | undefined {
  const argumentsList: LiteralArgument[] = [];
  let index = 0;

  while (index < argumentText.length) {
    while (/\s/.test(argumentText[index] ?? "")) index += 1;
    if (index >= argumentText.length) break;

    let value = "";
    while (index < argumentText.length && !/\s/.test(argumentText[index])) {
      const char = argumentText[index];
      if (char === "$" || char === "`" || char === "\\") return undefined;
      if (char === "'") {
        const end = argumentText.indexOf("'", index + 1);
        if (end === -1) return undefined;
        value += argumentText.slice(index + 1, end);
        index = end + 1;
        continue;
      }
      if (char === '"') {
        let closed = false;
        index += 1;
        while (index < argumentText.length) {
          const quotedChar = argumentText[index];
          if (quotedChar === '"') {
            closed = true;
            index += 1;
            break;
          }
          if (quotedChar === "$" || quotedChar === "`" || quotedChar === "\\") return undefined;
          value += quotedChar;
          index += 1;
        }
        if (!closed) return undefined;
        continue;
      }
      value += char;
      index += 1;
    }
    argumentsList.push({ value });
  }

  return argumentsList;
}

function findLiteralInvocationArguments(
  command: string,
  sanitizedCommand: string,
  commandName: string,
): LiteralArgument[][] | undefined {
  const pattern = createInvocationPattern(commandName);
  const invocations: LiteralArgument[][] = [];

  for (let match = pattern.exec(sanitizedCommand); match; match = pattern.exec(sanitizedCommand)) {
    const start = match.index + match[0].length;
    const rest = sanitizedCommand.slice(start);
    const end = rest.search(/[;&|\n)`]/);
    const argumentText = command.slice(start, end === -1 ? command.length : start + end);
    const argumentsList = parseLiteralArguments(argumentText);
    if (!argumentsList) return undefined;
    invocations.push(argumentsList);
  }

  return invocations.length > 0 ? invocations : undefined;
}

function hasOnlyTemporaryTargets(targets: string[]): boolean {
  return targets.length > 0 && targets.every((target) => isTemporaryDirectoryPath(target));
}

const CHOWN_OPTIONS = new Set([
  "-R", "-c", "-f", "-v", "-h", "-H", "-L", "-P", "--recursive", "--changes", "--quiet", "--silent",
  "--verbose", "--dereference", "--no-dereference", "--preserve-root", "--no-preserve-root",
]);

function hasOnlyTemporaryChownTargets(argumentsList: LiteralArgument[]): boolean {
  let index = 0;
  while (index < argumentsList.length && argumentsList[index].value.startsWith("-")) {
    const option = argumentsList[index].value;
    if (option === "--") {
      index += 1;
      break;
    }
    if (!CHOWN_OPTIONS.has(option)) return false;
    index += 1;
  }
  if (index >= argumentsList.length) return false;
  index += 1;
  return hasOnlyTemporaryTargets(argumentsList.slice(index).map((argument) => argument.value));
}

function isSimpleSedSubstitution(script: string): boolean {
  if (script.length < 4 || script[0] !== "s" || /\s/.test(script[1])) return false;

  const delimiter = script[1];
  let index = 2;
  for (let separator = 0; separator < 2; separator++) {
    let found = false;
    while (index < script.length) {
      if (script[index] === "\\") {
        index += 2;
        continue;
      }
      if (script[index] === delimiter) {
        found = true;
        index += 1;
        break;
      }
      index += 1;
    }
    if (!found) return false;
  }
  return /^[0-9gIp]*$/.test(script.slice(index));
}

function hasSafeSedBackupSuffix(option: string): boolean {
  const suffix = option.startsWith("--in-place=")
    ? option.slice("--in-place=".length)
    : option.slice(2);
  return !/[\\/*?\[\]{}]/.test(suffix);
}

interface SedInPlaceArguments {
  script: string;
  targets: string[];
}

function isInPlaceSedOption(option: string): boolean {
  return option === "-i" || option.startsWith("-i")
    || option === "--in-place" || option.startsWith("--in-place=");
}

function createSedInPlaceArguments(
  argumentsList: LiteralArgument[],
  scriptIndex: number,
): SedInPlaceArguments | undefined {
  const script = argumentsList[scriptIndex]?.value;
  if (!script) return undefined;
  return {
    script,
    targets: argumentsList.slice(scriptIndex + 1).map((argument) => argument.value),
  };
}

function findSedInPlaceArguments(argumentsList: LiteralArgument[]): SedInPlaceArguments | undefined {
  let index = 0;
  let hasInPlaceOption = false;

  while (index < argumentsList.length && argumentsList[index].value.startsWith("-")) {
    const option = argumentsList[index].value;
    if (option === "--") {
      return hasInPlaceOption ? createSedInPlaceArguments(argumentsList, index + 1) : undefined;
    }
    if (isInPlaceSedOption(option)) {
      if (option !== "-i" && option !== "--in-place" && !hasSafeSedBackupSuffix(option)) return undefined;
      hasInPlaceOption = true;
      index += 1;
      continue;
    }
    if (option === "-e" || option === "--expression") {
      return hasInPlaceOption ? createSedInPlaceArguments(argumentsList, index + 1) : undefined;
    }
    return undefined;
  }

  return hasInPlaceOption ? createSedInPlaceArguments(argumentsList, index) : undefined;
}

function hasOnlyTemporarySedTargets(argumentsList: LiteralArgument[]): boolean {
  const sedArguments = findSedInPlaceArguments(argumentsList);
  return sedArguments !== undefined
    && isSimpleSedSubstitution(sedArguments.script)
    && hasOnlyTemporaryTargets(sedArguments.targets);
}

function hasOnlyTemporaryDdTargets(argumentsList: LiteralArgument[]): boolean {
  const outputTargets: string[] = [];

  for (let index = 0; index < argumentsList.length; index++) {
    const argument = argumentsList[index].value;
    if (argument.startsWith("of=")) {
      const target = argument.slice("of=".length);
      if (target.length === 0) return false;
      outputTargets.push(target);
      continue;
    }
    if (argument === ">" || argument === ">>") {
      const target = argumentsList[index + 1]?.value;
      if (!target) return false;
      outputTargets.push(target);
      index += 1;
      continue;
    }
    if (argument.includes(">")) return false;
  }

  return outputTargets.length > 0 && outputTargets.every((target) =>
    isTemporaryDirectoryPath(target) || isHarmlessDdTarget(target),
  );
}

const MKFS_VALUE_OPTIONS = new Set(["-t", "--type"]);
const MKFS_FLAG_OPTIONS = new Set(["-F", "--force", "-V", "--verbose"]);

function hasOnlyTemporaryMkfsTargets(argumentsList: LiteralArgument[]): boolean {
  const targets: string[] = [];
  for (let index = 0; index < argumentsList.length; index++) {
    const argument = argumentsList[index].value;
    if (argument === "--") {
      targets.push(...argumentsList.slice(index + 1).map((item) => item.value));
      break;
    }
    if (MKFS_VALUE_OPTIONS.has(argument)) {
      if (index + 1 >= argumentsList.length) return false;
      index += 1;
      continue;
    }
    if (MKFS_FLAG_OPTIONS.has(argument)) continue;
    if (argument.startsWith("-")) return false;
    targets.push(argument);
  }
  return hasOnlyTemporaryTargets(targets);
}

function isTemporaryDirectorySafeOperation(label: string, command: string, sanitizedCommand: string): boolean {
  const operation = label === "chown（修改所有者）"
    ? { commandName: "chown", isSafe: hasOnlyTemporaryChownTargets }
    : label === SED_IN_PLACE_RULE_LABEL
      ? { commandName: "sed", isSafe: hasOnlyTemporarySedTargets }
      : label === "dd（底层磁盘写入）"
        ? { commandName: "dd", isSafe: hasOnlyTemporaryDdTargets }
        : label === "mkfs（格式化磁盘）"
          ? { commandName: String.raw`mkfs(?:\.[a-z0-9]+)?`, isSafe: hasOnlyTemporaryMkfsTargets }
          : undefined;
  if (!operation) return false;

  const invocations = findLiteralInvocationArguments(command, sanitizedCommand, operation.commandName);
  return invocations !== undefined && invocations.every(operation.isSafe);
}

/**
 * 先净化命令文本，再按规则匹配。
 * 根目录搜索和 cat 写文件先于可确认规则判定，不能被混合命令降级。
 */
export function findDangerRule(command: string): DangerRuleMatch | undefined {
  const rootSearchSanitized = sanitizeCommand(unquoteRootPathArgument(command));
  if (hasRootDirectorySearch(rootSearchSanitized)) return ROOT_SEARCH_MATCH;

  const sanitized = sanitizeCommand(command);
  if (hasCatFileRedirection(command, sanitized)) return CAT_WRITE_MATCH;
  return DANGER_RULES.find((rule) =>
    rule.pattern.test(sanitized) && !isTemporaryDirectorySafeOperation(rule.label, command, sanitized),
  );
}

// ── 命令文本净化 ──

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
}

const HEREDOC_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const HEREDOC_NAME_EXACT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function blankRange(chars: string[], from: number, to: number): void {
  for (let i = Math.max(from, 0); i < to && i < chars.length; i++) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function isCommentStart(command: string, index: number): boolean {
  if (index === 0) return true;
  return /[\s;&|(]/.test(command[index - 1]);
}

function isExpansionStart(command: string, index: number): boolean {
  const next = command[index + 1] ?? "";
  return next === "(" || next === "{" || /[A-Za-z_]/.test(next);
}

function skipExpansion(command: string, index: number): number {
  if (command[index + 1] === "{") {
    const end = command.indexOf("}", index + 2);
    return end === -1 ? command.length : end + 1;
  }
  const match = /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(command.slice(index));
  return index + (match ? match[0].length : 1);
}

function findClosingQuote(command: string, quoteIndex: number, quote: string): number {
  if (quote === "'") {
    const end = command.indexOf("'", quoteIndex + 1);
    return end === -1 ? command.length : end;
  }
  for (let i = quoteIndex + 1; i < command.length; i++) {
    if (command[i] === "\\") { i += 1; continue; }
    if (command[i] === '"') return i;
  }
  return command.length;
}

function findClosingParen(command: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < command.length; i++) {
    const char = command[i];
    if (char === "\\") { i += 1; continue; }
    if (char === "'" || char === '"') {
      i = findClosingQuote(command, i, char) - 1;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return command.length;
}

function writeRange(chars: string[], from: number, length: number, text: string): void {
  for (let i = 0; i < length; i++) {
    chars[from + i] = text[i] ?? " ";
  }
}

function blankDoubleQuoted(command: string, chars: string[], quoteIndex: number): number {
  let index = quoteIndex + 1;
  while (index < command.length) {
    const char = command[index];
    if (char === "\\") { index += 2; continue; }
    if (char === '"') return index + 1;
    if (char === "$" && command[index + 1] === "(") {
      const end = findClosingParen(command, index + 1);
      const inner = command.slice(index + 2, end);
      writeRange(chars, index + 2, inner.length, sanitizeCommand(inner));
      index = end + 1;
      continue;
    }
    if (char === "$" && isExpansionStart(command, index)) {
      index = skipExpansion(command, index);
      continue;
    }
    if (char === "`") {
      const end = command.indexOf("`", index + 1);
      const stop = end === -1 ? command.length : end;
      const inner = command.slice(index + 1, stop);
      writeRange(chars, index + 1, inner.length, sanitizeCommand(inner));
      index = stop + 1;
      continue;
    }
    blankRange(chars, index, index + 1);
    index += 1;
  }
  return command.length;
}

function parseHeredocOperator(
  command: string,
  index: number,
): { heredoc: Heredoc; next: number } | null {
  let cursor = index + 2;
  let stripTabs = false;
  if (command[cursor] === "-") { stripTabs = true; cursor += 1; }
  while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;

  const quote = command[cursor];
  if (quote === "\\") {
    const match = /^\\([A-Za-z_][A-Za-z0-9_]*)/.exec(command.slice(cursor));
    if (!match) return null;
    return { heredoc: { delimiter: match[1], stripTabs }, next: cursor + match[0].length };
  }
  if (quote === "'" || quote === '"') {
    const end = command.indexOf(quote, cursor + 1);
    if (end === -1) return null;
    const delimiter = command.slice(cursor + 1, end);
    if (!HEREDOC_NAME_EXACT.test(delimiter)) return null;
    return { heredoc: { delimiter, stripTabs }, next: end + 1 };
  }
  const match = HEREDOC_NAME.exec(command.slice(cursor));
  if (!match) return null;
  return { heredoc: { delimiter: match[0], stripTabs }, next: cursor + match[0].length };
}

function skipHeredocBodies(
  command: string,
  chars: string[],
  newlineIndex: number,
  heredocs: Heredoc[],
): number {
  const queue = [...heredocs];
  heredocs.length = 0;
  let cursor = newlineIndex + 1;

  for (const heredoc of queue) {
    while (cursor < command.length) {
      const lineEnd = command.indexOf("\n", cursor);
      const stop = lineEnd === -1 ? command.length : lineEnd;
      const line = command.slice(cursor, stop);
      const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      blankRange(chars, cursor, stop);
      if (candidate === heredoc.delimiter) {
        cursor = stop;
        break;
      }
      cursor = stop + 1;
    }
  }
  return cursor;
}

/**
 * 净化命令文本：引号字面内容、heredoc 正文、注释替换为空格（长度不变），
 * 命令替换与变量展开原样保留。返回结果只用于匹配，不用于执行。
 */
export function sanitizeCommand(command: string): string {
  const chars = command.split("");
  const heredocs: Heredoc[] = [];
  let index = 0;

  while (index < command.length) {
    const char = command[index];

    if (char === "\n" && heredocs.length > 0) {
      index = skipHeredocBodies(command, chars, index, heredocs);
      continue;
    }
    if (char === "\\") { index += 2; continue; }
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      const stop = end === -1 ? command.length : end;
      blankRange(chars, index + 1, stop);
      index = stop + 1;
      continue;
    }
    if (char === '"') {
      index = blankDoubleQuoted(command, chars, index);
      continue;
    }
    if (char === "#" && isCommentStart(command, index)) {
      const end = command.indexOf("\n", index);
      const stop = end === -1 ? command.length : end;
      blankRange(chars, index, stop);
      index = stop;
      continue;
    }
    if (char === "<" && command[index + 1] === "<" && command[index + 2] !== "<") {
      const parsed = parseHeredocOperator(command, index);
      if (parsed) {
        heredocs.push(parsed.heredoc);
        index = parsed.next;
        continue;
      }
    }
    index += 1;
  }

  return chars.join("");
}
