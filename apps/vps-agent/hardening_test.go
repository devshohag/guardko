package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Hardening: nonce store symlink/permission refusal + pruning, and
// BRAIN_URL port/base-path validation.

// privateTempDir returns a 0700 temp dir: this environment's umask
// makes t.TempDir() group-writable (0770), which the nonce store now
// refuses as a parent. Production equivalent: StateDirectoryMode=0700.
func privateTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestNonceStoreSymlinkRefused(t *testing.T) {
	dir := privateTempDir(t)
	target := filepath.Join(dir, "target.jsonl")
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "nonces.jsonl")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	v := &ApprovalVerifier{Secret: testSecret, NoncePath: link}
	token := mintToken(t, testSecret, "nginx", time.Now().Add(30*time.Second), "nonce-symlink")
	if err := v.VerifyAndConsume(token, "nginx"); err == nil {
		t.Fatal("symlinked nonce store accepted, want O_NOFOLLOW refusal")
	}
	if raw, _ := os.ReadFile(target); len(raw) != 0 {
		t.Errorf("symlink target was written through: %q", raw)
	}
}

func TestNonceStoreWritableFileRefused(t *testing.T) {
	for _, mode := range []os.FileMode{0o666, 0o620, 0o602} {
		path := filepath.Join(privateTempDir(t), "nonces.jsonl")
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		v := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
		token := mintToken(t, testSecret, "nginx", time.Now().Add(30*time.Second), "nonce-writable")
		if err := v.VerifyAndConsume(token, "nginx"); err == nil {
			t.Errorf("nonce file mode %04o accepted, want refusal", mode)
		}
	}
}

func TestNonceStoreWritableParentRefused(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700) //nolint:errcheck // let TempDir cleanup work anywhere
	v := &ApprovalVerifier{Secret: testSecret, NoncePath: filepath.Join(dir, "nonces.jsonl")}
	token := mintToken(t, testSecret, "nginx", time.Now().Add(30*time.Second), "nonce-parent")
	if err := v.VerifyAndConsume(token, "nginx"); err == nil {
		t.Fatal("group/world-writable nonce parent accepted, want refusal")
	}
}

func TestNonceStorePrivateParentAndModeTightening(t *testing.T) {
	dir := t.TempDir() // 0700, like StateDirectoryMode=0700
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "nonces.jsonl")
	// Pre-existing readable-but-not-writable file: allowed, tightened.
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	v := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	token := mintToken(t, testSecret, "nginx", time.Now().Add(30*time.Second), "nonce-tighten")
	if err := v.VerifyAndConsume(token, "nginx"); err != nil {
		t.Fatalf("0700 parent + 0644 file refused: %v", err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Errorf("nonce file mode = %04o, want 0600 after fchmod", fi.Mode().Perm())
	}
}

func TestNonceStorePruningKeepsUnexpiredReplayDenied(t *testing.T) {
	path := filepath.Join(privateTempDir(t), "nonces.jsonl")
	now := time.Now()
	var b strings.Builder
	// >1000 long-expired records trigger the prune rewrite.
	for i := 0; i < maxNonceRecords+1; i++ {
		line, _ := json.Marshal(nonceRecord{
			Nonce: fmt.Sprintf("old-%d", i),
			Exp:   now.Add(-time.Hour).UnixMilli(),
		})
		b.Write(append(line, '\n'))
	}
	// One unexpired consumed nonce: its token must stay replay-denied.
	liveExp := now.Add(30 * time.Second)
	line, _ := json.Marshal(nonceRecord{Nonce: "live-nonce", Exp: liveExp.UnixMilli()})
	b.Write(append(line, '\n'))
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	v := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	live := mintToken(t, testSecret, "nginx", liveExp, "live-nonce")
	if err := v.VerifyAndConsume(live, "nginx"); err == nil {
		t.Fatal("replay of unexpired token accepted after pruning")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if lines := strings.Count(string(raw), "\n"); lines != 1 {
		t.Fatalf("pruned store has %d lines, want 1 (only the live record):\n%s", lines, raw)
	}
	if !strings.Contains(string(raw), "live-nonce") {
		t.Errorf("live record lost in pruning: %s", raw)
	}
	// A fresh token still verifies once, then replay is denied.
	fresh := mintToken(t, testSecret, "nginx", now.Add(30*time.Second), "fresh-nonce")
	if err := v.VerifyAndConsume(fresh, "nginx"); err != nil {
		t.Fatalf("fresh token refused after pruning: %v", err)
	}
	v2 := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	if err := v2.VerifyAndConsume(fresh, "nginx"); err == nil {
		t.Fatal("replay of fresh token accepted after pruning")
	}
}

func TestBrainURLPortAndBasePathHardening(t *testing.T) {
	invalid := []string{
		"https://brain.example.com:0",
		"https://brain.example.com:65536",
		"https://brain.example.com:99999",
		"https://brain.example.com:",
		"https://brain.example.com/../admin",
		"https://brain.example.com/brain/../admin",
		"https://brain.example.com/%2e%2e/admin",
		"https://brain.example.com/%2E%2E%2Fadmin",
		"https://brain.example.com/brain%2fadmin",
		"https://brain.example.com/brain%5cadmin",
		`https://brain.example.com/brain\admin`,
	}
	for _, raw := range invalid {
		m := baseConfigMap()
		m["BRAIN_URL"] = raw
		if _, err := loadConfig(configGetter(m)); err == nil {
			t.Errorf("BRAIN_URL %q accepted, want error", raw)
		}
	}

	valid := map[string]string{
		"https://brain.example.com":              "https://brain.example.com",
		"https://brain.example.com:65535":        "https://brain.example.com:65535",
		"https://brain.example.com/brain":        "https://brain.example.com/brain",
		"https://brain.example.com//brain//api/": "https://brain.example.com/brain/api",
		"https://brain.example.com/./brain":      "https://brain.example.com/brain",
		"http://127.0.0.1:8787/brain":            "http://127.0.0.1:8787/brain",
	}
	for raw, want := range valid {
		m := baseConfigMap()
		m["BRAIN_URL"] = raw
		cfg, err := loadConfig(configGetter(m))
		if err != nil {
			t.Errorf("BRAIN_URL %q rejected: %v", raw, err)
			continue
		}
		if cfg.BrainURL != want {
			t.Errorf("BRAIN_URL %q normalized to %q, want %q", raw, cfg.BrainURL, want)
		}
	}
}
