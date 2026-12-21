/**
 * Non-Gemini LLM adapters (Step 2): Claude (Anthropic Messages API) and
 * one OpenAI-compatible adapter covering OpenAI / Groq / DeepSeek.
 * No local model: every adapter is a cloud HTTPS API with the user's
 * own (BYO) key, sent only in a header, redacted from all errors.
 *
 * Tool names: Guardko ids are dotted (kella.block_ip); Claude/OpenAI
 * require ^[a-zA-Z0-9_-]{1,64}$, so ids map to kella__block_ip at the
 * adapter edge and back before catalog validation in the router.
 */
import { ALL_TOOLS } from "@guardko/contracts";
import type { FetchImpl } from "./httpClient.js";
import { redactSensitive, safeErrorMessage } from "./redact.js";
import type { ChatMessage } from "./state.js";

export type LlmProviderId = "gemini" | "claude" | "openai" | "groq" | "deepseek";
export const LLM_PROVIDERS: readonly LlmProviderId[] =
  ["gemini", "claude", "openai", "groq", "deepseek"];

export interface ProviderDefaults {
  readonly baseUrl: string;
  readonly smallModel: string;
  readonly bigModel: string;
  readonly keyEnv: readonly string[];
}

export const PROVIDER_DEFAULTS: Readonly<Record<LlmProviderId, ProviderDefaults>> = {
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    smallModel: "gemini-3.5-flash-lite",
    bigModel: "gemini-3.8-flash",
    keyEnv: ["GEMINI_API_KEY"],
  },
  claude: {
    baseUrl: "https://api.anthropic.com/v1",
    smallModel: "claude-haiku-4-5",
    bigModel: "claude-sonnet-4-5",
    keyEnv: ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"],
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    smallModel: "gpt-5-mini",
    bigModel: "gpt-5",
    keyEnv: ["OPENAI_API_KEY"],
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    smallModel: "llama-3.1-8b-instant",
    bigModel: "llama-3.3-70b-versatile",
    keyEnv: ["GROQ_API_KEY"],
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    smallModel: "deepseek-chat",
    bigModel: "deepseek-reasoner",
    keyEnv: ["DEEPSEEK_API_KEY"],
  },
};

/** kella.block_ip -> kella__block_ip (Claude/OpenAI-safe). */
export function encodeToolName(toolId: string): string {
  return toolId.replaceAll(".", "__");
}

/** Inverse of encodeToolName; unknown names pass through for DENY. */
export function decodeToolName(name: string): string {
  const known = ALL_TOOLS.find((t) => encodeToolName(t.id) === name);
  return known ? known.id : name;
}

export interface AdapterToolCall {
  readonly id: string;
  readonly name: string; // decoded Guardko tool id (or unknown raw name)
  readonly args: unknown;
}

export interface AdapterTurn {
  readonly text: string;
  readonly toolCalls: readonly AdapterToolCall[];
  /** Opaque provider message to echo back with tool results. */
  readonly echo: unknown;
}

export interface AdapterRequest {
  readonly systemPrompt: string;
  readonly history: readonly ChatMessage[];
  readonly message: string;
  /** Prior turns of this reply: echo + tool results, in order. */
  readonly rounds: readonly {
    readonly echo: unknown;
    readonly results: readonly {
      readonly id: string;
      readonly name: string;
      readonly result: Record<string, unknown>;
    }[];
  }[];
}

export interface LlmAdapter {
  readonly provider: LlmProviderId;
  generate(model: string, request: AdapterRequest, timeoutMs: number): Promise<AdapterTurn>;
}

type JsonRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_HISTORY = 12;
const MAX_HISTORY_CHARS = 2_000;

function toolSchema(): { properties: JsonRecord; required: string[] }[] {
  return ALL_TOOLS.map((tool) => {
    const properties: JsonRecord = {};
    for (const param of [...tool.requiredParams, ...(tool.optionalParams ?? [])]) {
      properties[param] = param === "operation"
        ? { type: "string", enum: ["backup", "update"] }
        : { type: "string", description: `${param} for ${tool.id}` };
    }
    return { properties, required: [...tool.requiredParams] };
  });
}

function toolDescription(index: number): string {
  const tool = ALL_TOOLS[index]!;
  return `${tool.description} Risk tier: ${tool.risk}.` +
    (tool.risk === "CONFIRMED"
      ? " Creates a human approval card; does not execute until the human confirms."
      : "");
}

/** POST JSON with timeout, redirect refusal, size cap, key redaction. */
async function postJson(input: {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchImpl;
  readonly label: string;
}): Promise<JsonRecord> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await input.fetchImpl(input.url, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: { "content-type": "application/json", ...input.headers },
      body: JSON.stringify(input.body),
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`${input.label} redirect refused (HTTP ${response.status})`);
    }
    const text = await readCappedBody(response, input.label);
    if (!response.ok) {
      throw new Error(
        `${input.label} HTTP ${response.status}: ` +
        redactSensitive(text, [input.apiKey]).slice(0, 200));
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error(`${input.label} returned invalid JSON`);
    return parsed;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${input.label} request timed out after ${input.timeoutMs}ms`);
    }
    const message = safeErrorMessage(error);
    if (message.startsWith(`${input.label} `)) throw error;
    throw new Error(
      `${input.label} request failed: ${redactSensitive(message, [input.apiKey])}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Stream the body with a hard byte cap; never buffer unbounded. */
async function readCappedBody(
  response: Response, label: string,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error(`${label} response exceeded ${MAX_RESPONSE_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* cancelled */ }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function historyMessages(
  history: readonly ChatMessage[],
): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const entry of history.slice(-MAX_HISTORY)) {
    const content = entry.text.slice(0, MAX_HISTORY_CHARS);
    if (!content.trim()) continue;
    const role = entry.role === "assistant" ? "assistant" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${content}`;
    else out.push({ role, content });
  }
  while (out.length && out[0]!.role !== "user") out.shift();
  return out;
}

export interface AdapterOptions {
  readonly provider: Exclude<LlmProviderId, "gemini">;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly fetchImpl?: FetchImpl;
}

/** Claude + OpenAI-compatible adapters behind one interface. */
export class HttpLlmAdapter implements LlmAdapter {
  readonly provider: Exclude<LlmProviderId, "gemini">;
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetchImpl: FetchImpl;

  constructor(options: AdapterOptions) {
    this.provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  async generate(
    model: string, request: AdapterRequest, timeoutMs: number,
  ): Promise<AdapterTurn> {
    return this.provider === "claude"
      ? this.#claude(model, request, timeoutMs)
      : this.#openAiCompatible(model, request, timeoutMs);
  }

  async #claude(
    model: string, request: AdapterRequest, timeoutMs: number,
  ): Promise<AdapterTurn> {
    const raw: JsonRecord[] = [
      ...historyMessages(request.history),
      { role: "user", content: request.message },
    ];
    for (const round of request.rounds) {
      raw.push({ role: "assistant", content: round.echo });
      raw.push({
        role: "user",
        content: round.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: JSON.stringify(r.result),
        })),
      });
    }
    // Anthropic rejects consecutive same-role messages: merge them,
    // normalising string content to text blocks when merging.
    const messages: JsonRecord[] = [];
    const asBlocks = (content: unknown): JsonRecord[] =>
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : (content as JsonRecord[]);
    for (const entry of raw) {
      const last = messages[messages.length - 1];
      if (last && last.role === entry.role) {
        last.content = [...asBlocks(last.content), ...asBlocks(entry.content)];
      } else {
        messages.push({ ...entry });
      }
    }
    while (messages.length && messages[0]!.role !== "user") messages.shift();
    const schemas = toolSchema();
    const parsed = await postJson({
      url: `${this.#baseUrl}/messages`,
      headers: {
        "x-api-key": this.#apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model,
        max_tokens: 512,
        temperature: 0.3,
        system: request.systemPrompt,
        messages,
        tools: ALL_TOOLS.map((tool, i) => ({
          name: encodeToolName(tool.id),
          description: toolDescription(i),
          input_schema: {
            type: "object",
            properties: schemas[i]!.properties,
            ...(schemas[i]!.required.length
              ? { required: schemas[i]!.required } : {}),
          },
        })),
      },
      apiKey: this.#apiKey, timeoutMs, fetchImpl: this.#fetchImpl, label: "Claude",
    });
    const blocks = Array.isArray(parsed.content) ? parsed.content.filter(isRecord) : [];
    const text = blocks
      .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("").trim();
    const toolCalls = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => ({
        id: typeof b.id === "string" ? b.id : "",
        name: decodeToolName(typeof b.name === "string" ? b.name : ""),
        args: b.input ?? {},
      }));
    if (!text && toolCalls.length === 0) {
      throw new Error("Claude returned no usable reply");
    }
    return { text, toolCalls, echo: blocks };
  }

  async #openAiCompatible(
    model: string, request: AdapterRequest, timeoutMs: number,
  ): Promise<AdapterTurn> {
    const label = this.provider === "openai" ? "OpenAI"
      : this.provider === "groq" ? "Groq" : "DeepSeek";
    const messages: JsonRecord[] = [
      { role: "system", content: request.systemPrompt },
      ...historyMessages(request.history),
      { role: "user", content: request.message },
    ];
    for (const round of request.rounds) {
      messages.push(round.echo as JsonRecord);
      for (const r of round.results) {
        messages.push({
          role: "tool",
          tool_call_id: r.id,
          content: JSON.stringify(r.result),
        });
      }
    }
    const schemas = toolSchema();
    const parsed = await postJson({
      url: `${this.#baseUrl}/chat/completions`,
      headers: { authorization: `Bearer ${this.#apiKey}` },
      body: {
        model,
        max_tokens: 512,
        temperature: 0.3,
        messages,
        tools: ALL_TOOLS.map((tool, i) => ({
          type: "function",
          function: {
            name: encodeToolName(tool.id),
            description: toolDescription(i),
            parameters: {
              type: "object",
              properties: schemas[i]!.properties,
              ...(schemas[i]!.required.length
                ? { required: schemas[i]!.required } : {}),
            },
          },
        })),
      },
      apiKey: this.#apiKey, timeoutMs, fetchImpl: this.#fetchImpl, label,
    });
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : {};
    const message = isRecord(first.message) ? first.message : {};
    const text = typeof message.content === "string" ? message.content.trim() : "";
    const rawCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.filter(isRecord) : [];
    const toolCalls = rawCalls.map((call) => {
      const fn = isRecord(call.function) ? call.function : {};
      let args: unknown = {};
      if (typeof fn.arguments === "string" && fn.arguments.trim()) {
        try { args = JSON.parse(fn.arguments); } catch { args = { __invalid: fn.arguments }; }
      }
      return {
        id: typeof call.id === "string" ? call.id : "",
        name: decodeToolName(typeof fn.name === "string" ? fn.name : ""),
        args,
      };
    });
    if (!text && toolCalls.length === 0) {
      throw new Error(`${label} returned no usable reply`);
    }
    return {
      text,
      toolCalls,
      echo: {
        role: "assistant",
        content: text || null,
        ...(rawCalls.length ? { tool_calls: rawCalls } : {}),
      },
    };
  }
}
