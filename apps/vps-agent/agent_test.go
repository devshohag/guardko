package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testSecret = "test-approval-secret-0123456789"

type fakeRunner struct {
	calls  [][]string
	output map[string][]byte // key: name + " " + first arg
	err    error
}

func (f *fakeRunner) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	if f.err != nil {
		return nil, f.err
	}
	if out, ok := f.output[name+" "+args[0]]; ok {
		return out, nil
	}
	return []byte("active\n"), nil
}

// mintToken builds a Brain-compatible approval token for tests only.
// Production code in this daemon never mints approvals.
func mintToken(t *testing.T, secret, service string, exp time.Time, nonce string) string {
	t.Helper()
	payload := approvalPayload{
		ToolID:     restartToolID,
		ParamsHash: restartParamsHash(service),
		Exp:        exp.UnixMilli(),
		Nonce:      nonce,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v1." + body))
	return "v1." + body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func testAgent(runner Runner) *Agent {
	return &Agent{
		Config:   Config{Source: "test-vps", DiskCritical: 90, RAMCritical: 95},
		Systemd:  Systemd{Runner: runner},
		Approval: &ApprovalVerifier{Secret: testSecret},
	}
}

func TestAllowlistRejectsOthers(t *testing.T) {
	runner := &fakeRunner{}
	agent := testAgent(runner)
	for _, svc := range []string{"sshd", "../nginx", "nginx;id", "nginx.service", "", "NGINX", "php8.2-fpm"} {
		if _, err := agent.Systemd.TailLogs(context.Background(), svc, 10); err == nil {
			t.Errorf("TailLogs(%q) accepted, want allowlist rejection", svc)
		}
		if err := agent.RestartService(context.Background(), svc, "x"); err == nil {
			t.Errorf("RestartService(%q) accepted, want allowlist rejection", svc)
		}
	}
	if len(runner.calls) != 0 {
		t.Errorf("runner called for rejected services: %v", runner.calls)
	}
	for _, svc := range allowlistedServices {
		if !isAllowlisted(svc) {
			t.Errorf("allowlisted %q not recognized", svc)
		}
	}
}

func TestRestartRequiresValidApproval(t *testing.T) {
	runner := &fakeRunner{}
	agent := testAgent(runner)
	now := time.Now()
	valid := mintToken(t, testSecret, "nginx", now.Add(30*time.Second), "nonce-1")

	cases := map[string]string{
		"missing":       "",
		"garbage":       "not-a-token",
		"expired":       mintToken(t, testSecret, "nginx", now.Add(-time.Second), "nonce-2"),
		"wrong service": mintToken(t, testSecret, "docker", now.Add(30*time.Second), "nonce-3"),
		"wrong secret":  mintToken(t, "other-secret-0123456789abcd", "nginx", now.Add(30*time.Second), "nonce-4"),
		"ttl too long":  mintToken(t, testSecret, "nginx", now.Add(10*time.Minute), "nonce-5"),
	}
	for name, token := range cases {
		if err := agent.RestartService(context.Background(), "nginx", token); err == nil {
			t.Errorf("%s: restart accepted, want refusal", name)
		}
	}
	if len(runner.calls) != 0 {
		t.Fatalf("systemctl called despite refused approvals: %v", runner.calls)
	}

	if err := agent.RestartService(context.Background(), "nginx", valid); err != nil {
		t.Fatalf("valid approval refused: %v", err)
	}
	if len(runner.calls) != 1 {
		t.Fatalf("want exactly 1 systemctl call, got %v", runner.calls)
	}
	got := strings.Join(runner.calls[0], " ")
	if got != "/usr/bin/systemctl restart -- nginx.service" {
		t.Errorf("unexpected argv: %q", got)
	}
	// Replay of the same token must be denied.
	if err := agent.RestartService(context.Background(), "nginx", valid); err == nil {
		t.Error("replayed approval accepted, want denial")
	}
	if len(runner.calls) != 1 {
		t.Errorf("replay reached systemctl: %v", runner.calls)
	}
}

func TestNoncePersistsAcrossVerifiers(t *testing.T) {
	path := filepath.Join(privateTempDir(t), "nonces.jsonl")
	token := mintToken(t, testSecret, "mysql", time.Now().Add(30*time.Second), "nonce-persist")
	v1 := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	if err := v1.VerifyAndConsume(token, "mysql"); err != nil {
		t.Fatal(err)
	}
	// Fresh verifier (daemon restart) must still deny replay.
	v2 := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	if err := v2.VerifyAndConsume(token, "mysql"); err == nil {
		t.Error("replay after restart accepted, want denial")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), token) {
		t.Error("nonce file contains the approval token")
	}
}

func TestTailLogsCaps(t *testing.T) {
	big := strings.Repeat("log line padding padding\n", 20000) // ~500KB
	runner := &fakeRunner{output: map[string][]byte{"/usr/bin/journalctl -u": []byte(big)}}
	agent := testAgent(runner)
	out, err := agent.Systemd.TailLogs(context.Background(), "nginx", 100000)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) > maxLogBytes {
		t.Errorf("log output %d bytes exceeds cap %d", len(out), maxLogBytes)
	}
	got := strings.Join(runner.calls[0], " ")
	want := fmt.Sprintf("/usr/bin/journalctl -u nginx.service -n %d --no-pager -o short-iso", maxLogLines)
	if got != want {
		t.Errorf("argv = %q, want %q", got, want)
	}
}

func TestIsActiveStates(t *testing.T) {
	for output, want := range map[string]bool{"active\n": true, "inactive\n": false, "failed\n": false} {
		runner := &fakeRunner{output: map[string][]byte{"/usr/bin/systemctl is-active": []byte(output)}}
		active, err := Systemd{Runner: runner}.IsActive(context.Background(), "docker")
		if err != nil || active != want {
			t.Errorf("output %q: active=%v err=%v, want %v", output, active, err, want)
		}
	}
}

// TestNoShellExecution greps the package source for shell invocation
// patterns. The daemon must only ever exec fixed argv arrays.
func TestNoShellExecution(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	forbidden := []string{`"sh"`, `"bash"`, `"-c"`, "sh -c", "bash -c", "/bin/sh", "/bin/bash"}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range forbidden {
			if strings.Contains(string(raw), bad) {
				t.Errorf("%s contains forbidden shell pattern %q", name, bad)
			}
		}
		if strings.Contains(string(raw), "exec.Command") && name != "allowlist.go" {
			t.Errorf("%s uses exec.Command outside the audited runner", name)
		}
	}
}
