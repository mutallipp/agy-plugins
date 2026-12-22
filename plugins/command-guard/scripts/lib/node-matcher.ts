/**
 * Node 工具链命令识别：在 shell 命令里找出直接调用 node/npm/pnpm/yarn/npx/nvm 及
 * node_modules/.bin 类工具的简单命令。
 *
 * 轻量解析：按未加引号分隔符切分简单命令，跳过环境变量与包装命令，
 * 递归检查 `bash -c '...'` / `eval` / `env -S`，以及单引号外的 `$(...)` 与反引号命令替换。
 */

export const NODE_TOOLS = new Set([
  "node", "nodejs", "npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "corepack", "nvm",
  "tsc", "tsx", "ts-node", "ts-node-dev", "vite", "vitest", "rstest", "rspack", "rsbuild",
  "webpack", "webpack-cli", "webpack-dev-server", "next", "nuxt", "nuxi", "jest", "playwright",
  "eslint", "biome", "prettier", "oxlint", "stylelint", "nodemon", "turbo", "nx", "lerna",
  "esbuild", "rollup", "tsup", "vue-cli-service", "react-scripts", "umi", "taro", "astro",
  "storybook", "concurrently", "pm2", "mocha", "ava", "c8", "nyc", "knip", "depcruise",
  "dependency-cruiser", "cross-env",
]);

const VERSION_FLAGS = new Set(["--version", "-v", "-V"]);
const NODE_INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-pe"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

const WRAPPERS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C"]),
  command: new Set(),
  builtin: new Set(),
  nohup: new Set(),
  exec: new Set(["-a"]),
  time: new Set(),
  nice: new Set(["-n"]),
  env: new Set(["-u", "-C", "-S"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  caffeinate: new Set(["-t", "-w"]),
  xargs: new Set(["-I", "-n", "-P", "-L", "-d", "-s", "-E", "-a"]),
  stdbuf: new Set(),
};

export interface NodeCommandHit {
  tool: string;
  segment: string;
}

interface HereDocument {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

const MAX_DEPTH = 8;

function readHereDocumentDelimiter(line: string, start: number): { doc: HereDocument; end: number } | undefined {
  let index = start + 2;
  if (line[index] === "<") return undefined;
  const stripTabs = line[index] === "-";
  if (stripTabs) index++;
  while (line[index] === " " || line[index] === "\t") index++;
  let delimiter = "";
  const quote = line[index];
  const quoted = quote === "'" || quote === '"' || line.slice(index).split(/[\s;|&()<>]/)[0].includes("\\");
  if (quote === "'" || quote === '"') {
    index++;
    while (index < line.length && line[index] !== quote) delimiter += line[index++];
    if (line[index] !== quote) return undefined;
    index++;
  } else {
    while (index < line.length && !/[\s;|&()<>]/.test(line[index])) {
      if (line[index] === "\\" && index + 1 < line.length) index++;
      delimiter += line[index++];
    }
  }
  return delimiter ? { doc: { delimiter, stripTabs, quoted }, end: index } : undefined;
}

export function maskHereDocuments(command: string): string {
  const pending: HereDocument[] = [];
  return command
    .split("\n")
    .map((line): string => {
      if (pending.length > 0) {
        const content = line.endsWith("\r") ? line.slice(0, -1) : line;
        const terminator = pending[0].stripTabs ? content.replace(/^\t*/, "") : content;
        const doc = pending[0];
        if (terminator === doc.delimiter) {
          pending.shift();
          return "";
        }
        if (doc.quoted) return "";
        return extractCommandSubstitutions(line, true)
          .map((body) => `$(${body})`)
          .join(";");
      }
      let quote: string | undefined;
      for (let index = 0; index < line.length; index++) {
        const character = line[index];
        if (quote) {
          if (quote === '"' && character === "\\") index++;
          else if (character === quote) quote = undefined;
          continue;
        }
        if (character === "\\") {
          index++;
        } else if (character === "'" || character === '"') {
          quote = character;
        } else if (character === "#" && (index === 0 || /[\s;|&()]/.test(line[index - 1]))) {
          break;
        } else if (line.startsWith("<<", index)) {
          const declaration = readHereDocumentDelimiter(line, index);
          if (declaration) {
            pending.push(declaration.doc);
            index = declaration.end - 1;
          } else {
            index++;
          }
        }
      }
      return line;
    })
    .join("\n");
}

function closingParen(command: string, start: number): number {
  let depth = 1;
  let quote: string | undefined;
  for (let index = start; index < command.length; index++) {
    const character = command[index];
    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(") depth++;
    else if (character === ")" && --depth === 0) return index;
  }
  return command.length;
}

export function extractCommandSubstitutions(command: string, ignoreQuotes = false): string[] {
  const result: string[] = [];
  let quote: string | undefined;
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (!ignoreQuotes && quote === '"' && character === '"') {
      quote = undefined;
      continue;
    }
    if (!ignoreQuotes && !quote && (character === "'" || character === '"')) {
      quote = character;
      continue;
    }
    if (character === "$" && command[index + 1] === "(") {
      if (command[index + 2] === "(") {
        index += 2;
        continue;
      }
      const end = closingParen(command, index + 2);
      result.push(command.slice(index + 2, end));
      index = end;
      continue;
    }
    if (character === "`") {
      let body = "";
      let cursor = index + 1;
      while (cursor < command.length && command[cursor] !== "`") {
        if (command[cursor] === "\\" && cursor + 1 < command.length) {
          body += command[cursor + 1];
          cursor += 2;
          continue;
        }
        body += command[cursor++];
      }
      result.push(body);
      index = cursor;
    }
  }
  return result;
}

export function splitSimpleCommands(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  const push = (): void => {
    if (current.trim()) segments.push(current.trim());
    current = "";
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (quote) {
      current += character;
      if (quote === '"' && character === "\\" && index + 1 < command.length) {
        current += command[++index];
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "\\" && index + 1 < command.length) {
      current += character + command[++index];
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    if (character === "#" && /^\s*$/.test(current.slice(-1) || " ")) {
      while (index < command.length && command[index] !== "\n") index++;
      push();
      continue;
    }
    if (character === "$" && command[index + 1] === "{") {
      const close = command.indexOf("}", index + 2);
      const end = close < 0 ? command.length - 1 : close;
      current += command.slice(index, end + 1);
      index = end;
      continue;
    }
    if (character === "$" && command[index + 1] === "(") {
      push();
      index++;
      continue;
    }
    if (";|&\n()`".includes(character)) {
      push();
      continue;
    }
    current += character;
  }
  push();
  return segments;
}

export function words(segment: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index];
    if (quote) {
      if (character === quote) quote = undefined;
      else if (quote === '"' && character === "\\" && index + 1 < segment.length) current += segment[++index];
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (character === "\\" && index + 1 < segment.length) {
      current += segment[++index];
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) result.push(current);
      current = "";
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (started) result.push(current);
  return result;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "do", "while", "until"]);

function basename(token: string): string {
  const parts = token.split("/");
  return parts[parts.length - 1];
}

function stripWrappers(tokens: string[]): string[] | undefined {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (ASSIGNMENT.test(token) || KEYWORDS.has(token)) {
      index++;
      continue;
    }
    const name = basename(token);
    const wrapper = WRAPPERS[name];
    if (!wrapper) break;
    index++;
    if (name === "command" && (tokens[index] === "-v" || tokens[index] === "-V")) return undefined;
    while (index < tokens.length && (tokens[index].startsWith("-") || ASSIGNMENT.test(tokens[index]))) {
      const option = tokens[index];
      if (name === "env" && (option === "-S" || option === "--split-string" || /^(?:-S|--split-string=)./.test(option))) {
        const inline = option === "-S" || option === "--split-string" ? tokens[index + 1] ?? "" : option.replace(/^(?:-S|--split-string=)/, "");
        const consumed = option === "-S" || option === "--split-string" ? 2 : 1;
        return stripWrappers([...words(inline), ...tokens.slice(index + consumed)]);
      }
      if (wrapper.has(option)) index++;
      index++;
    }
    if (name === "timeout" && index < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[index])) index++;
    if (name === "nice" && index < tokens.length && /^-?\d+$/.test(tokens[index])) index++;
  }
  return tokens.slice(index);
}

function isAllowedInvocation(tool: string, args: string[]): boolean {
  if (args.length === 1 && VERSION_FLAGS.has(args[0])) return true;
  if (tool === "node" || tool === "nodejs") {
    for (const arg of args) {
      if (NODE_INLINE_FLAGS.has(arg)) return true;
      if (!arg.startsWith("-")) return false;
    }
  }
  return false;
}

/** 返回命令中第一处被拦截的 Node 工具调用；没有则返回 undefined。 */
export function findNodeCommand(command: string, depth = 0): NodeCommandHit | undefined {
  if (depth > MAX_DEPTH) {
    const tool = command.split(/[^A-Za-z0-9_.-]+/).find((word) => NODE_TOOLS.has(word));
    return tool ? { tool, segment: command } : undefined;
  }
  const masked = maskHereDocuments(command);
  for (const body of extractCommandSubstitutions(masked)) {
    const nested = findNodeCommand(body, depth + 1);
    if (nested) return nested;
  }
  for (const segment of splitSimpleCommands(masked)) {
    const tokens = stripWrappers(words(segment));
    if (!tokens || tokens.length === 0) continue;
    const [head, ...args] = tokens;
    const name = basename(head);
    if (SHELLS.has(name)) {
      const flagIndex = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
      if (flagIndex >= 0 && args[flagIndex + 1] !== undefined) {
        const nested = findNodeCommand(args[flagIndex + 1], depth + 1);
        if (nested) return nested;
      }
      continue;
    }
    if (name === "eval") {
      const nested = findNodeCommand(args.join(" "), depth + 1);
      if (nested) return nested;
      continue;
    }
    const viaBin = head.includes("node_modules/.bin/");
    if (!viaBin && !NODE_TOOLS.has(name)) continue;
    if (isAllowedInvocation(name, args)) continue;
    return { tool: viaBin ? `node_modules/.bin/${name}` : name, segment };
  }
  return undefined;
}
