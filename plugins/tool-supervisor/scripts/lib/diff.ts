const DIFF_CONTEXT_LINES = 3;
const MAX_LCS_LINES = 1500;
const FILE_CONTEXT_RADIUS_STEPS = [80, 40, 20, 10, 5];

export interface CurrentFileContext {
  content: string;
  truncated: boolean;
}

interface DiffOp {
  type: "equal" | "delete" | "insert";
  line: string;
  oldLine: number;
  newLine: number;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildDiffOps(beforeLines: string[], afterLines: string[]): DiffOp[] {
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", line: beforeLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);

  if (midBefore.length === 0 || midAfter.length === 0 || midBefore.length + midAfter.length > MAX_LCS_LINES) {
    // 超大改动直接输出整段替换，避免 O(n*m) 内存膨胀
    midBefore.forEach((line, idx) => {
      ops.push({ type: "delete", line, oldLine: prefix + idx + 1, newLine: prefix + 1 });
    });
    midAfter.forEach((line, idx) => {
      ops.push({ type: "insert", line, oldLine: prefix + midBefore.length, newLine: prefix + idx + 1 });
    });
  } else {
    const m = midBefore.length;
    const n = midAfter.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ type: "equal", line: midBefore[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: "delete", line: midBefore[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i += 1;
      } else {
        ops.push({ type: "insert", line: midAfter[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: "delete", line: midBefore[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "insert", line: midAfter[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      j += 1;
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    const oldIdx = beforeLines.length - suffix + i;
    const newIdx = afterLines.length - suffix + i;
    ops.push({ type: "equal", line: beforeLines[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  return ops;
}

/** 构造零依赖 unified diff。无变化时返回空字符串。 */
export function buildUnifiedDiff(
  filePath: string,
  before: string | undefined,
  after: string | undefined,
): string {
  if (after === undefined) return "";
  if (before !== undefined && before === after) return "";

  const displayPath = filePath.replace(/\\/g, "/");
  if (before === undefined) {
    const afterLines = splitLines(after);
    if (afterLines.length === 0) return "";
    return [
      "--- /dev/null",
      `+++ b/${displayPath}`,
      `@@ -0,0 +1,${afterLines.length} @@`,
      ...afterLines.map((line) => `+${line}`),
    ].join("\n");
  }

  const ops = buildDiffOps(splitLines(before), splitLines(after));
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== "equal") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length, idx + DIFF_CONTEXT_LINES + 1);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end) {
      prev.end = end;
    } else {
      hunks.push({ start, end });
    }
  }

  const output = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    const oldCount = slice.filter((op) => op.type !== "insert").length;
    const newCount = slice.filter((op) => op.type !== "delete").length;
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === "insert" ? "+" : op.type === "delete" ? "-" : " ";
      output.push(`${prefix}${op.line}`);
    }
  }

  return output.join("\n");
}

/** 构造带行号的修改后文件视图，超长时围绕改动起止位置裁剪。 */
export function buildCurrentFileContext(
  before: string | undefined,
  after: string | undefined,
  maxChars: number,
): CurrentFileContext | undefined {
  if (after === undefined) return undefined;
  const afterLines = splitLines(after);
  const numberedLines = afterLines.map((line, index) => `${index + 1} | ${line}`);
  const fullContent = numberedLines.join("\n");
  if (fullContent.length <= maxChars) {
    return { content: fullContent, truncated: false };
  }

  const beforeLines = before !== undefined ? splitLines(before) : [];
  const commonStart = beforeLines.findIndex((line, index) => line !== afterLines[index]);
  const start = commonStart === -1 ? Math.min(beforeLines.length, afterLines.length) : commonStart;
  let commonEnd = 0;
  while (
    commonEnd < beforeLines.length - start &&
    commonEnd < afterLines.length - start &&
    beforeLines[beforeLines.length - 1 - commonEnd] === afterLines[afterLines.length - 1 - commonEnd]
  ) {
    commonEnd += 1;
  }
  const changedEnd = Math.max(start + 1, afterLines.length - commonEnd);
  const lastLineIndex = Math.max(0, afterLines.length - 1);
  const anchors = [Math.min(start, lastLineIndex), Math.min(Math.max(start, changedEnd - 1), lastLineIndex)];

  let excerptContent = "";
  for (const radius of FILE_CONTEXT_RADIUS_STEPS) {
    const selected = new Set<number>();
    for (const anchor of anchors) {
      const from = Math.max(0, anchor - radius);
      const to = Math.min(afterLines.length, anchor + radius + 1);
      for (let idx = from; idx < to; idx += 1) selected.add(idx);
    }
    const sorted = [...selected].sort((a, b) => a - b);
    const lines: string[] = [];
    let prev = -1;
    for (const idx of sorted) {
      if (prev >= 0 && idx > prev + 1) {
        lines.push(`... lines ${prev + 2}-${idx} omitted ...`);
      }
      lines.push(numberedLines[idx]);
      prev = idx;
    }
    excerptContent = lines.join("\n");
    if (excerptContent.length <= maxChars) {
      return { content: excerptContent, truncated: true };
    }
  }

  const marker = "\n... file context truncated ...";
  if (maxChars <= marker.length) return { content: marker.slice(0, maxChars), truncated: true };
  return { content: `${excerptContent.slice(0, maxChars - marker.length)}${marker}`, truncated: true };
}
