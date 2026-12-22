import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadSupervisorConfig, resolveReviewerModel } from "../scripts/lib/config.ts";
import { buildCurrentFileContext, buildUnifiedDiff } from "../scripts/lib/diff.ts";
import { parseReviewResponse } from "../scripts/lib/prompt.ts";
import { matchesAnyGlob, parseRuleFrontmatter, resolveMatchedReviewers } from "../scripts/lib/rules.ts";
import { handlePostToolUse } from "../scripts/post-tool.ts";
import { handlePreInvocation } from "../scripts/pre-invocation.ts";
import { handlePreToolUse } from "../scripts/pre-tool.ts";
import { formatUiStatusMarkdown } from "../scripts/lib/ui-notice.ts";

describe("rules frontmatter and glob matching", () => {
  it("parses YAML frontmatter including filePatterns and enabled flag", () => {
    const raw = `---
name: java-methods
enabled: true
filePatterns:
  - "**/src/main/**/*.java"
  - "**/src/main/**/*.java.template"
excludePatterns:
  - "**/generated/**"
---

# Java Rule
No more than 3 params.`;

    const parsed = parseRuleFrontmatter(raw);
    assert.equal(parsed.frontmatter.name, "java-methods");
    assert.equal(parsed.frontmatter.enabled, true);
    assert.deepEqual(parsed.frontmatter.filePatterns, [
      "**/src/main/**/*.java",
      "**/src/main/**/*.java.template",
    ]);
    assert.deepEqual(parsed.frontmatter.excludePatterns, ["**/generated/**"]);
    assert.equal(parsed.body, "# Java Rule\nNo more than 3 params.");
  });

  it("matches relative and absolute globs accurately", () => {
    assert.equal(matchesAnyGlob("/repo/svc/src/main/java/A.java", ["**/src/main/**/*.java"], "/repo"), true);
    assert.equal(matchesAnyGlob("/repo/svc/src/test/java/ATest.java", ["**/src/main/**/*.java"], "/repo"), false);
    assert.equal(matchesAnyGlob("/repo/app/index.ts", ["**/*.ts"], "/repo"), true);
    assert.equal(matchesAnyGlob("/repo/app/index.js", ["**/*.ts"], "/repo"), false);
  });
});

describe("config extends & modelOverride", () => {
  it("merges reviewers from extended file and applies modelOverride", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ts-cfg-"));
    try {
      const basePath = path.join(tmpDir, "base.json");
      const localPath = path.join(tmpDir, "local.json");
      writeFileSync(
        basePath,
        JSON.stringify({
          reviewers: [
            { name: "r1", enabled: true, model: "gw/lite", rulesFile: "~/r1.md" },
            { name: "r2", enabled: true, backend: "typesafe", rulesFile: "~/r2.md" },
          ],
        }),
      );
      writeFileSync(
        localPath,
        JSON.stringify({
          enabled: true,
          defaultModel: "ollama/default",
          modelOverride: "ollama/override",
          extends: basePath,
          reviewers: [
            { name: "r1", enabled: true, model: "gw/flash", rulesFiles: ["~/r1-new.md"] },
            { name: "r3", enabled: true, rulesFiles: ["~/r3.md"] },
          ],
        }),
      );

      const cfg = loadSupervisorConfig(localPath);
      assert.ok(cfg);
      assert.equal(cfg.reviewers.length, 3);
      const r1 = cfg.reviewers.find((r) => r.name === "r1");
      assert.deepEqual(r1?.rulesFiles, ["~/r1-new.md"]);
      assert.equal(resolveReviewerModel(cfg, r1!), "ollama/override");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("diff & prompt parser", () => {
  it("builds unified diff for edits, new files, and returns empty on no-op", () => {
    assert.equal(buildUnifiedDiff("a.ts", "same\n", "same\n"), "");
    const created = buildUnifiedDiff("new.ts", undefined, "const x = 1;\n");
    assert.match(created, /\+\+\+ b\/new\.ts/);
    assert.match(created, /\+const x = 1;/);

    const edited = buildUnifiedDiff("a.ts", "line1\nline2\nline3\n", "line1\nchanged\nline3\n");
    assert.match(edited, /-line2/);
    assert.match(edited, /\+changed/);
  });

  it("truncates oversized current file context around changes", () => {
    const before = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
    const after = before.replace("line 100", "line 100 changed");
    const ctx = buildCurrentFileContext(before, after, 500);
    assert.ok(ctx);
    assert.equal(ctx.truncated, true);
    assert.match(ctx.content, /line 100 changed/);
  });

  it("parses review JSON with fences and enforces findings invariant", () => {
    const fenced = '```json\n{"passed": false, "summary": "bad", "findings": []}\n```';
    const noFindings = parseReviewResponse(fenced);
    assert.equal(noFindings.passed, true);

    const conflicted = parseReviewResponse('{"passed": true, "summary": "oops", "findings": [{"line": 3, "message": "fix me"}]}');
    assert.equal(conflicted.passed, false);
    assert.equal(conflicted.findings[0].line, 3);
  });
});

describe("pre-tool snapshot + post-tool review pipeline", () => {
  it("snapshots before edit, calls model after edit, and appends findings via overwriteResult", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ts-e2e-"));
    try {
      const ruleFile = path.join(tmpDir, "java-rule.md");
      const srcDir = path.join(tmpDir, "src", "main", "java");
      mkdirSync(srcDir, { recursive: true });
      const javaFile = path.join(srcDir, "OrderService.java");

      writeFileSync(
        ruleFile,
        `---
name: java-methods-local
enabled: true
filePatterns:
  - "**/src/main/**/*.java"
---
Methods must not take more than 3 parameters.`,
      );
      writeFileSync(javaFile, "class OrderService {\n  void get(Long id) {}\n}\n");

      const convId = `conv-${Date.now()}`;
      const callId = "call-1";

      // 1. PreToolUse must always allow
      const preRes = handlePreToolUse({
        conversationId: convId,
        cwd: tmpDir,
        toolCall: { id: callId, name: "edit_file", args: { Path: javaFile } },
      });
      assert.deepEqual(preRes, { decision: "allow" });

      // 2. Simulate actual file edit
      writeFileSync(
        javaFile,
        "class OrderService {\n  void edit(Long id, String a, String b, String c) {}\n}\n",
      );

      // 3. Verify rule matching skips unrelated backend
      const matched = resolveMatchedReviewers({
        reviewers: [
          { name: "java-rule", enabled: true, backend: "model", model: "gw/lite", rulesFiles: [ruleFile] },
          { name: "ignored-backend", enabled: true, backend: "typesafe", rulesFiles: [ruleFile] },
        ],
        targetFilePath: javaFile,
        cwd: tmpDir,
        maxRuleLines: 100,
      });
      assert.equal(matched.length, 1);

      // 4. PostToolUse with mocked model returning a finding
      const postRes = await handlePostToolUse(
        {
          conversationId: convId,
          cwd: tmpDir,
          result: "Edited OrderService.java",
          toolCall: { id: callId, name: "edit_file", args: { Path: javaFile } },
        },
        {
          disableLog: true,
          uiQueueDir: path.join(tmpDir, "ui-queue"),
          supervisorConfig: {
            enabled: true,
            showUiStatus: true,
            timeoutMs: 5000,
            maxConcurrency: 2,
            maxRuleLines: 100,
            maxFileContextChars: 8000,
            reviewers: [
              { name: "java-rule", enabled: true, backend: "model", model: "gw/lite", rulesFiles: [ruleFile] },
            ],
          },
          modelsConfig: {
            providers: {
              gw: { baseUrl: "http://127.0.0.1:3425/v1", api: "openai-responses", apiKey: "k" },
            },
          },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                output_text: JSON.stringify({
                  passed: false,
                  summary: "Too many parameters",
                  findings: [{ line: 2, ruleGroup: "java-methods", message: "Wrap 4 params into a command object" }],
                }),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      );

      assert.ok(postRes.overwriteResult);
      assert.match(postRes.overwriteResult, /Edited OrderService\.java/);
      assert.match(postRes.overwriteResult, /\[tool-supervisor\]/);
      assert.match(postRes.overwriteResult, /L2: \[java-methods\] Wrap 4 params/);

      // 5. PreInvocation renders user_markdown once, then returns {}
      const uiNotice = handlePreInvocation(
        { conversationId: convId },
        { uiQueueDir: path.join(tmpDir, "ui-queue") },
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> };
      const uiMd = uiNotice.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "";
      assert.equal(uiNotice.injectSteps?.[0]?.systemMessage?.systemMessage, "");
      assert.match(uiMd, /^<details>\n<summary>⚠️ <strong>Tool Supervisor<\/strong> · <code>OrderService\.java<\/code> · <strong>发现 1 条问题<\/strong>（<code>java-methods<\/code>） · 1 组 · <code>gw\/lite<\/code> · \d+\.\ds<\/summary>/);
      assert.match(uiMd, /- \*\*java-rule\*\*/);
      assert.match(uiMd, /\[L2\]\(file:\/\/.*OrderService\.java#L2\)/);
      assert.match(uiMd, /Wrap 4 params into a command object/);
      assert.match(uiMd, /\n\n<\/details>$/);
      assert.deepEqual(
        handlePreInvocation({ conversationId: convId }, { uiQueueDir: path.join(tmpDir, "ui-queue") }),
        {},
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails open returning {} when model request fails with HTTP 500", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ts-failopen-"));
    try {
      const ruleFile = path.join(tmpDir, "ts.md");
      const targetFile = path.join(tmpDir, "app.ts");
      writeFileSync(ruleFile, "---\nfilePatterns:\n  - \"**/*.ts\"\n---\nRule body.");
      writeFileSync(targetFile, "const a = 1;\n");

      const preRes = handlePreToolUse({
        conversationId: "conv-err",
        cwd: tmpDir,
        toolCall: { id: "call-err", name: "edit_file", args: { Path: targetFile } },
      });
      assert.deepEqual(preRes, { decision: "allow" });

      writeFileSync(targetFile, "const a = 2;\n");

      const postRes = await handlePostToolUse(
        {
          conversationId: "conv-err",
          cwd: tmpDir,
          result: "ok",
          toolCall: { id: "call-err", name: "edit_file", args: { Path: targetFile } },
        },
        {
          disableLog: true,
          uiQueueDir: path.join(tmpDir, "ui-queue-err"),
          supervisorConfig: {
            enabled: true,
            showUiStatus: true,
            timeoutMs: 5000,
            maxConcurrency: 2,
            maxRuleLines: 100,
            maxFileContextChars: 8000,
            reviewers: [
              { name: "ts-rule", enabled: true, backend: "model", model: "local/m", rulesFiles: [ruleFile] },
            ],
          },
          modelsConfig: {
            providers: {
              local: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" },
            },
          },
          fetchImpl: async () => new Response("server boom", { status: 500 }),
        },
      );

      assert.deepEqual(postRes, {});
      const errNotice = handlePreInvocation(
        { conversationId: "conv-err" },
        { uiQueueDir: path.join(tmpDir, "ui-queue-err") },
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> };
      const errMd = errNotice.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "";
      assert.equal(errNotice.injectSteps?.[0]?.systemMessage?.systemMessage, "");
      assert.match(errMd, /^<details>\n<summary>ℹ️ <strong>Tool Supervisor<\/strong> · <code>app\.ts<\/code> · 审查异常已放行（1\/1 组失败）· \d+\.\ds<\/summary>/);
      assert.match(errMd, /- \*\*ts-rule\*\*：`Model HTTP 500/);
      assert.match(errMd, /\n\n<\/details>$/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits passed status, batches multi-file notices, and respects showUiStatus=false", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ts-ui-batch-"));
    const runEditReview = async (
      convId: string,
      filePath: string,
      callId: string,
      content: string,
      deps: Parameters<typeof handlePostToolUse>[1],
    ): Promise<void> => {
      handlePreToolUse({ conversationId: convId, cwd: tmpDir, toolCall: { id: callId, args: { Path: filePath } } });
      writeFileSync(filePath, content);
      await handlePostToolUse(
        { conversationId: convId, cwd: tmpDir, toolCall: { id: callId, name: "edit_file", args: { Path: filePath } } },
        deps,
      );
    };
    try {
      const uiQueueDir = path.join(tmpDir, "ui-queue");
      const ruleFile = path.join(tmpDir, "ts.md");
      const [fileA, fileB, fileC] = ["a.ts", "b.ts", "c.ts"].map((name) => path.join(tmpDir, name));
      writeFileSync(ruleFile, "---\nfilePatterns:\n  - \"**/*.ts\"\n---\nRule body.");
      for (const file of [fileA, fileB, fileC]) writeFileSync(file, "const v = 1;\n");

      const convId = "conv-batch";
      const baseDeps = {
        disableLog: true,
        uiQueueDir,
        modelsConfig: {
          providers: {
            local: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" as const },
          },
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"passed":true,"summary":"ok","findings":[]}' } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      };
      const passConfig = {
        enabled: true,
        showUiStatus: true,
        timeoutMs: 5000,
        maxConcurrency: 2,
        maxRuleLines: 100,
        maxFileContextChars: 8000,
        reviewers: [{ name: "ts-rule", enabled: true, backend: "model", model: "local/m", rulesFiles: [ruleFile] }],
      };

      await runEditReview(convId, fileA, "c1", "const v = 2;\n", { ...baseDeps, supervisorConfig: passConfig });
      await runEditReview(convId, fileB, "c2", "const v = 2;\n", { ...baseDeps, supervisorConfig: passConfig });
      await runEditReview(convId, fileC, "c3", "const v = 2;\n", { ...baseDeps, supervisorConfig: { ...passConfig, showUiStatus: false } });

      const batchNotice = handlePreInvocation({ conversationId: convId }, { uiQueueDir }) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }>;
      };
      const md = batchNotice.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "";
      const lines = md.split("\n");
      assert.equal(lines.length, 3);
      assert.equal(lines[0], "> **Tool Supervisor** · 全部通过（2 个文件） · `local/m`");
      assert.match(lines[1], /^> - ✅ \[a\.ts\]\(file:\/\/.*a\.ts\) · 通过 · 1 组 · \d+\.\ds$/);
      assert.match(lines[2], /^> - ✅ \[b\.ts\]\(file:\/\/.*b\.ts\) · 通过 · 1 组 · \d+\.\ds$/);
      assert.doesNotMatch(md, /c\.ts/);
      assert.deepEqual(handlePreInvocation({ conversationId: convId }, { uiQueueDir }), {});
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders mixed passed blockquote + expandable details, escapes HTML, and truncates >3 rules", (): void => {
    const markdown = formatUiStatusMarkdown([
      {
        filePath: "svc-a/index.ts",
        absolutePath: "/repo/svc-a/index.ts",
        status: "passed",
        reviewerCount: 2,
        findingCount: 0,
        errorCount: 0,
        models: ["local/m"],
        durationMs: 1200,
        createdAt: Date.now(),
      },
      {
        filePath: "svc-b/index.ts",
        absolutePath: "/repo/svc-b/index.ts",
        status: "issues",
        reviewerCount: 4,
        findingCount: 4,
        errorCount: 0,
        models: ["local/m"],
        durationMs: 2400,
        createdAt: Date.now(),
        issues: [
          {
            reviewerName: "ts-group",
            model: "local/m",
            summary: "4 issues",
            findings: [
              { line: 10, ruleGroup: "rule<1>", message: "Fix 1" },
              { line: 20, ruleGroup: "rule-2", message: "Fix 2" },
              { line: 30, ruleGroup: "rule-3", message: "Fix 3" },
              { line: 40, ruleGroup: "rule-4", message: "Fix 4" },
            ],
          },
        ],
      },
    ]);
    assert.match(markdown, /^> ✅ \*\*Tool Supervisor\*\* · \[svc-a\/index\.ts\]\(file:\/\/\/repo\/svc-a\/index\.ts\) · 通过 · 2 组 · `local\/m` · 1\.2s\n\n<details>/);
    assert.match(markdown, /<code>rule&lt;1&gt;<\/code>、<code>rule-2<\/code>、<code>rule-3<\/code> 等 4 项/);
    assert.match(markdown, /\[L10\]\(file:\/\/\/repo\/svc-b\/index\.ts#L10\) `\[rule<1>\]` Fix 1/);
  });
});
