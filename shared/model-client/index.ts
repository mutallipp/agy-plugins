import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** 支持的模型 HTTP 协议类型。 */
export type ModelApiType =
  | "openai-responses"
  | "openai-completions"
  | "openai-chat"
  | "anthropic-messages";

/** 单个模型 Provider 的连接配置。 */
export interface ProviderConfig {
  baseUrl: string;
  api: ModelApiType;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

/** 全局共享模型注册表配置（默认 ~/.gemini/config/agy-models.json）。 */
export interface AgyModelsConfig {
  defaultModel?: string;
  providers: Record<string, ProviderConfig>;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface ModelCallOptions {
  /** 形如 "provider/modelId" 的模型引用；省略时回退到 config.defaultModel。 */
  model?: string;
  prompt: string;
  /** 可选系统提示词。 */
  systemPrompt?: string;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 直接传入配置对象（跳过读盘，方便测试或调用方缓存）。 */
  config?: AgyModelsConfig;
  /** 自定义注册表路径（默认读 AGY_MODELS_PATH 或 ~/.gemini/config/agy-models.json）。 */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface ModelCallResult {
  provider: string;
  modelId: string;
  api: ModelApiType;
  text: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOKENS = 2048;
const ANTHROPIC_VERSION = "2023-06-01";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SUPPORTED_APIS = new Set<ModelApiType>([
  "openai-responses",
  "openai-completions",
  "openai-chat",
  "anthropic-messages",
]);

/** 展开路径开头的 ~ 或 ~/。 */
export function expandHome(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

/** 返回默认模型注册表路径。 */
export function getDefaultModelsPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGY_MODELS_PATH?.trim();
  if (fromEnv) return expandHome(fromEnv);
  return path.join(os.homedir(), ".gemini", "config", "agy-models.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** 校验并解析 Provider baseUrl：仅允许 https 或回环地址 http，禁止内嵌凭据。 */
export function validateBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${baseUrl}`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  const protocolOk = url.protocol === "https:" || (url.protocol === "http:" && isLoopback);
  if (!protocolOk) {
    throw new Error(`Unsupported baseUrl protocol for ${url.hostname}: only https or loopback http is allowed`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`Provider baseUrl must not contain credentials, query, or hash: ${url.origin}${url.pathname}`);
  }
  return url;
}

/** 加载并校验模型注册表 JSON 文件。 */
export function loadModelsConfig(filePath?: string, env: NodeJS.ProcessEnv = process.env): AgyModelsConfig {
  const resolvedPath = filePath ? expandHome(filePath) : getDefaultModelsPath(env);
  const raw = readFileSync(resolvedPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Models config must be a JSON object: ${resolvedPath}`);
  }

  const rawProviders = parsed.providers;
  if (!isRecord(rawProviders)) {
    throw new Error(`Models config is missing a valid "providers" object: ${resolvedPath}`);
  }

  const providers: Record<string, ProviderConfig> = Object.create(null);
  for (const [name, entry] of Object.entries(rawProviders)) {
    if (!isRecord(entry)) {
      throw new Error(`Provider "${name}" must be an object`);
    }
    const baseUrl = nonEmptyString(entry.baseUrl);
    if (!baseUrl) {
      throw new Error(`Provider "${name}" is missing "baseUrl"`);
    }
    const api = nonEmptyString(entry.api) as ModelApiType | undefined;
    if (!api || !SUPPORTED_APIS.has(api)) {
      throw new Error(`Provider "${name}" has unsupported api "${String(entry.api)}"`);
    }

    const headers: Record<string, string> = Object.create(null);
    if (isRecord(entry.headers)) {
      for (const [key, value] of Object.entries(entry.headers)) {
        if (typeof value === "string") headers[key] = value;
      }
    }

    providers[name] = {
      baseUrl,
      api,
      ...(nonEmptyString(entry.apiKey) ? { apiKey: nonEmptyString(entry.apiKey) } : {}),
      ...(nonEmptyString(entry.apiKeyEnv) ? { apiKeyEnv: nonEmptyString(entry.apiKeyEnv) } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  const defaultModel = nonEmptyString(parsed.defaultModel);
  return {
    ...(defaultModel ? { defaultModel } : {}),
    providers,
  };
}

/** 将 "provider/modelId" 拆分为 provider 和 modelId（允许 modelId 内包含 "/"）。 */
export function parseModelRef(ref: string): ModelRef {
  const trimmed = ref.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    throw new Error(`Model reference must use "provider/modelId" format, got "${ref}"`);
  }
  return {
    provider: trimmed.slice(0, slashIndex).trim(),
    modelId: trimmed.slice(slashIndex + 1).trim(),
  };
}

/** 解析 Provider API Key：优先读 apiKeyEnv 环境变量，再读 inline apiKey。 */
export function resolveApiKey(provider: ProviderConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (provider.apiKeyEnv) {
    const fromEnv = env[provider.apiKeyEnv]?.trim();
    if (fromEnv) return fromEnv;
  }
  return provider.apiKey?.trim() || undefined;
}

function buildEndpointUrl(baseUrl: string, suffix: string): string {
  const url = validateBaseUrl(baseUrl);
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  url.pathname = normalizedPath.endsWith(suffix) ? normalizedPath : `${normalizedPath}${suffix}`;
  return url.toString();
}

function toTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function extractResponsesText(payload: unknown): string {
  if (!isRecord(payload)) {
    throw new Error("Invalid responses API payload: expected JSON object");
  }
  if (typeof payload.output_text === "string" && payload.output_text.length > 0) {
    return payload.output_text;
  }
  const chunks: string[] = [];
  if (Array.isArray(payload.output)) {
    for (const item of payload.output) {
      if (!isRecord(item) || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!isRecord(part)) continue;
        if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
          chunks.push(part.text);
        }
      }
    }
  }
  if (chunks.length > 0) return chunks.join("\n");
  throw new Error("Responses API payload contained no text output");
}

function extractChatCompletionsText(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new Error("Invalid chat completions payload: missing choices");
  }
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new Error("Invalid chat completions payload: missing choice message");
  }
  const content = first.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .filter((part): part is Record<string, unknown> => isRecord(part) && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("\n");
    if (text.length > 0) return text;
  }
  throw new Error("Chat completions payload contained no text content");
}

function extractAnthropicText(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.content)) {
    throw new Error("Invalid Anthropic messages payload: missing content array");
  }
  const text = payload.content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n");
  if (text.length > 0) return text;
  throw new Error("Anthropic messages payload contained no text content");
}

function extractUsage(payload: unknown): ModelCallResult["usage"] | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined;
  const usage = payload.usage;
  const inputTokens = toTokenCount(usage.input_tokens ?? usage.prompt_tokens);
  const outputTokens = toTokenCount(usage.output_tokens ?? usage.completion_tokens);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

/** 根据 Provider 协议构造 HTTP 请求。 */
function buildRequest(
  provider: ProviderConfig,
  modelId: string,
  options: ModelCallOptions,
  env: NodeJS.ProcessEnv,
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const apiKey = resolveApiKey(provider, env);
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(provider.headers ?? {}),
  };

  if (provider.api === "openai-responses") {
    return {
      url: buildEndpointUrl(provider.baseUrl, "/responses"),
      headers: {
        ...baseHeaders,
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: {
        model: modelId,
        input: options.prompt,
        ...(options.systemPrompt ? { instructions: options.systemPrompt } : {}),
        max_output_tokens: maxTokens,
      },
    };
  }

  if (provider.api === "openai-completions" || provider.api === "openai-chat") {
    const messages = [
      ...(options.systemPrompt ? [{ role: "system", content: options.systemPrompt }] : []),
      { role: "user", content: options.prompt },
    ];
    return {
      url: buildEndpointUrl(provider.baseUrl, "/chat/completions"),
      headers: {
        ...baseHeaders,
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: {
        model: modelId,
        messages,
        max_tokens: maxTokens,
      },
    };
  }

  return {
    url: buildEndpointUrl(provider.baseUrl, "/messages"),
    headers: {
      ...baseHeaders,
      "anthropic-version": ANTHROPIC_VERSION,
      ...(apiKey ? { "x-api-key": apiKey } : {}),
    },
    body: {
      model: modelId,
      max_tokens: maxTokens,
      ...(options.systemPrompt ? { system: options.systemPrompt } : {}),
      messages: [{ role: "user", content: options.prompt }],
    },
  };
}

/** 调用全局注册表中配置的任意模型。 */
export async function callModel(options: ModelCallOptions): Promise<ModelCallResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const config = options.config ?? loadModelsConfig(options.configPath, env);
  const modelString = nonEmptyString(options.model) ?? config.defaultModel;
  if (!modelString) {
    throw new Error("No model specified and no defaultModel configured in agy-models.json");
  }

  const { provider: providerName, modelId } = parseModelRef(modelString);
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  if (!provider) {
    throw new Error(`Model provider "${providerName}" is not configured in agy-models.json`);
  }

  const request = buildRequest(provider, modelId, options, env);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Model request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetchImpl(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const snippet = errText.replace(/\s+/g, " ").trim().slice(0, 240);
      throw new Error(`Model HTTP ${response.status} from ${providerName}/${modelId}${snippet ? `: ${snippet}` : ""}`);
    }

    const payload: unknown = await response.json();
    const text =
      provider.api === "openai-responses"
        ? extractResponsesText(payload)
        : provider.api === "anthropic-messages"
          ? extractAnthropicText(payload)
          : extractChatCompletionsText(payload);

    const usage = extractUsage(payload);
    return {
      provider: providerName,
      modelId,
      api: provider.api,
      text,
      ...(usage ? { usage } : {}),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}
