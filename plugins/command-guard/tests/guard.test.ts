import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createEmptyConfig, loadCommandGuardConfig } from "../scripts/config.ts";
import { evaluateCommand, evaluateHookPayload } from "../scripts/guard.ts";

describe("command-guard maven rule", () => {
  it("blocks direct Maven invocations and allows pure version checks", () => {
    assert.equal(evaluateCommand("mvn test", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("./mvnw verify", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("JAVA_HOME=/jdk mvn compile", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("echo $(mvn dependency:tree)", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("mvn -v", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("mvn --version", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("echo 'mvn test'", createEmptyConfig()).decision, "allow");
  });
});

describe("command-guard node rule", () => {
  it("blocks direct Node toolchain calls and allows version / inline flags", () => {
    assert.equal(evaluateCommand("npm test", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("pnpm run build", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("npx tsc --noEmit", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand('bash -c "npm test"', createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("./node_modules/.bin/eslint src", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("node scripts/foo.js", createEmptyConfig()).decision, "deny");

    assert.equal(evaluateCommand("node -v", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("pnpm --version", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("node -e 'console.log(1)'", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("node -p 'process.platform'", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("echo 'npm test'", createEmptyConfig()).decision, "allow");
  });
});

describe("command-guard danger rule & precedence", () => {
  it("blocks cat write, sed -i, home search, and root search", () => {
    assert.equal(evaluateCommand("cat > a.txt <<EOF\nhi\nEOF", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("sed -i 's/a/b/g' src/app.ts", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("sed -i 's/a/b/g' /tmp/test.txt", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("find / -name foo", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("ls ~", createEmptyConfig()).decision, "deny");
    assert.equal(evaluateCommand("cat a.txt > /dev/null", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("rg foo src/", createEmptyConfig()).decision, "allow");
  });

  it("forces confirmation for chown, dd to device, mkfs, and fork bomb", () => {
    assert.equal(evaluateCommand("chown root:root /etc/hosts", createEmptyConfig()).decision, "force_ask");
    assert.equal(evaluateCommand("dd if=/dev/zero of=/dev/sda", createEmptyConfig()).decision, "force_ask");
    assert.equal(evaluateCommand("dd if=/dev/zero of=/dev/null", createEmptyConfig()).decision, "allow");
    assert.equal(evaluateCommand("mkfs.ext4 /dev/sdb1", createEmptyConfig()).decision, "force_ask");
    assert.equal(evaluateCommand(":(){ :|:& };:", createEmptyConfig()).decision, "force_ask");
  });

  it("ensures deny strictly overrides force_ask in compound commands", () => {
    const result = evaluateCommand("chown root:root /etc/hosts && find / -name x", createEmptyConfig());
    assert.equal(result.decision, "deny");
  });
});

describe("command-guard config overrides & extraRules", () => {
  it("supports disabledRules, custom reasons, and extraRules loaded from JSON", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-test-"));
    try {
      const cfgPath = path.join(tmpDir, "command-guard.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          disabledRules: ["node"],
          reasons: { maven: "Use java-build instead!" },
          extraRules: [
            {
              id: "deploy-confirm",
              pattern: "\\bdeploy-cli\\s+exec\\b.*--confirm",
              decision: "force_ask",
              reason: "Confirm deploy write",
            },
            {
              id: "bad-regex",
              pattern: "[unclosed",
              decision: "deny",
              reason: "Should be ignored",
            },
          ],
        }),
        "utf8",
      );

      const cfg = loadCommandGuardConfig(cfgPath);
      assert.equal(evaluateCommand("npm test", cfg).decision, "allow");
      const mvnRes = evaluateCommand("mvn compile", cfg);
      assert.equal(mvnRes.decision, "deny");
      if (mvnRes.decision === "deny") {
        assert.equal(mvnRes.reason, "Use java-build instead!");
      }
      const extraRes = evaluateCommand("deploy-cli exec op --confirm code", cfg);
      assert.equal(extraRes.decision, "force_ask");
      assert.equal(evaluateCommand("echo 'deploy-cli exec --confirm'", cfg).decision, "allow");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ignores non-run_command tool calls", () => {
    assert.equal(
      evaluateHookPayload({ toolCall: { name: "read_file", args: { Path: "/etc/hosts" } } }, createEmptyConfig()).decision,
      "allow",
    );
  });
});
