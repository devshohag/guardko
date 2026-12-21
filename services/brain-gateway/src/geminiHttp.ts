/**
 * Gemini generateContent transport: one POST, redirect refused, response
 * size capped, API key only in the x-goog-api-key header. The timeout
 * deadline covers the whole exchange — connect/headers AND the
 * response-body read — by racing the abort signal against both the fetch
 * and every body chunk, so a stream that stalls after headers (or a
 * fetch implementation that ignores the signal) cannot hang chat.
 */
import type { FetchImpl } from "./httpClient.js";
import { redactSensitive, safeErrorMessage } from "./redact.js";

const MAX_RESPONSE_BYTES = 256 * 1024;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface GeminiGenerateInput {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchImpl;
  readonly systemPrompt?: string;
  readonly contents: JsonRecord[];
  readonly functionDeclarations: JsonRecord[];
  /** TTS audio is far larger than chat JSON; caller raises the cap. */
  readonly maxResponseBytes?: number;
  readonly generationConfig?: JsonRecord;
}

const TRANSIENT_HTTP = /Gemini HTTP (429|500|502|503|504)\b/;
/** One retry on transient provider failure (429/5xx) inside the
 *  caller's timeout budget — a single quota/overload blip must not
 *  surface as "AI model fail" while the next message works. */
export async function generateGeminiContent(
  input: GeminiGenerateInput,
): Promise<{ content: JsonRecord; parts: JsonRecord[] }> {
  const started = Date.now();
  try {
    return await generateOnce(input);
  } catch (error) {
    const remaining = input.timeoutMs - (Date.now() - started);
    if (!TRANSIENT_HTTP.test(safeErrorMessage(error)) || remaining < 1_500) {
      throw error;
    }
    await new Promise((r) => setTimeout(r, Math.min(700, remaining / 4)));
    return generateOnce({ ...input,
      timeoutMs: Math.max(1_000, input.timeoutMs - (Date.now() - started)) });
  }
}

async function generateOnce(
  input: GeminiGenerateInput,
): Promise<{ content: JsonRecord; parts: JsonRecord[] }> {
  const url =
    `${input.baseUrl}/models/${encodeURIComponent(input.model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(
      new Error(`Gemini request timed out after ${input.timeoutMs}ms`));
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  // Guard: a rejection landing after the race settled must never surface
  // as an unhandled rejection (the race still observes the original).
  aborted.catch(() => undefined);
  let response: Response;
  let text: string;
  try {
    const fetchPromise = (async () => input.fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": input.apiKey,
      },
      body: JSON.stringify({
        ...(input.systemPrompt
          ? { systemInstruction: { parts: [{ text: input.systemPrompt }] } } : {}),
        contents: input.contents,
        ...(input.functionDeclarations.length
          ? { tools: [{ functionDeclarations: input.functionDeclarations }],
              toolConfig: { functionCallingConfig: { mode: "AUTO" } } }
          : {}),
        generationConfig: input.generationConfig ?? { temperature: 0.3, maxOutputTokens: 2048 },
      }),
    }))();
    fetchPromise.catch(() => undefined); // late-rejection guard, see above
    response = await Promise.race([fetchPromise, aborted]);
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Gemini redirect refused (HTTP ${response.status})`);
    }
    text = await readCapped(response, input.maxResponseBytes ?? MAX_RESPONSE_BYTES, aborted);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Gemini request timed out after ${input.timeoutMs}ms`);
    }
    const message = safeErrorMessage(error);
    if (message.startsWith("Gemini redirect refused") ||
        message.startsWith("Gemini response exceeded")) {
      throw error instanceof Error ? error : new Error(message);
    }
    throw new Error(
      `Gemini request failed: ${redactSensitive(message, [input.apiKey])}`);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw new Error(
      `Gemini HTTP ${response.status}: ` +
      redactSensitive(text, [input.apiKey]).slice(0, 200));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Gemini returned invalid JSON");
  }
  const root = isRecord(parsed) ? parsed : {};
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const first = isRecord(candidates[0]) ? candidates[0] : null;
  const content = first && isRecord(first.content) ? first.content : null;
  const parts = content && Array.isArray(content.parts)
    ? content.parts.filter(isRecord) : [];
  if (!content || parts.length === 0) {
    const feedback = isRecord(root.promptFeedback) ? root.promptFeedback : {};
    const reason = typeof feedback.blockReason === "string"
      ? feedback.blockReason : "no candidates";
    throw new Error(`Gemini returned no usable reply (${reason.slice(0, 80)})`);
  }
  return { content: { role: "model", parts: content.parts }, parts };
}

async function readCapped(
  response: Response,
  maxBytes: number,
  aborted: Promise<never>,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const readPromise = reader.read();
      readPromise.catch(() => undefined); // late-rejection guard
      const { done, value } = await Promise.race([readPromise, aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Gemini response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    // Best-effort cancel: never let stream cleanup extend the deadline.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* already released/cancelled */ }
  }
  return Buffer.concat(chunks).toString("utf8");
}
