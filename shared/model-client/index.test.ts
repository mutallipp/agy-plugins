import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  callModel,
  parseModelRef,
  resolveApiKey,
  validateBaseUrl,
  type AgyModelsConfig,
} from "./index.ts";

describe("model-client helpers", () => {
  it("parses provider/modelId references including nested slashes", () => {
    assert.deepEqual(parseModelRef("ollama/qwen2.5-coder:14b"), {
      provider: "ollama",
      modelId: "qwen2.5-coder:14b",
    });
    assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet"), {
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet",
    });
    assert.throws(() => parseModelRef("no-slash"));
    assert.throws(() => parseModelRef("/missing-provider"));
    assert.throws(() => parseModelRef("missing-model/"));
  });

  it("validates baseUrl protocols and rejects embedded credentials", () => {
    assert.equal(validateBaseUrl("https://api.example.com/v1").hostname, "api.example.com");
    assert.equal(validateBaseUrl("http://127.0.0.1:11434/v1").hostname, "127.0.0.1");
    assert.equal(validateBaseUrl("http://localhost:3425/v1").hostname, "localhost");
    assert.equal(validateBaseUrl("http://[::1]:8080/v1").hostname, "[::1]");
    assert.throws(() => validateBaseUrl("http://api.example.com/v1"));
    assert.throws(() => validateBaseUrl("https://user:pass@api.example.com/v1"));
    assert.throws(() => validateBaseUrl("https://api.example.com/v1?key=abc"));
  });

  it("prefers apiKeyEnv over inline apiKey", () => {
    assert.equal(
      resolveApiKey({ baseUrl: "https://x.test/v1", api: "openai-chat", apiKey: "inline", apiKeyEnv: "MY_KEY" }, { MY_KEY: "from-env" }),
      "from-env",
    );
    assert.equal(
      resolveApiKey({ baseUrl: "https://x.test/v1", api: "openai-chat", apiKey: "inline", apiKeyEnv: "MY_KEY" }, {}),
      "inline",
    );
  });
});

describe("callModel protocol adapters", () => {
  it("calls openai-responses and extracts output[].content[].text", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    const config: AgyModelsConfig = {
      defaultModel: "local-gw/lite",
      providers: {
        "local-gw": {
          baseUrl: "http://127.0.0.1:3425/v1",
          api: "openai-responses",
          apiKeyEnv: "LOCAL_GW_KEY",
        },
      },
    };

    const result = await callModel({
      prompt: "Review diff",
      systemPrompt: "Return JSON",
      config,
      env: { LOCAL_GW_KEY: "secret-123" },
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedAuth = (init?.headers as Record<string, string>).authorization;
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: '{"passed":true,"summary":"ok","findings":[]}' }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    assert.equal(capturedUrl, "http://127.0.0.1:3425/v1/responses");
    assert.equal(capturedAuth, "Bearer secret-123");
    assert.equal(capturedBody.model, "lite");
    assert.equal(capturedBody.input, "Review diff");
    assert.equal(capturedBody.instructions, "Return JSON");
    assert.equal(result.text, '{"passed":true,"summary":"ok","findings":[]}');
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5 });
  });

  it("calls openai-completions and extracts choices[0].message.content", async () => {
    let capturedUrl = "";
    const config: AgyModelsConfig = {
      providers: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          apiKey: "ollama",
        },
      },
    };

    const result = await callModel({
      model: "ollama/qwen2.5-coder:14b",
      prompt: "Say hi",
      config,
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "hi" } }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    assert.equal(capturedUrl, "http://127.0.0.1:11434/v1/chat/completions");
    assert.equal(result.text, "hi");
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 1 });
  });

  it("calls anthropic-messages with x-api-key and anthropic-version", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const config: AgyModelsConfig = {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com/v1",
          api: "anthropic-messages",
          apiKeyEnv: "ANTHROPIC_API_KEY",
        },
      },
    };

    const result = await callModel({
      model: "anthropic/claude-sonnet",
      prompt: "Check",
      config,
      env: { ANTHROPIC_API_KEY: "ant-key" },
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers as Record<string, string>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "looks good" }],
            usage: { input_tokens: 8, output_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
    assert.equal(capturedHeaders["x-api-key"], "ant-key");
    assert.equal(capturedHeaders["anthropic-version"], "2023-06-01");
    assert.equal(result.text, "looks good");
  });

  it("aborts cleanly on timeout", async () => {
    const config: AgyModelsConfig = {
      providers: {
        slow: { baseUrl: "http://127.0.0.1:9999/v1", api: "openai-chat" },
      },
    };

    await assert.rejects(
      callModel({
        model: "slow/m",
        prompt: "hi",
        timeoutMs: 30,
        config,
        fetchImpl: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
      /aborted|timed out/i,
    );
  });
});
