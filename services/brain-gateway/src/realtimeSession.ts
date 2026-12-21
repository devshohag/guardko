/**
 * Realtime voice session core (clean-room, Mark-LVIII pattern):
 * ONE Gemini Live session hears + speaks + interrupts, instead of
 * Guardko's old transcribe -> chat -> TTS chain where every handoff
 * could stall on "শুনছি…" with no transcript.
 *
 * Behavior taken (architecture only, no code/prompt copied; source
 * is CC BY-NC): wake gate (asleep = no audio leaves the PC), echo
 * guard, native interrupt drains playback, stall watchdog +
 * reconnect keeping context (session resumption handle), model
 * ladder fallback instead of generic failure, self-describing
 * tools, outcome honesty (done/unverified/failed/ask — unverified
 * is never spoken as success), confirmation only for risky tools
 * (safe typed pc.action auto-executes via the Kella gate).
 *
 * The Gemini API key stays in the Brain: desktop streams PCM to
 * Brain over /v1/realtime, Brain holds the Live session.
 */
import { ALL_TOOLS, getTool } from "@guardko/contracts";
import { encodeToolName, decodeToolName } from "./llmAdapters.js";
import { LLM_SYSTEM_PROMPT, type LlmToolExecutor } from "./llmGemini.js";
import { redactToolResult } from "./redact.js";
import { connectWebSocketClient, type WsClient } from "./wsClient.js";

export type RealtimeState = "asleep" | "listening" | "thinking" | "speaking";
export type ToolOutcome = "done" | "unverified" | "failed" | "ask";

export interface RealtimeEvent {
  readonly type: "state" | "audio" | "transcript_in" | "transcript_out" |
    "tool" | "interrupt" | "error" | "fallback" | "ready";
  readonly state?: RealtimeState;
  readonly data?: string; // base64 PCM 24k (audio)
  readonly text?: string;
  readonly final?: boolean;
  readonly tool_id?: string;
  readonly outcome?: ToolOutcome;
  readonly model?: string;
  readonly reason?: string;
}

export interface RealtimeTransport {
  send(text: string): void;
  close(): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
}

export interface RealtimeConfig {
  readonly provider: string;
  readonly apiKey: string;
  /** Model ladder, first that completes setup wins. */
  readonly models: readonly string[];
  readonly assistantName?: string;
  readonly language?: string;
}

/** Live model ladder (env GUARDKO_LIVE_MODEL overrides the head).
 *  Native-audio first (best Bangla voice), flash-live fallback. */
export const DEFAULT_LIVE_MODELS: readonly string[] = Object.freeze([
  "gemini-2.5-flash-native-audio-preview-09-2025",
  "gemini-live-2.5-flash-preview",
  "gemini-2.0-flash-live-001",
]);

export function liveModelsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const custom = env.GUARDKO_LIVE_MODEL?.trim();
  const ladder = custom ? [custom, ...DEFAULT_LIVE_MODELS] : [...DEFAULT_LIVE_MODELS];
  return [...new Set(ladder)];
}

const LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/" +
  "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Self-describing tool declarations generated from the catalog. */
export function realtimeToolDeclarations(): Record<string, unknown>[] {
  return ALL_TOOLS.map((tool) => {
    const properties: Record<string, unknown> = {};
    for (const param of [...tool.requiredParams, ...(tool.optionalParams ?? [])]) {
      properties[param] = param === "operation"
        ? { type: "string", enum: ["backup", "update"] }
        : { type: "string", description: `${param} for ${tool.id}` };
    }
    return {
      name: encodeToolName(tool.id),
      description: tool.description +
        (tool.risk === "CONFIRMED"
          ? " Risky: creates a human approval card unless it is a safe typed pc.action (create_folder/open_app auto-execute). Never say it is done before the tool outcome says done."
          : " Safe: runs immediately."),
      parameters: { type: "object", properties, required: [...tool.requiredParams] },
    };
  });
}

export function realtimeSystemPrompt(name = "Guardko"): string {
  return LLM_SYSTEM_PROMPT +
    ` You are in a live voice conversation as ${name}: speak naturally, short spoken sentences, no markdown/lists read aloud.` +
    " Reply in the language the user speaks: Bangla/Banglish -> natural spoken Bangla (Bangla script in transcript), English -> English." +
    " Tool outcomes: done = it happened, say so briefly; ask = approval card created, tell the user to tap Confirm, do NOT say done;" +
    " failed = say plainly it did not happen and why; unverified = say you could not verify, never claim success." +
    " Safe actions (open app/browser/Gmail, create folder, read/check/search) run automatically — never ask permission for them." +
    " If the user says stop/chup/থামো, stop talking immediately.";
}

/** Gemini Live setup frame (clean-room protocol encoding). */
export function buildLiveSetup(input: {
  readonly model: string;
  readonly assistantName?: string;
  readonly resumptionHandle?: string;
}): Record<string, unknown> {
  return {
    setup: {
      model: `models/${input.model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
      systemInstruction: { parts: [{ text: realtimeSystemPrompt(input.assistantName) }] },
      tools: [{ functionDeclarations: realtimeToolDeclarations() }],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: { disabled: false },
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      },
      sessionResumption: input.resumptionHandle
        ? { handle: input.resumptionHandle } : {},
    },
  };
}

export function encodeLiveAudio(pcmBase64: string): string {
  return JSON.stringify({
    realtimeInput: { audio: { data: pcmBase64, mimeType: "audio/pcm;rate=16000" } },
  });
}
export function encodeLiveText(text: string): string {
  return JSON.stringify({ realtimeInput: { text } });
}
export function encodeToolResponse(
  id: string, name: string, outcome: ToolOutcome, detail: Record<string, unknown>,
): string {
  return JSON.stringify({
    toolResponse: {
      functionResponses: [{
        id, name,
        response: { outcome, ...detail },
      }],
    },
  });
}

/** Gate body -> honest outcome. needs_approval = ask (never done);
 *  executed+success = done; executed unknown = unverified. */
export function outcomeFromGateBody(body: Record<string, unknown>): ToolOutcome {
  if (body.needs_approval === true || body.decision === "NEEDS_APPROVAL") return "ask";
  if (body.decision === "DENY" || body.success === false || body.executed === false) {
    return "failed";
  }
  const data = body.data as Record<string, unknown> | undefined;
  if (data?.outcome === "unverified") return "unverified";
  if (data?.outcome === "failed") return "failed";
  if (body.decision === "ALLOW" && body.success === true) return "done";
  if (body.decision === "ALLOW") return "unverified";
  return "failed";
}

interface LiveServerMessage {
  setupComplete?: unknown;
  serverContent?: {
    modelTurn?: { parts?: { inlineData?: { data?: string }; text?: string }[] };
    inputTranscription?: { text?: string; finished?: boolean };
    outputTranscription?: { text?: string; finished?: boolean };
    interrupted?: boolean;
    turnComplete?: boolean;
    generationComplete?: boolean;
  };
  toolCall?: { functionCalls?: { id?: string; name?: string; args?: Record<string, unknown> }[] };
  goAway?: { timeLeft?: string };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
  error?: { message?: string; status?: string; code?: number };
}

export interface RealtimeSessionOptions {
  readonly config: RealtimeConfig;
  readonly executeTool: LlmToolExecutor;
  readonly onEvent: (event: RealtimeEvent) => void;
  /** Injectable transport (tests); default = real Gemini Live WS. */
  readonly connect?: (model: string) => Promise<RealtimeTransport>;
  readonly now?: () => number;
  /** No server message while awake for this long -> reconnect. */
  readonly stallMs?: number;
  readonly setupTimeoutMs?: number;
  readonly maxReconnects?: number;
}

const MAX_AUDIO_CHUNK_B64 = 64 * 1024; // ~1.5s of 16k PCM16
const MAX_TOOL_CALLS_PER_TURN = 4;

export class RealtimeSession {
  state: RealtimeState = "asleep";
  model: string | null = null;
  readonly #opts: RealtimeSessionOptions;
  #transport: RealtimeTransport | null = null;
  #setupDone = false;
  #closed = false;
  #ladderIndex = 0;
  #reconnects = 0;
  #resumptionHandle: string | undefined;
  #lastServerAt = 0;
  #watchdog: ReturnType<typeof setInterval> | null = null;
  #setupTimer: ReturnType<typeof setTimeout> | null = null;
  #toolCallsThisTurn = 0;
  #speakingUntil = 0; // echo guard window

  constructor(options: RealtimeSessionOptions) {
    this.#opts = options;
  }

  get awake(): boolean { return this.state !== "asleep"; }

  /** Wake gate opens: connect Live session (ladder), then listen.
   *  Asleep sessions forward ZERO audio — quota + privacy. */
  async wake(): Promise<void> {
    if (this.#closed || this.awake) return;
    const { config } = this.#opts;
    if (config.provider !== "gemini" || !config.apiKey) {
      this.#emit({ type: "fallback",
        reason: config.provider !== "gemini"
          ? "realtime voice needs a Gemini key; using classic voice pipeline"
          : "no Gemini API key configured; using classic voice pipeline" });
      return;
    }
    this.#setState("listening");
    await this.#connect();
  }

  /** Sleep: stop forwarding audio, close Live session (no quota). */
  sleep(): void {
    this.#teardownTransport();
    this.#setState("asleep");
  }

  close(): void {
    this.#closed = true;
    this.sleep();
  }

  /** Desktop mic PCM16 16k base64. Dropped while asleep (wake
   *  gate) and while the assistant is speaking (echo guard) —
   *  barge-in arrives as an explicit interrupt() from desktop
   *  VAD, which reopens the gate. */
  sendAudio(pcmBase64: string): boolean {
    if (!this.awake || !this.#setupDone || !this.#transport) return false;
    if (typeof pcmBase64 !== "string" || pcmBase64.length === 0 ||
        pcmBase64.length > MAX_AUDIO_CHUNK_B64) return false;
    if (this.state === "speaking" && this.#now() < this.#speakingUntil) return false;
    this.#transport.send(encodeLiveAudio(pcmBase64));
    return true;
  }

  sendText(text: string): boolean {
    if (!this.awake || !this.#setupDone || !this.#transport) return false;
    const clean = text.trim().slice(0, 2000);
    if (!clean) return false;
    this.#setState("thinking");
    this.#transport.send(encodeLiveText(clean));
    return true;
  }

  /** Barge-in: drain playback on desktop, reopen mic gate now.
   *  Gemini native VAD also interrupts server-side when the new
   *  audio arrives. */
  interrupt(): void {
    if (!this.awake) return;
    this.#speakingUntil = 0;
    if (this.state === "speaking") this.#setState("listening");
    this.#emit({ type: "interrupt" });
  }

  async #connect(): Promise<void> {
    const models = this.#opts.config.models;
    while (!this.#closed && this.awake && this.#ladderIndex < models.length) {
      const model = models[this.#ladderIndex] as string;
      try {
        const transport = this.#opts.connect
          ? await this.#opts.connect(model)
          : await this.#connectGemini(model);
        if (this.#closed || !this.awake) { transport.close(); return; }
        this.#transport = transport;
        this.model = model;
        this.#setupDone = false;
        transport.onMessage((text) => { void this.#onServerMessage(text); });
        transport.onClose((code, reason) => this.#onTransportClose(code, reason));
        transport.send(JSON.stringify(buildLiveSetup({
          model,
          ...(this.#opts.config.assistantName
            ? { assistantName: this.#opts.config.assistantName } : {}),
          ...(this.#resumptionHandle
            ? { resumptionHandle: this.#resumptionHandle } : {}),
        })));
        const ok = await this.#waitSetup();
        if (ok) {
          this.#reconnects = 0;
          this.#lastServerAt = this.#now();
          this.#startWatchdog();
          this.#emit({ type: "ready", model });
          this.#setState("listening");
          return;
        }
        // Setup failed/timed out on this model: ladder down.
        this.#teardownTransport();
        this.#ladderIndex++;
      } catch {
        this.#ladderIndex++;
      }
    }
    if (!this.#closed && this.awake) {
      this.#setState("asleep");
      this.#emit({ type: "fallback",
        reason: "Gemini Live session could not start on any model; using classic voice pipeline" });
    }
  }

  async #connectGemini(model: string): Promise<RealtimeTransport> {
    void model;
    const client: WsClient = await connectWebSocketClient(LIVE_WS_URL, {
      headers: { "x-goog-api-key": this.#opts.config.apiKey },
      timeoutMs: 15_000,
    });
    return client;
  }

  #waitSetup(): Promise<boolean> {
    return new Promise((resolve) => {
      const timeout = this.#opts.setupTimeoutMs ?? 12_000;
      const started = this.#now();
      const check = (): void => {
        if (this.#setupDone) return resolve(true);
        if (!this.#transport || this.#closed || !this.awake) return resolve(false);
        if (this.#now() - started > timeout) return resolve(false);
        this.#setupTimer = setTimeout(check, 25);
      };
      check();
    });
  }

  #onTransportClose(code: number, reason: string): void {
    const wasSetup = this.#setupDone;
    this.#transport = null;
    this.#setupDone = false;
    if (this.#closed || !this.awake) return;
    if (!wasSetup) return; // ladder loop in #connect handles it
    // Mid-session drop / goAway: reconnect keeping context via
    // resumption handle; bounded, then honest fallback.
    const max = this.#opts.maxReconnects ?? 3;
    if (this.#reconnects >= max) {
      this.#setState("asleep");
      this.#emit({ type: "fallback",
        reason: `realtime session dropped (${code} ${reason}`.slice(0, 160) +
          "); using classic voice pipeline" });
      return;
    }
    this.#reconnects++;
    void this.#connect();
  }

  #startWatchdog(): void {
    this.#stopWatchdog();
    const stallMs = this.#opts.stallMs ?? 45_000;
    this.#watchdog = setInterval(() => {
      if (!this.awake || !this.#setupDone) return;
      if (this.state !== "listening" &&
          this.#now() - this.#lastServerAt > stallMs) {
        // Stall: thinking/speaking with no server traffic.
        this.#teardownTransport();
        this.#onTransportClose(4000, "stall watchdog");
      }
    }, Math.min(5_000, Math.max(50, Math.floor(stallMs / 2))));
    this.#watchdog.unref?.();
  }
  #stopWatchdog(): void {
    if (this.#watchdog) clearInterval(this.#watchdog);
    this.#watchdog = null;
  }

  #teardownTransport(): void {
    this.#stopWatchdog();
    if (this.#setupTimer) clearTimeout(this.#setupTimer);
    this.#setupTimer = null;
    const transport = this.#transport;
    this.#transport = null;
    this.#setupDone = false;
    try { transport?.close(); } catch { /* already gone */ }
  }

  async #onServerMessage(text: string): Promise<void> {
    let msg: LiveServerMessage;
    try { msg = JSON.parse(text) as LiveServerMessage; } catch { return; }
    this.#lastServerAt = this.#now();
    if (msg.setupComplete !== undefined) { this.#setupDone = true; return; }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.#resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.error) {
      this.#emit({ type: "error",
        reason: String(msg.error.message ?? msg.error.status ?? "live error").slice(0, 200) });
      return;
    }
    if (msg.goAway) {
      // Server will close soon: reconnect now with resumption.
      this.#teardownTransport();
      this.#onTransportClose(4001, "goAway");
      return;
    }
    const content = msg.serverContent;
    if (content?.interrupted) {
      this.#speakingUntil = 0;
      this.#setState("listening");
      this.#emit({ type: "interrupt" });
    }
    if (content?.inputTranscription?.text) {
      this.#emit({ type: "transcript_in",
        text: content.inputTranscription.text,
        final: content.inputTranscription.finished === true });
      if (content.inputTranscription.finished) this.#setState("thinking");
    }
    if (content?.outputTranscription?.text) {
      this.#emit({ type: "transcript_out",
        text: content.outputTranscription.text,
        final: content.outputTranscription.finished === true });
    }
    for (const part of content?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        this.#setState("speaking");
        // Echo guard: own voice tail must not re-enter as user.
        this.#speakingUntil = this.#now() + 350;
        this.#emit({ type: "audio", data: part.inlineData.data });
      }
    }
    if (content?.turnComplete || content?.generationComplete) {
      this.#toolCallsThisTurn = 0;
      if (this.awake) this.#setState("listening");
    }
    for (const call of msg.toolCall?.functionCalls ?? []) {
      await this.#dispatchTool(call);
    }
  }

  async #dispatchTool(call: {
    id?: string; name?: string; args?: Record<string, unknown>;
  }): Promise<void> {
    const id = String(call.id ?? "");
    const wireName = String(call.name ?? "");
    const toolId = decodeToolName(wireName);
    const respond = (outcome: ToolOutcome, detail: Record<string, unknown>): void => {
      this.#emit({ type: "tool", tool_id: toolId, outcome });
      this.#transport?.send(encodeToolResponse(id, wireName, outcome, detail));
    };
    if (!getTool(toolId)) {
      return respond("failed", { error: `unknown tool ${toolId}` });
    }
    if (++this.#toolCallsThisTurn > MAX_TOOL_CALLS_PER_TURN) {
      return respond("failed", { error: "tool budget for this turn reached" });
    }
    const args: Record<string, string> = {};
    for (const [key, value] of Object.entries(call.args ?? {})) {
      if (typeof value === "string" || typeof value === "number" ||
          typeof value === "boolean") args[key] = String(value);
    }
    this.#setState("thinking");
    try {
      // Same Kella gate path as chat: safe typed actions auto-run
      // (LOGGED), risky register Confirm card -> outcome ask.
      const body = await this.#opts.executeTool(toolId, args);
      const outcome = outcomeFromGateBody(body);
      const detail = redactToolResult({ ...body }, [this.#opts.config.apiKey]);
      respond(outcome, JSON.parse(JSON.stringify(detail).slice(0, 6000)) as
        Record<string, unknown>);
    } catch (error) {
      respond("failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "tool failed",
      });
    }
  }

  #setState(state: RealtimeState): void {
    if (this.state === state) return;
    this.state = state;
    this.#emit({ type: "state", state });
  }
  #emit(event: RealtimeEvent): void {
    try { this.#opts.onEvent(event); } catch { /* listener gone */ }
  }
  #now(): number { return this.#opts.now?.() ?? Date.now(); }
}
