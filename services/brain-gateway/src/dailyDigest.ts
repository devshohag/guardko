/**
 * Daily once alert digest: at the configured local time, run the
 * daily report ONCE per calendar day (persisted last-run date, so
 * restarts never double-send) and queue it as a catch-up brief.
 * Default OFF (GUARDKO_DAILY_DIGEST=1, GUARDKO_DIGEST_TIME=HH:MM).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface DigestConfig {
  readonly enabled: boolean; readonly hour: number; readonly minute: number;
  readonly statePath: string;
}
export function digestConfigFromEnv(env: NodeJS.ProcessEnv): DigestConfig {
  const flag = env.GUARDKO_DAILY_DIGEST?.trim().toLowerCase() ?? "";
  if (flag && !["1", "true", "0", "false"].includes(flag)) {
    throw new Error("GUARDKO_DAILY_DIGEST must be 1/true/0/false");
  }
  const enabled = flag === "1" || flag === "true";
  const raw = env.GUARDKO_DIGEST_TIME?.trim() || "09:00";
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (enabled && (!m || Number(m[1]) > 23 || Number(m[2]) > 59)) {
    throw new Error("GUARDKO_DIGEST_TIME must be HH:MM (24h)");
  }
  return {
    enabled, hour: m ? Number(m[1]) : 9, minute: m ? Number(m[2]) : 0,
    statePath: env.GUARDKO_DIGEST_STATE_PATH?.trim() || "./data/digest-state.json",
  };
}

export class DailyDigest {
  readonly #cfg: DigestConfig;
  readonly #run: () => Promise<string>;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = false;
  constructor(cfg: DigestConfig, run: () => Promise<string>) {
    this.#cfg = cfg; this.#run = run;
  }
  get enabled(): boolean { return this.#cfg.enabled; }

  /** Returns true when a digest was produced this tick. */
  async tick(now = new Date()): Promise<boolean> {
    if (!this.#cfg.enabled || this.#running) return false;
    this.#running = true;
    try { return await this.#tickOnce(now); }
    finally { this.#running = false; }
  }
  async #tickOnce(now: Date): Promise<boolean> {
    const due = now.getHours() > this.#cfg.hour ||
      (now.getHours() === this.#cfg.hour && now.getMinutes() >= this.#cfg.minute);
    if (!due) return false;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    let state: { last_digest_date?: string; last_attempt_at?: string } = {};
    try {
      state = JSON.parse(await readFile(this.#cfg.statePath, "utf8")) as typeof state;
    } catch { /* first run */ }
    if (state.last_digest_date === today) return false;
    // Failure backoff: at most one attempt per hour.
    if (state.last_attempt_at &&
        now.getTime() - Date.parse(state.last_attempt_at) < 3_600_000) return false;
    await mkdir(dirname(this.#cfg.statePath), { recursive: true });
    await writeFile(this.#cfg.statePath, JSON.stringify({
      ...state, last_attempt_at: now.toISOString(),
    }), "utf8");
    await this.#run();
    await writeFile(this.#cfg.statePath, JSON.stringify({
      last_digest_date: today, last_attempt_at: now.toISOString(),
    }), "utf8");
    return true;
  }
  start(): void {
    if (!this.#cfg.enabled || this.#timer) return;
    this.#timer = setInterval(() => { void this.tick().catch(() => undefined); }, 60_000);
    this.#timer.unref();
    void this.tick().catch(() => undefined);
  }
  stop(): void { if (this.#timer) clearInterval(this.#timer); this.#timer = undefined; }
}
