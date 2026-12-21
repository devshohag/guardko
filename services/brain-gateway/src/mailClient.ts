/**
 * Phase 2 mailbox connector: minimal zero-dependency IMAP (read) +
 * SMTP submission (send) over TLS, env-configured with an app password.
 * Credentials are used only for AUTH/LOGIN on the configured hosts and
 * are never logged or included in errors/results.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { isPrivateOrNonPublicHost } from "./connectorUrl.js";

export interface MailConfig {
  readonly address: string;
  readonly appPassword: string;
  /** OAuth2 access token (XOAUTH2); takes precedence over app password. */
  readonly oauthAccessToken?: string;
  readonly imapHost: string; readonly imapPort: number;
  readonly smtpHost: string; readonly smtpPort: number;
  /** Test/local only: plain sockets to loopback. Never for real hosts. */
  readonly allowInsecureLocal?: boolean;
  readonly timeoutMs?: number;
}
export interface MailMessage {
  readonly message_id: string; readonly from: string; readonly subject: string;
  readonly date: string; readonly snippet: string; readonly body?: string;
  readonly unread?: boolean;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const isEmail = (v: string): boolean => EMAIL.test(v) && v.length <= 254;

function hostOk(host: string, insecure: boolean): boolean {
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return false;
  if (insecure) return host === "127.0.0.1" || host === "localhost";
  // SSRF guard: credentials must never be sent to a private/loopback/
  // link-local/metadata host (literal check; DNS answers not visible).
  return host.includes(".") && !isPrivateOrNonPublicHost(host);
}

export function mailConfigFromEnv(env: NodeJS.ProcessEnv): MailConfig | undefined {
  const address = env.GUARDKO_MAIL_ADDRESS?.trim() ?? "";
  // Gmail app passwords are shown in 4-char groups; strip spaces.
  const appPassword = (env.GUARDKO_MAIL_APP_PASSWORD ?? "").replace(/\s/g, "");
  const oauthAccessToken = env.GUARDKO_MAIL_OAUTH_ACCESS_TOKEN?.trim() ?? "";
  const any = [address, appPassword, oauthAccessToken,
    env.GUARDKO_MAIL_IMAP_HOST, env.GUARDKO_MAIL_SMTP_HOST].some((v) => v?.trim());
  if (!any) return undefined;
  if (!isEmail(address) ||
      (!oauthAccessToken && (appPassword.length < 8 || /[\r\n]/.test(appPassword)))) {
    throw new Error("mail connector: set GUARDKO_MAIL_ADDRESS plus GUARDKO_MAIL_APP_PASSWORD (app password) or GUARDKO_MAIL_OAUTH_ACCESS_TOKEN");
  }
  const domain = address.split("@")[1]!;
  const gmail = domain === "gmail.com" || domain === "googlemail.com";
  const imapHost = env.GUARDKO_MAIL_IMAP_HOST?.trim() || (gmail ? "imap.gmail.com" : `imap.${domain}`);
  const smtpHost = env.GUARDKO_MAIL_SMTP_HOST?.trim() || (gmail ? "smtp.gmail.com" : `smtp.${domain}`);
  const insecure = env.GUARDKO_MAIL_ALLOW_INSECURE_LOCAL === "1";
  if (!hostOk(imapHost, insecure) || !hostOk(smtpHost, insecure)) {
    throw new Error("mail connector: invalid IMAP/SMTP host");
  }
  const port = (raw: string | undefined, dflt: number, name: string): number => {
    if (!raw?.trim()) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} must be a port`);
    return n;
  };
  return {
    address, appPassword, imapHost, smtpHost, allowInsecureLocal: insecure,
    ...(oauthAccessToken ? { oauthAccessToken } : {}),
    imapPort: port(env.GUARDKO_MAIL_IMAP_PORT, 993, "GUARDKO_MAIL_IMAP_PORT"),
    smtpPort: port(env.GUARDKO_MAIL_SMTP_PORT, 587, "GUARDKO_MAIL_SMTP_PORT"),
  };
}

/** Line-buffered socket session with timeout + size cap. */
class Session {
  #buf = ""; #waiters: ((line: string) => void)[] = []; #lines: string[] = [];
  #failed: Error | undefined;
  constructor(readonly socket: Socket, timeoutMs: number) {
    socket.setEncoding("utf8"); socket.setTimeout(timeoutMs);
    socket.on("data", (chunk: string) => {
      this.#buf += chunk;
      if (this.#buf.length > 1_048_576) { this.#fail(new Error("mail response too large")); return; }
      let i: number;
      while ((i = this.#buf.indexOf("\n")) >= 0) {
        const line = this.#buf.slice(0, i).replace(/\r$/, "");
        this.#buf = this.#buf.slice(i + 1);
        const w = this.#waiters.shift(); if (w) w(line); else this.#lines.push(line);
      }
    });
    socket.on("timeout", () => this.#fail(new Error("mail connection timed out")));
    socket.on("error", () => this.#fail(new Error("mail connection failed")));
    socket.on("close", () => this.#fail(new Error("mail connection closed")));
  }
  #fail(e: Error): void {
    if (this.#failed) return; this.#failed = e;
    for (const w of this.#waiters.splice(0)) w("");
    this.socket.destroy();
  }
  async line(): Promise<string> {
    const queued = this.#lines.shift(); if (queued !== undefined) return queued;
    if (this.#failed) throw this.#failed;
    const line = await new Promise<string>((r) => this.#waiters.push(r));
    if (this.#failed && line === "") throw this.#failed;
    return line;
  }
  send(text: string): void { this.socket.write(text); }
  close(): void { try { this.socket.end(); } catch { /* already closed */ } }
}

function openSocket(host: string, port: number, insecure: boolean, timeoutMs: number): Promise<Session> {
  return new Promise((resolve, reject) => {
    const socket = insecure
      ? netConnect({ host, port })
      : tlsConnect({ host, port, servername: host });
    const onErr = (): void => reject(new Error("mail connection failed"));
    socket.once("error", onErr);
    socket.once(insecure ? "connect" : "secureConnect", () => {
      socket.removeListener("error", onErr);
      resolve(new Session(socket, timeoutMs));
    });
    socket.setTimeout(timeoutMs, () => { socket.destroy(); reject(new Error("mail connection timed out")); });
  });
}

const imapQuote = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, " ")}"`;

function decodeHeader(v: string): string {
  return v.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, _cs, enc, data) => {
    try {
      return String(enc).toLowerCase() === "b"
        ? Buffer.from(data, "base64").toString("utf8")
        : Buffer.from(String(data).replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi,
            (_x, h) => String.fromCharCode(parseInt(h, 16))), "binary").toString("utf8");
    } catch { return data; }
  }).trim();
}

function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key = "";
  for (const line of raw.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && key) { out[key] += ` ${line.trim()}`; continue; }
    const i = line.indexOf(":");
    if (i > 0) { key = line.slice(0, i).toLowerCase(); out[key] = line.slice(i + 1).trim(); }
  }
  return out;
}

export class MailClient {
  readonly #cfg: MailConfig; readonly #timeout: number;
  constructor(cfg: MailConfig) { this.#cfg = cfg; this.#timeout = cfg.timeoutMs ?? 20_000; }
  get address(): string { return this.#cfg.address; }

  async #imap<T>(fn: (cmd: (c: string) => Promise<string[]>) => Promise<T>): Promise<T> {
    const s = await openSocket(this.#cfg.imapHost, this.#cfg.imapPort,
      this.#cfg.allowInsecureLocal ?? false, this.#timeout);
    let tag = 0;
    const cmd = async (c: string): Promise<string[]> => {
      const t = `g${++tag}`; s.send(`${t} ${c}\r\n`);
      const lines: string[] = [];
      for (;;) {
        const line = await s.line(); lines.push(line);
        if (line.startsWith(`${t} `)) {
          if (!line.startsWith(`${t} OK`)) throw new Error("mail server rejected the request (check app password / IMAP enabled)");
          return lines;
        }
      }
    };
    try {
      await s.line(); // greeting
      if (this.#cfg.oauthAccessToken) {
        const xoauth = Buffer.from(
          `user=${this.#cfg.address}\x01auth=Bearer ${this.#cfg.oauthAccessToken}\x01\x01`)
          .toString("base64");
        await cmd(`AUTHENTICATE XOAUTH2 ${xoauth}`);
      } else {
        await cmd(`LOGIN ${imapQuote(this.#cfg.address)} ${imapQuote(this.#cfg.appPassword)}`);
      }
      await cmd(`SELECT INBOX`);
      const result = await fn(cmd);
      await cmd("LOGOUT").catch(() => []);
      return result;
    } finally { s.close(); }
  }

  async #fetchUids(uids: string[], withBody: boolean): Promise<MailMessage[]> {
    if (!uids.length) return [];
    return this.#imap(async (cmd) => {
      const items = withBody
        ? "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)] BODY.PEEK[TEXT]<0.8000>)"
        : "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])";
      const lines = await cmd(`UID FETCH ${uids.join(",")} ${items}`);
      return parseFetch(lines.join("\n"), withBody);
    });
  }

  async search(query: string, limit = 10): Promise<MailMessage[]> {
    const uids = await this.#imap(async (cmd) => {
      const lines = await cmd(`UID SEARCH TEXT ${imapQuote(query.slice(0, 200))}`);
      const found = lines.join(" ").match(/\* SEARCH([\d ]*)/)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
      return found.slice(-Math.min(Math.max(limit, 1), 25)).reverse();
    });
    return this.#fetchUids(uids, false);
  }

  async read(messageId: string): Promise<MailMessage | null> {
    const uid = messageId.replace(/^uid:/, "");
    if (!/^\d{1,12}$/.test(uid)) throw new Error("message_id must be an id returned by mail.search");
    const [msg] = await this.#fetchUids([uid], true);
    return msg ?? null;
  }

  async replyCheck(sinceDays = 2): Promise<{ unread: number; messages: MailMessage[] }> {
    const days = Math.min(Math.max(sinceDays, 1), 30);
    const since = new Date(Date.now() - days * 86_400_000)
      .toUTCString().slice(5, 16).replace(/ /g, "-"); // 01-Jan-2026
    const uids = await this.#imap(async (cmd) => {
      const lines = await cmd(`UID SEARCH SINCE ${since}`);
      const found = lines.join(" ").match(/\* SEARCH([\d ]*)/)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
      return found.slice(-25).reverse();
    });
    const messages = await this.#fetchUids(uids, false);
    return { unread: messages.filter((m) => m.unread).length, messages };
  }

  async send(to: string, subject: string, body: string,
    attachment?: { filename: string; contentBase64: string; mimeType: string },
  ): Promise<{ accepted: boolean }> {
    if (!isEmail(to)) throw new Error("to must be a valid email address");
    if (/[\r\n]/.test(subject) || subject.length > 300) throw new Error("subject invalid");
    const insecure = this.#cfg.allowInsecureLocal ?? false;
    // 465 = implicit TLS; 587 = plain then STARTTLS upgrade below.
    let s = await openSocket(this.#cfg.smtpHost, this.#cfg.smtpPort,
      insecure || this.#cfg.smtpPort !== 465, this.#timeout);
    const expect = async (codes: number[]): Promise<string> => {
      let line = await s.line();
      while (/^\d{3}-/.test(line)) line = await s.line();
      if (!codes.includes(Number(line.slice(0, 3)))) {
        throw new Error("mail server rejected sending (check app password / SMTP enabled)");
      }
      return line;
    };
    try {
      await expect([220]);
      s.send("EHLO guardko.local\r\n"); await expect([250]);
      if (!insecure && this.#cfg.smtpPort !== 465) {
        s.send("STARTTLS\r\n"); await expect([220]);
        const raw = s.socket; raw.removeAllListeners("data");
        const secure = tlsConnect({ socket: raw, servername: this.#cfg.smtpHost });
        await new Promise<void>((resolve, reject) => {
          secure.once("secureConnect", resolve);
          secure.once("error", () => reject(new Error("mail TLS upgrade failed")));
        });
        s = new Session(secure, this.#timeout);
        s.send("EHLO guardko.local\r\n"); await expect([250]);
      }
      if (this.#cfg.oauthAccessToken) {
        const xoauth = Buffer.from(
          `user=${this.#cfg.address}\x01auth=Bearer ${this.#cfg.oauthAccessToken}\x01\x01`)
          .toString("base64");
        s.send(`AUTH XOAUTH2 ${xoauth}\r\n`); await expect([235]);
      } else {
        s.send("AUTH LOGIN\r\n"); await expect([334]);
        s.send(`${Buffer.from(this.#cfg.address).toString("base64")}\r\n`); await expect([334]);
        s.send(`${Buffer.from(this.#cfg.appPassword).toString("base64")}\r\n`); await expect([235]);
      }
      s.send(`MAIL FROM:<${this.#cfg.address}>\r\n`); await expect([250]);
      s.send(`RCPT TO:<${to}>\r\n`); await expect([250, 251]);
      s.send("DATA\r\n"); await expect([354]);
      const boundary = `guardko-${Date.now().toString(36)}`;
      const safeName = attachment?.filename.replace(/[^\w.\- ]/g, "_") ?? "";
      const payload = attachment ? [
        `From: ${this.#cfg.address}`, `To: ${to}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@guardko.local>`,
        `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
        "MIME-Version: 1.0",
        `Content-Type: multipart/mixed; boundary="${boundary}"`, "",
        `--${boundary}`, "Content-Type: text/plain; charset=utf-8", "",
        body.replace(/\r\n|\r|\n/g, "\r\n").replace(/^\./gm, ".."),
        `--${boundary}`,
        `Content-Type: ${attachment.mimeType}; name="${safeName}"`,
        `Content-Disposition: attachment; filename="${safeName}"`,
        "Content-Transfer-Encoding: base64", "",
        attachment.contentBase64.replace(/(.{76})/g, "$1\r\n"),
        `--${boundary}--`,
      ].join("\r\n") : [
        `From: ${this.#cfg.address}`, `To: ${to}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@guardko.local>`,
        `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
        "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "",
        body.replace(/\r\n|\r|\n/g, "\r\n").replace(/^\./gm, ".."),
      ].join("\r\n");
      s.send(`${payload}\r\n.\r\n`); await expect([250]);
      s.send("QUIT\r\n");
      return { accepted: true };
    } finally { s.close(); }
  }
}

function parseFetch(raw: string, withBody: boolean): MailMessage[] {
  const messages: MailMessage[] = [];
  const chunks = raw.split(/\* \d+ FETCH /).slice(1);
  for (const chunk of chunks) {
    const uid = chunk.match(/UID (\d+)/)?.[1] ?? "";
    if (!uid) continue;
    const headerBlock = chunk.match(/From:[\s\S]*?(?:\r?\n\r?\n|\n\n|\)\s*$)/i)?.[0] ?? "";
    const h = parseHeaders(headerBlock);
    const bodyText = withBody ? decodeMimeBody(chunk) : "";
    messages.push({
      message_id: `uid:${uid}`,
      from: decodeHeader(h.from ?? ""), subject: decodeHeader(h.subject ?? "(no subject)"),
      date: h.date ?? "", unread: !/\\Seen/.test(chunk),
      snippet: bodyText.replace(/\s+/g, " ").slice(0, 200),
      ...(withBody ? { body: bodyText } : {}),
    });
  }
  return messages;
}

/** Best-effort MIME body decode: strip IMAP literal markers, decode
 *  base64 / quoted-printable text parts, strip HTML tags. */
export function decodeMimeBody(chunk: string): string {
  let raw = chunk
    .replace(/BODY\[TEXT\]<\d+> \{\d+\}/g, "")
    .replace(/BODY\[[^\]]*\] \{\d+\}/g, "");
  const sep = raw.search(/\r?\n\r?\n/);
  if (sep >= 0) raw = raw.slice(sep).trim();
  raw = raw.replace(/\)\s*(?:g\d+ OK.*)?$/s, "").trim();
  // Multipart: prefer text/plain part.
  const plain = raw.split(/--[^\r\n]+/).find((part) =>
    /content-type:\s*text\/plain/i.test(part));
  let part = plain ?? raw;
  const partSep = part.search(/\r?\n\r?\n/);
  const partHeaders = partSep >= 0 ? part.slice(0, partSep) : "";
  if (partSep >= 0 && /content-(type|transfer-encoding):/i.test(partHeaders)) {
    part = part.slice(partSep).trim();
  }
  if (/content-transfer-encoding:\s*base64/i.test(partHeaders) ||
      (/^[A-Za-z0-9+/=\r\n]+$/.test(part) && part.length > 80)) {
    try { part = Buffer.from(part.replace(/\s/g, ""), "base64").toString("utf8"); }
    catch { /* keep raw */ }
  } else if (/quoted-printable/i.test(partHeaders) || /=\r?\n/.test(part)) {
    part = part.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi,
      (_m, h) => String.fromCharCode(parseInt(h, 16)));
    try { part = Buffer.from(part, "binary").toString("utf8"); } catch { /* keep */ }
  }
  if (/<(html|body|div|p|br)[ >]/i.test(part)) {
    part = part.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ");
  }
  return part.replace(/[ \t]+/g, " ").trim().slice(0, 8000);
}
