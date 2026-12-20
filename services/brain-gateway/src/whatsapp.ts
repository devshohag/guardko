/**
 * WhatsApp Cloud API dispatcher (Phase 1.7 offline escalation).
 *
 * Live mode posts a template message to
 *   POST {graphBase}/{phone_number_id}/messages
 * with a Bearer token. The approved template must define three body
 * parameters: {{1}} alert summary, {{2}} approve/action URL,
 * {{3}} dismiss/PWA URL. Template creation/approval in Meta Business
 * Manager is an operator task (documented in the README) — this code
 * only sends.
 *
 * Safety: https graph base only (loopback http for stub tests),
 * redirects never followed (ConnectorHttpClient manual mode), timeout,
 * capped retries on 429/5xx/network with a stable dedupe id in
 * biz_opaque_callback_data + Idempotency-Key, errors redacted.
 * Mock mode (no config, or GUARDKO_MOCK_WHATSAPP=1) records sends in
 * memory and is always labelled mock:true — never silently "live".
 */
import { ConnectorHttpClient, type FetchImpl } from "./httpClient.js";
import { validateConnectorBaseUrl } from "./connectorUrl.js";
import { redactSensitive } from "./redact.js";
import { strictEnvFlag } from "./envFlag.js";

export interface WhatsAppAlert {
  readonly summary: string;
  readonly approveUrl: string;
  readonly dismissUrl: string;
  /** Stable dedupe id for this escalation (pending id / event fingerprint). */
  readonly dedupeId: string;
}

export interface WhatsAppSendResult {
  readonly ok: boolean;
  readonly mock: boolean;
  readonly messageId?: string;
  readonly error?: string;
  readonly attempts: number;
}

export interface WhatsAppDispatcher {
  readonly mock: boolean;
  send(alert: WhatsAppAlert): Promise<WhatsAppSendResult>;
}

export interface WhatsAppConfig {
  readonly token: string;
  readonly phoneNumberId: string;
  readonly recipient: string;
  readonly templateName?: string;
  readonly templateLanguage?: string;
  /** Override for stub tests; default https://graph.facebook.com/v21.0 */
  readonly graphBaseUrl?: string;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_GRAPH_BASE = "https://graph.facebook.com/v21.0";

function requirePattern(name: string, value: string, pattern: RegExp, hint: string): string {
  if (!pattern.test(value)) throw new Error(`${name} ${hint}`);
  return value;
}

export class WhatsAppCloudDispatcher implements WhatsAppDispatcher {
  readonly mock = false;
  readonly #client: ConnectorHttpClient;
  readonly #phoneNumberId: string;
  readonly #recipient: string;
  readonly #templateName: string;
  readonly #templateLanguage: string;
  readonly #token: string;

  constructor(config: WhatsAppConfig) {
    this.#phoneNumberId = requirePattern(
      "WHATSAPP_PHONE_NUMBER_ID", config.phoneNumberId, /^\d{5,20}$/, "must be digits");
    this.#recipient = requirePattern(
      "WHATSAPP_RECIPIENT", config.recipient.replace(/^\+/, ""), /^\d{7,15}$/,
      "must be international digits (country code + number, no +)");
    this.#templateName = requirePattern(
      "WHATSAPP_TEMPLATE_NAME", config.templateName ?? "guardko_critical_alert",
      /^[a-z0-9_]{1,64}$/, "must be a lowercase template name");
    this.#templateLanguage = requirePattern(
      "WHATSAPP_TEMPLATE_LANGUAGE", config.templateLanguage ?? "en",
      /^[a-z]{2}(_[A-Z]{2})?$/, "must be a language code like en or en_US");
    this.#token = config.token;
    this.#client = new ConnectorHttpClient({
      baseUrl: validateConnectorBaseUrl(
        "WHATSAPP_GRAPH_BASE_URL", config.graphBaseUrl ?? DEFAULT_GRAPH_BASE),
      token: config.token,
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.sleep ? { sleep: config.sleep } : {}),
      maxRetries: 2,
    });
  }

  async send(alert: WhatsAppAlert): Promise<WhatsAppSendResult> {
    const summary = alert.summary.replace(/\s+/g, " ").trim().slice(0, 500);
    // Idempotent-ish: same dedupe id + callback data on every retry so a
    // retried send is recognisable; Meta may still deliver twice if the
    // first attempt succeeded server-side but timed out client-side.
    const result = await this.#client.request({
      method: "POST",
      path: `/${this.#phoneNumberId}/messages`,
      idempotent: true,
      idempotencyKey: alert.dedupeId,
      toolId: "whatsapp.escalation",
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: this.#recipient,
        type: "template",
        biz_opaque_callback_data: alert.dedupeId.slice(0, 512),
        template: {
          name: this.#templateName,
          language: { code: this.#templateLanguage },
          components: [{
            type: "body",
            parameters: [
              { type: "text", text: summary },
              { type: "text", text: alert.approveUrl },
              { type: "text", text: alert.dismissUrl },
            ],
          }],
        },
      },
    });
    if (!result.ok) {
      return {
        ok: false, mock: false, attempts: result.attempts,
        error: redactSensitive(result.message, [this.#token]),
      };
    }
    const data = result.data as { messages?: { id?: unknown }[] } | null;
    const id = data?.messages?.[0]?.id;
    return {
      ok: true, mock: false, attempts: result.attempts,
      ...(typeof id === "string" ? { messageId: id } : {}),
    };
  }
}

/** Labelled mock: records sends, never touches the network. */
export class MockWhatsAppDispatcher implements WhatsAppDispatcher {
  readonly mock = true;
  readonly sends: WhatsAppAlert[] = [];
  async send(alert: WhatsAppAlert): Promise<WhatsAppSendResult> {
    this.sends.push(alert);
    return { ok: true, mock: true, messageId: `mock-${this.sends.length}`, attempts: 1 };
  }
}

/**
 * Env wiring: all of WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID /
 * WHATSAPP_RECIPIENT set -> live; none set (or GUARDKO_MOCK_WHATSAPP=1)
 * -> labelled mock; partial config fails fast (a half-configured
 * escalation channel that silently mocks would hide critical alerts).
 */
export function whatsappFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): WhatsAppDispatcher {
  const token = env.WHATSAPP_TOKEN ?? "";
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID ?? "";
  const recipient = env.WHATSAPP_RECIPIENT ?? "";
  // Strict flags (shared with connectors): a typo like "yes" fails
  // fast instead of silently mocking a required-live channel, or
  // going live when the operator believed mock was forced.
  const forceMock = strictEnvFlag(env, "GUARDKO_MOCK_WHATSAPP") === true;
  const requireLive = strictEnvFlag(env, "GUARDKO_REQUIRE_LIVE_WHATSAPP") === true;
  const setCount = [token, phoneNumberId, recipient].filter((v) => v.length > 0).length;
  // Require-live is checked FIRST: mock/missing/partial config must
  // fail startup, never silently degrade a required live channel.
  if (requireLive && forceMock) {
    throw new Error("GUARDKO_REQUIRE_LIVE_WHATSAPP=1 but GUARDKO_MOCK_WHATSAPP forces mock");
  }
  if (requireLive && setCount !== 3) {
    throw new Error(
      "GUARDKO_REQUIRE_LIVE_WHATSAPP=1 but WhatsApp config is missing/partial: " +
      "set WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_RECIPIENT");
  }
  if (forceMock || setCount === 0) return new MockWhatsAppDispatcher();
  if (setCount !== 3) {
    throw new Error(
      "WhatsApp config partial: set WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and " +
      "WHATSAPP_RECIPIENT together, or none for labelled mock mode");
  }
  return new WhatsAppCloudDispatcher({
    token, phoneNumberId, recipient,
    ...(env.WHATSAPP_TEMPLATE_NAME ? { templateName: env.WHATSAPP_TEMPLATE_NAME } : {}),
    ...(env.WHATSAPP_TEMPLATE_LANGUAGE
      ? { templateLanguage: env.WHATSAPP_TEMPLATE_LANGUAGE } : {}),
    ...(env.WHATSAPP_GRAPH_BASE_URL ? { graphBaseUrl: env.WHATSAPP_GRAPH_BASE_URL } : {}),
  });
}
