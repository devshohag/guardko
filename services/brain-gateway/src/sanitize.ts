/**
 * Parameter sanitization for the Kella Policy Gate (OWASP ASI01/ASI05:
 * agent goal hijack / unexpected code execution).
 *
 * Two layers, both must pass:
 * 1. Dangerous-pattern denylist — destructive shell patterns, pipe-to-shell,
 *    command substitution, credential paths, traversal. A hit is BLOCKED.
 * 2. Per-param allowlist format — every V1 param has a strict shape
 *    (IP, domain, site_id, service, operation enum), so shell metacharacters
 *    can never reach a connector or the VPS daemon even if a pattern is
 *    missed by layer 1.
 *
 * Legitimate values (IPs incl. IPv6, domains, site ids, systemd service
 * names like php8.3-fpm) pass unchanged.
 */

export interface SanitizeResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

const DANGEROUS_PATTERNS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: "destructive rm", pattern: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive|--force)\b/i },
  // Command-context only: "mkfs.example.com" is a domain, "mkfs.ext4 /dev/sda" is not.
  { name: "filesystem format", pattern: /(^|[\s;|&])(mkfs(\.[a-z0-9]+)?|fdisk|shred)(\s|$)|\bdd\s+if=/i },
  { name: "pipe to shell", pattern: /\|\s*(sudo\s+)?(bash|sh|zsh|dash|python\d*|perl|ruby|node)\b/i },
  { name: "download and execute", pattern: /\b(curl|wget)\b[^|]*(\||;|&&)/i },
  { name: "command substitution", pattern: /\$\(|`|\$\{/ },
  { name: "shell chaining", pattern: /;|&&|\|\||\n|\r|\0/ },
  { name: "redirection", pattern: />{1,2}|</ },
  {
    // Credential paths/files only, scoped to path or file contexts so
    // legitimate values pass: credentials.example.com, sudo.example.com,
    // private-key.example.com, my-credentials-site. Still blocked:
    // /etc/shadow, ~/.ssh/id_rsa, .env, credentials.json, private_key.pem.
    name: "credential path",
    pattern:
      /(\/etc\/(shadow|passwd|sudoers)|(^|[/\\~])\.ssh([/\\]|$)|(^|[/\\])(id_rsa|id_ed25519)(\.|$|[/\\])|(^|[/\\])\.env(\.|$|[/\\])|(^|[/\\])credentials?([/\\]|$)|credentials?\.(json|ya?ml|txt|ini|env|key|pem)\b|(^|[/\\])private[_-]?key([/\\]|$)|private[_-]?key\.(pem|key|txt)\b)/i,
  },
  { name: "path traversal", pattern: /\.\.[/\\]/ },
  {
    // sudo in command context only ("sudo rm", leading "sudo"), not as a
    // domain/site label ("sudo.example.com").
    name: "privilege escalation",
    pattern: /(^|[\s;|&])sudo(\s|$)|\b(su\s+-|chmod\s+[0-7]*7[0-7]{2}|chown\s+root)\b/i,
  },
  { name: "raw shell invocation", pattern: /\b(bash|sh|zsh)\s+-c\b/i },
];

/** Strict allowlist shape per known param name. */
const PARAM_FORMATS: Readonly<Record<string, { readonly pattern: RegExp; readonly label: string }>> = {
  ip: {
    // IPv4 or IPv6 (hex groups / colons / dots only — no zone ids, no spaces).
    pattern: /^(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]*:[0-9a-fA-F:.]*)$/,
    label: "a valid IPv4 or IPv6 address",
  },
  domain: {
    pattern: /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/,
    label: "a valid domain name",
  },
  site_id: {
    // No consecutive/trailing dots: "site..", "..", "site." are rejected.
    pattern: /^(?=.{1,128}$)[A-Za-z0-9](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9]))*$/,
    label: "a site id (letters, digits, dot, dash, underscore)",
  },
  service: {
    // systemd unit names, e.g. nginx, php8.3-fpm, mysql@instance.
    // At most one "@" with a non-empty instance: "a@b@c" is rejected.
    pattern: /^(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/,
    label: "a systemd service name",
  },
  operation: {
    pattern: /^(backup|update)$/,
    label: "one of: backup, update",
  },
  to: {
    pattern: /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/,
    label: "a valid email address",
  },
  message_id: { pattern: /^(uid:)?\d{1,12}$/, label: "a message id from mail.search" },
  limit: { pattern: /^\d{1,2}$/, label: "a number 1-99" },
  since_days: { pattern: /^\d{1,2}$/, label: "a number of days" },
  // Step 4 pc.* typed actions (validatePcParams re-checks semantics).
  mode: { pattern: /^(isolated|full_pc)$/, label: "isolated or full_pc" },
  action: { pattern: /^(navigate|read|click|fill|type|key|scroll|open_app|upload_cv_downloads|git_init|git_add|git_commit|git_push|create_folder|open_folder|write_note|trash_file|undo_file)$/, label: "a typed PC action" },
  app: { pattern: /^(edge|chrome|firefox|notepad|calculator|explorer|vscode|word|excel|powerpoint)$/, label: "an allowlisted app" },
  read_query: { pattern: /^(downloads_first_pdf|git_status)$/, label: "downloads_first_pdf or git_status" },
  folder: { pattern: /^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/, label: "an absolute Windows folder path like D:\\project" },
  filename: { pattern: /^[^\\/:*?"<>|]{1,80}\.(md|txt)$/i, label: "a plain .md/.txt filename" },
  note_folder: { pattern: /^[A-Za-z]:\\[^<>:"|?*\r\n]{1,240}$/, label: "an absolute Windows folder path like D:\\DOTNET_JOB" },
  branch: { pattern: /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/, label: "a git branch name" },
  remote_url: { pattern: /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._~%\/-]+$/, label: "an https git remote URL without credentials" },
  x: { pattern: /^-?\d+(\.\d+)?$/, label: "a numeric x coordinate" },
  y: { pattern: /^-?\d+(\.\d+)?$/, label: "a numeric y coordinate" },
  delta_y: { pattern: /^-?\d+(\.\d+)?$/, label: "a numeric scroll delta" },
  key: { pattern: /^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|ctrl\+[a-z]|alt\+Tab)$/, label: "an allowlisted key" },
};
/** Free-text params (Phase 2): never reach a shell; IMAP-quoted /
 *  SMTP header-validated downstream. Cap + control-char ban only. */
const FREE_TEXT: Readonly<Record<string, number>> = {
  query: 200, location: 80, subject: 300, body: 20000, job_title: 160, company: 160, job_url: 500, site: 40,
  url: 2048, selector: 500, element_name: 200, text: 20000, commit_message: 200,
};

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false; // no octal ambiguity
    return Number(part) <= 255;
  });
}

function isHexGroup(group: string): boolean {
  return /^[0-9a-fA-F]{1,4}$/.test(group);
}

function isValidIpv6(value: string): boolean {
  if (value.length === 0 || value.includes("%") || value.includes(":::")) return false;
  let rest = value;
  // Embedded IPv4 tail counts as two groups; validate and substitute.
  if (rest.includes(".")) {
    const lastColon = rest.lastIndexOf(":");
    if (lastColon < 0 || !isValidIpv4(rest.slice(lastColon + 1))) return false;
    rest = `${rest.slice(0, lastColon + 1)}0:0`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return false; // at most one "::" compression
  if (halves.length === 2) {
    const [left, right] = halves as [string, string];
    const groups = [
      ...(left === "" ? [] : left.split(":")),
      ...(right === "" ? [] : right.split(":")),
    ];
    // "::" stands for at least one all-zero group: explicit groups <= 7.
    return groups.length <= 7 && groups.every(isHexGroup);
  }
  const groups = rest.split(":");
  return groups.length === 8 && groups.every(isHexGroup);
}

function isValidIp(value: string): boolean {
  return value.includes(":") ? isValidIpv6(value) : isValidIpv4(value);
}

/**
 * Sanitize validated action params (string values, exact requiredParams —
 * shape already guaranteed by @guardko/contracts validators).
 */
export function sanitizeParams(
  params: Readonly<Record<string, unknown>>,
): SanitizeResult {
  const errors: string[] = [];
  for (const [key, rawValue] of Object.entries(params)) {
    if (typeof rawValue !== "string") {
      errors.push(`params.${key} must be a string`);
      continue;
    }
    const value = rawValue;
    const freeCap = FREE_TEXT[key];
    if (freeCap !== undefined) {
      if (value.length > freeCap) errors.push(`params.${key} exceeds ${freeCap} chars`);
      if (/\0/.test(value)) errors.push(`params.${key} blocked: NUL byte`);
      if (key !== "body" && /[\r\n]/.test(value)) {
        errors.push(`params.${key} must be a single line`);
      }
      continue;
    }
    for (const { name, pattern } of DANGEROUS_PATTERNS) {
      if (pattern.test(value)) {
        errors.push(`params.${key} blocked: dangerous pattern (${name})`);
        break;
      }
    }
    const format = PARAM_FORMATS[key];
    if (!format) {
      errors.push(`params.${key} blocked: no allowlist format for this param`);
    } else if (key === "ip" ? !isValidIp(value) : !format.pattern.test(value)) {
      errors.push(`params.${key} must be ${format.label}`);
    }
  }
  return { ok: errors.length === 0, errors };
}
