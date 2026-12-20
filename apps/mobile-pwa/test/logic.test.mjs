import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  briefCounts, createInFlightGuard, formatCountdown, livePendings, moodLabel,
  notificationFor, protectionStatus, secondsLeft, validateSettings,
} from "../logic.mjs";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const inSec = (s) => new Date(NOW + s * 1000).toISOString();

describe("mobile PWA logic", () => {
  test("countdown clamps and formats", () => {
    assert.equal(secondsLeft(inSec(90), NOW), 90);
    assert.equal(secondsLeft(inSec(-5), NOW), 0);
    assert.equal(secondsLeft("garbage", NOW), 0);
    assert.equal(formatCountdown(inSec(90), NOW), "1m 30s");
    assert.equal(formatCountdown(inSec(9), NOW), "9s");
  });

  test("live pendings sorted, expired dropped", () => {
    const pending = [
      { id: "b", expires_at: inSec(120) },
      { id: "a", expires_at: inSec(30) },
      { id: "old", expires_at: inSec(-1) },
      null,
    ];
    assert.deepEqual(livePendings(pending, NOW).map((p) => p.id), ["a", "b"]);
    assert.deepEqual(livePendings(null, NOW), []);
  });

  test("brief counts", () => {
    assert.deepEqual(
      briefCounts([{ severity: "critical" }, { severity: "warn" }, { severity: "critical" }, {}]),
      { critical: 2, warn: 1, info: 0, total: 4 });
  });

  test("brief counts: hostile severity cannot reach prototype keys", () => {
    const counts = briefCounts([
      { severity: "__proto__" }, { severity: "constructor" },
      { severity: "toString" }, { severity: "total" },
      { severity: "critical" },
    ]);
    assert.deepEqual(counts, { critical: 1, warn: 0, info: 0, total: 5 });
    assert.equal({}.polluted, undefined);
    assert.equal(Object.hasOwn(counts, "__proto__"), false);
  });

  test("mood label: own-key whitelist only", () => {
    assert.equal(moodLabel("alert"), "ALERT");
    assert.equal(moodLabel("idle"), "Idle — watching");
    assert.equal(moodLabel("constructor"), "Unknown");
    assert.equal(moodLabel("__proto__"), "Unknown");
    assert.equal(moodLabel(undefined), "Unknown");
  });

  test("notification only for new critical/pending, no repeats", () => {
    const state = {
      pending_approvals: [{ id: "p1", summary: "block ip" }],
      offline_brief: [{ severity: "critical", summary: "boom", created_at: inSec(0) },
        { severity: "warn", summary: "meh", created_at: inSec(0) }],
    };
    const first = notificationFor({ fingerprints: [] }, state);
    assert.equal(first.note.title, "Guardko approval needed");
    const second = notificationFor(first, state);
    assert.equal(second.note, null);
    const critOnly = notificationFor({ fingerprints: [] },
      { pending_approvals: [], offline_brief: state.offline_brief });
    assert.equal(critOnly.note.title, "Guardko critical alert");
  });

  test("settings validation https/loopback + token", () => {
    assert.equal(validateSettings({ brainUrl: "https://brain.example.com", token: "x".repeat(20) }).ok, true);
    assert.equal(validateSettings({ brainUrl: "http://127.0.0.1:8787", token: "x".repeat(20) }).ok, true);
    assert.equal(validateSettings({ brainUrl: "http://brain.example.com", token: "x".repeat(20) }).ok, false);
    assert.equal(validateSettings({ brainUrl: "https://brain.example.com", token: "short" }).ok, false);
    assert.equal(validateSettings({ brainUrl: "not a url", token: "x".repeat(20) }).ok, false);
  });

  test("settings: [::1] loopback and base path preserved", () => {
    const token = "x".repeat(20);
    const v6 = validateSettings({ brainUrl: "http://[::1]:8787", token });
    assert.equal(v6.ok, true, v6.errors.join(";"));
    assert.equal(v6.brainUrl, "http://[::1]:8787");
    const based = validateSettings({ brainUrl: "https://brain.example.com/guardko/", token });
    assert.equal(based.ok, true, based.errors.join(";"));
    assert.equal(based.brainUrl, "https://brain.example.com/guardko");
    assert.equal(
      validateSettings({ brainUrl: "https://brain.example.com/guardko?x=1", token }).ok, false);
  });

  test("in-flight guard coalesces overlaps, reruns after settle", async () => {
    let runs = 0;
    let release;
    const guarded = createInFlightGuard(async () => {
      runs++;
      await new Promise((resolve) => { release = resolve; });
      return runs;
    });
    const a = guarded();
    const b = guarded();
    assert.equal(a, b);
    release();
    assert.equal(await a, 1);
    assert.equal(runs, 1);
    const c = guarded();
    release();
    assert.equal(await c, 2);
    // Rejection clears the guard too.
    const failing = createInFlightGuard(async () => { throw new Error("boom"); });
    await assert.rejects(failing(), /boom/);
    await assert.rejects(failing(), /boom/);
  });
});

describe("mobile honesty: protection status", () => {
  const live = { kella: "live", wp: "live", mailmon: "live", vps: "polling", aggregate: "live" };

  test("All Systems Protected only when connected + all live", () => {
    assert.deepEqual(protectionStatus({ connected: true, connectors: live }),
      { level: "protected", text: "All Systems Protected" });
    assert.equal(protectionStatus({ connected: false, connectors: live }).text,
      "Brain disconnected");
    assert.equal(protectionStatus({ connected: true, connectors: null }).level, "setup");
  });

  test("mock / setup-needed text, wire aggregate not trusted", () => {
    const mock = protectionStatus({
      connected: true,
      connectors: { ...live, wp: "mock", aggregate: "live" },
    });
    assert.equal(mock.level, "mock");
    assert.match(mock.text, /^Connected \(mock data\)/);
    assert.match(mock.text, /wp mock/);

    const setup = protectionStatus({
      connected: true,
      connectors: { kella: "live", wp: "not_configured", mailmon: "mock", vps: "polling" },
    });
    assert.equal(setup.level, "setup");
    assert.match(setup.text, /^Setup needed/);
    assert.match(setup.text, /wp not configured/);
  });
});
