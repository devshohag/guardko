import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { loadDotEnv, parseDotEnv } from "../dist/index.js";

const dirs = [];
function tempDir(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "guardko-env-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("parseDotEnv", () => {
  test("basic pairs, blank lines, comments, export prefix", () => {
    const parsed = parseDotEnv([
      "# a comment",
      "",
      "BRAIN_HOST=127.0.0.1",
      "export BRAIN_GATEWAY_PORT=8787",
      "  SPACED_KEY  =  spaced value  ",
      "EMPTY=",
    ].join("\n"));
    assert.deepEqual(parsed, {
      BRAIN_HOST: "127.0.0.1",
      BRAIN_GATEWAY_PORT: "8787",
      SPACED_KEY: "spaced value",
      EMPTY: "",
    });
  });

  test("single quotes are literal, double quotes process escapes", () => {
    const parsed = parseDotEnv([
      "SINGLE='keep # this and \\n literal'",
      'DOUBLE="line1\\nline2\\t\\"quoted\\" \\\\ end"',
      'HASH_IN_QUOTES="a#b"',
    ].join("\n"));
    assert.equal(parsed.SINGLE, "keep # this and \\n literal");
    assert.equal(parsed.DOUBLE, 'line1\nline2\t"quoted" \\ end');
    assert.equal(parsed.HASH_IN_QUOTES, "a#b");
  });

  test("unquoted trailing comment needs whitespace before #", () => {
    const parsed = parseDotEnv("A=value # comment\nB=value#not-comment\n");
    assert.equal(parsed.A, "value");
    assert.equal(parsed.B, "value#not-comment");
  });

  test("CRLF, BOM, duplicate keys (last wins), malformed lines skipped", () => {
    const parsed = parseDotEnv(
      "\uFEFFA=1\r\nA=2\r\nno-equals-here\r\n=orphan\r\n1BAD=x\r\nB=ok\r\n");
    assert.deepEqual(parsed, { A: "2", B: "ok" });
  });

  test("values may contain = signs", () => {
    assert.equal(parseDotEnv("TOKEN=abc=def==").TOKEN, "abc=def==");
  });
});

describe("loadDotEnv", () => {
  test("loads cwd .env and never overrides real env (even empty)", () => {
    const cwd = tempDir({ ".env": "FROM_FILE=file\nALREADY=from-file\nEMPTY_SET=from-file\n" });
    const env = { ALREADY: "real", EMPTY_SET: "" };
    const result = loadDotEnv({ env, cwd, repoRoot: tempDir() });
    assert.equal(result.path, join(cwd, ".env"));
    assert.deepEqual(result.applied, ["FROM_FILE"]);
    assert.equal(env.FROM_FILE, "file");
    assert.equal(env.ALREADY, "real");
    assert.equal(env.EMPTY_SET, "");
  });

  test("falls back to repo root .env when cwd has none", () => {
    const repoRoot = tempDir({ ".env": "FROM_ROOT=1\n" });
    const env = {};
    const result = loadDotEnv({ env, cwd: tempDir(), repoRoot });
    assert.equal(result.path, join(repoRoot, ".env"));
    assert.equal(env.FROM_ROOT, "1");
  });

  test("cwd .env wins over repo root .env (only one file loaded)", () => {
    const cwd = tempDir({ ".env": "WHICH=cwd\n" });
    const repoRoot = tempDir({ ".env": "WHICH=root\nROOT_ONLY=1\n" });
    const env = {};
    loadDotEnv({ env, cwd, repoRoot });
    assert.equal(env.WHICH, "cwd");
    assert.equal(env.ROOT_ONLY, undefined);
  });

  test("missing .env everywhere is a no-op, not an error", () => {
    const env = { KEEP: "1" };
    const result = loadDotEnv({ env, cwd: tempDir(), repoRoot: tempDir() });
    assert.deepEqual(result, { path: null, applied: [] });
    assert.deepEqual(env, { KEEP: "1" });
  });

  test("GUARDKO_ENV_FILE points at an explicit file", () => {
    const dir = tempDir({ "custom.env": "EXPLICIT=1\n", ".env": "EXPLICIT=0\n" });
    const env = { GUARDKO_ENV_FILE: join(dir, "custom.env") };
    const result = loadDotEnv({ env, cwd: dir, repoRoot: tempDir() });
    assert.equal(result.path, join(dir, "custom.env"));
    assert.equal(env.EXPLICIT, "1");
  });

  test("result exposes key names only, never values", () => {
    const cwd = tempDir({ ".env": "SECRET_KEY=super-secret-value\n" });
    const result = loadDotEnv({ env: {}, cwd, repoRoot: tempDir() });
    assert.ok(!JSON.stringify(result).includes("super-secret-value"));
  });
});
