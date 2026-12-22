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
import { handlePreToolUse } from "../scripts/pre-tool.ts";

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
          supervisorConfig: {
            enabled: true,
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
          supervisorConfig: {
            enabled: true,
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
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
