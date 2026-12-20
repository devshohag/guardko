/**
 * Mobile HTTP surface (Phase 1.7): signed-link landing/confirm pages
 * and PWA static serving.
 *
 * GET /mobile/approve|dismiss?token=... renders a landing page only —
 * it never consumes the nonce and never executes, so WhatsApp/link
 * preview bots cannot approve anything. The landing form POSTs to
 * /mobile/confirm, which consumes the single-use nonce and then
 * approves/dismisses through EscalationService (KellaGate still
 * mints+consumes its own 60s token at execution).
 *
 * GET /app/* serves the installable PWA from a whitelist of files in
 * the configured directory (no traversal, no directory listing),
 * with a strict CSP. API calls from the PWA use the operator Bearer
 * token the user enters in PWA settings.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EscalationService, MobileAction } from "./escalation.js";
import type { BrainState } from "./state.js";

const PWA_FILES: Readonly<Record<string, string>> = Object.freeze({
  "": "text/html; charset=utf-8",
  "index.html": "text/html; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "logic.mjs": "text/javascript; charset=utf-8",
  "sw.js": "text/javascript; charset=utf-8",
  "manifest.webmanifest": "application/manifest+json; charset=utf-8",
  "icon.svg": "image/svg+xml",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "assets/fox-idle.png": "image/png",
  "assets/fox-listening.png": "image/png",
  "assets/fox-working.png": "image/png",
  "assets/fox-asking.png": "image/png",
  "assets/fox-alert.png": "image/png",
});

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self' https:; manifest-src 'self'; worker-src 'self'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c] as string);
}

function sendHtml(
  res: ServerResponse, status: number, html: string, styleNonce?: string,
): void {
  // Landing pages carry one inline <style> block: authorize exactly
  // that block with a per-response nonce instead of 'unsafe-inline'
  // (plain style-src 'self' silently blocked the landing CSS).
  const csp = styleNonce
    ? CSP.replace("style-src 'self'", `style-src 'self' 'nonce-${styleNonce}'`)
    : CSP;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

function page(title: string, body: string, styleNonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)} — Guardko</title>` +
    `<style nonce="${styleNonce}">body{font-family:system-ui,sans-serif;background:#0B1120;color:#e5e7eb;` +
    `margin:0;padding:24px}main{max-width:480px;margin:8vh auto;background:#111827;` +
    `border:1px solid #1f2937;border-radius:16px;padding:24px}` +
    `button{width:100%;padding:16px;font-size:18px;border:0;border-radius:12px;` +
    `background:#0284C7;color:#fff}button.dismiss{background:#374151}` +
    `.summary{font-size:18px;line-height:1.5;word-break:break-word}</style></head>` +
    `<body><main>${body}</main></body></html>`;
}

function sendPage(
  res: ServerResponse, status: number, title: string, body: string,
): void {
  const nonce = randomBytes(16).toString("base64url");
  sendHtml(res, status, page(title, body, nonce), nonce);
}

export interface MobileHttpContext {
  readonly escalation: EscalationService;
  readonly state: BrainState;
  readonly pwaDir?: string;
  readonly readBody: (req: IncomingMessage) => Promise<string>;
  /** Rate-limit client IP (trust-proxy aware; default socket address). */
  readonly clientIp?: (req: IncomingMessage) => string;
}

/** Returns true when the request was a mobile/PWA route. */
export async function handleMobileHttp(
  ctx: MobileHttpContext, req: IncomingMessage, res: ServerResponse,
  path: string, method: string, url: URL,
): Promise<boolean> {
  const ip = ctx.clientIp?.(req) ?? req.socket.remoteAddress ?? "unknown";
  const landing = /^\/mobile\/(approve|dismiss)$/.exec(path);
  if (landing) {
    if (method !== "GET") {
      sendPage(res, 405, "Method not allowed", "<p>Method not allowed.</p>");
      return true;
    }
    const act = landing[1] as MobileAction;
    const token = url.searchParams.get("token") ?? "";
    const verified = ctx.escalation.verifyLink(token, act, false, ip);
    if (!verified.ok) {
      sendPage(res, verified.status, "Link invalid",
        `<h1>🦊 Guardko</h1><p>${escapeHtml(verified.error)}. ` +
        `Open the Guardko app to review pending approvals.</p>`);
      return true;
    }
    const record = ctx.state.pendingRecord(verified.pendingId);
    if (!record) {
      sendPage(res, 404, "Already handled",
        "<h1>🦊 Guardko</h1><p>This approval was already handled or expired.</p>");
      return true;
    }
    const verb = act === "approve" ? "Approve &amp; execute" : "Dismiss";
    sendPage(res, 200, act === "approve" ? "Confirm approval" : "Confirm dismiss",
      `<h1>🦊 Guardko ${act === "approve" ? "approval" : "dismiss"}</h1>` +
      `<p class="summary">${escapeHtml(record.approval.summary)}</p>` +
      `<p>Expires ${escapeHtml(record.approval.expires_at)}. ` +
      `Nothing happens until you tap the button.</p>` +
      `<form method="post" action="/mobile/confirm">` +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      `<input type="hidden" name="act" value="${act}">` +
      `<button type="submit" class="${act}">${verb}</button></form>`);
    return true;
  }

  if (path === "/mobile/confirm") {
    if (method !== "POST") {
      sendPage(res, 405, "Method not allowed", "<p>Method not allowed.</p>");
      return true;
    }
    let raw: string;
    try {
      raw = await ctx.readBody(req);
    } catch (error) {
      const status = (error as { status?: unknown })?.status;
      if (status === 413) {
        sendPage(res, 413, "Too large", "<p>Request body too large.</p>");
        return true;
      }
      throw error;
    }
    const form = new URLSearchParams(raw);
    let token = form.get("token") ?? "";
    let act = form.get("act") ?? "";
    if (!token) {
      try {
        const json = JSON.parse(raw) as { token?: unknown; act?: unknown };
        token = typeof json.token === "string" ? json.token : "";
        act = typeof json.act === "string" ? json.act : "";
      } catch { /* form parse already failed */ }
    }
    if (act !== "approve" && act !== "dismiss") {
      sendPage(res, 400, "Invalid", "<p>Invalid action.</p>");
      return true;
    }
    const verified = ctx.escalation.verifyLink(token, act, true, ip);
    if (!verified.ok) {
      sendPage(res, verified.status, "Link invalid",
        `<h1>🦊 Guardko</h1><p>${escapeHtml(verified.error)}.</p>`);
      return true;
    }
    const outcome = act === "approve"
      ? await ctx.escalation.approveById(verified.pendingId, "whatsapp-link")
      : ctx.escalation.dismissById(verified.pendingId, "whatsapp-link");
    const ok = outcome.status === 200;
    sendPage(res, outcome.status, ok ? "Done" : "Not completed",
      `<h1>🦊 Guardko</h1><p>${ok
        ? (act === "approve" ? "Approved and executed. Catch-up brief updated."
          : "Dismissed. Catch-up brief updated.")
        : "This approval could not be completed (already handled or expired)."}</p>`);
    return true;
  }

  if (path === "/app" || path.startsWith("/app/")) {
    if (method !== "GET" && method !== "HEAD") {
      sendPage(res, 405, "Method not allowed", "<p>Method not allowed.</p>");
      return true;
    }
    const name = path === "/app" || path === "/app/" ? "" : path.slice("/app/".length);
    const contentType = PWA_FILES[name];
    if (contentType === undefined || !ctx.pwaDir) {
      sendPage(res, 404, "Not found", "<p>PWA not available.</p>");
      return true;
    }
    try {
      const data = readFileSync(join(ctx.pwaDir, name === "" ? "index.html" : name));
      res.writeHead(200, {
        "content-type": contentType,
        "content-security-policy": CSP,
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        // Shell must revalidate so updates land; SW handles offline.
        "cache-control": name === "sw.js" || name.endsWith(".html") || name === ""
          ? "no-cache" : "public, max-age=3600",
      });
      res.end(method === "HEAD" ? undefined : data);
    } catch {
      sendPage(res, 404, "Not found", "<p>PWA file not found.</p>");
    }
    return true;
  }
  return false;
}
