package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// stubBrain serves poll/result and records what the daemon posts.
type stubBrain struct {
	mu           sync.Mutex
	commands     []VpsCommand
	results      map[string]CommandResult
	authSeen     []string
	polls        int
	failResults  map[string]bool // command IDs whose result post 500s
	postAttempts map[string]int
}

func (s *stubBrain) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.authSeen = append(s.authSeen, r.Header.Get("Authorization"))
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/vps/commands/poll":
			s.polls++
			if r.URL.Query().Get("agent_id") == "" {
				http.Error(w, "agent_id required", http.StatusBadRequest)
				return
			}
			commands := make([]VpsCommand, len(s.commands))
			copy(commands, s.commands)
			for i := range commands {
				if commands[i].ExpiresAt == "" {
					commands[i].ExpiresAt = time.Now().Add(30 * time.Second).UTC().Format(time.RFC3339)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"commands": commands})
		case r.Method == http.MethodPost &&
			strings.HasPrefix(r.URL.Path, "/v1/vps/commands/") &&
			strings.HasSuffix(r.URL.Path, "/result"):
			id := strings.TrimSuffix(
				strings.TrimPrefix(r.URL.Path, "/v1/vps/commands/"), "/result")
			if s.postAttempts == nil {
				s.postAttempts = map[string]int{}
			}
			s.postAttempts[id]++
			if s.failResults[id] {
				http.Error(w, "boom", http.StatusInternalServerError)
				return
			}
			var result CommandResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			if s.results == nil {
				s.results = map[string]CommandResult{}
			}
			s.results[id] = result
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": true})
		default:
			http.NotFound(w, r)
		}
	})
}

func pollingAgent(t *testing.T, brain *stubBrain, runner Runner) (*Agent, func()) {
	t.Helper()
	server := httptest.NewServer(brain.handler())
	agent := testAgent(runner)
	agent.Config.AgentID = "vps-1"
	agent.Config.PollInterval = time.Second
	agent.Metrics = MetricsCollector{ProcRoot: t.TempDir(), DiskPath: t.TempDir()}
	agent.Brain = &BrainClient{
		BaseURL: server.URL, Token: "brain-token-0123456789",
		CommandToken: "vps-token-0123456789ab", AgentID: "vps-1",
	}
	return agent, server.Close
}

func TestPollExecutesMetricsLogsAndRestart(t *testing.T) {
	runner := &fakeRunner{output: map[string][]byte{
		journalctlPath + " -u": []byte("line one\nline two\n"),
	}}
	now := time.Now()
	brain := &stubBrain{commands: []VpsCommand{
		{CommandID: "cmd-logs", ToolID: "vps.tail_service_logs",
			Params: map[string]string{"service": "nginx"}},
		{CommandID: "cmd-restart", ToolID: restartToolID,
			Params:        map[string]string{"service": "nginx"},
			ApprovalToken: mintToken(t, testSecret, "nginx", now.Add(30*time.Second), "nonce-poll-1")},
		{CommandID: "cmd-unknown", ToolID: "kella.block_ip",
			Params: map[string]string{"ip": "1.2.3.4"}},
	}}
	agent, closeServer := pollingAgent(t, brain, runner)
	defer closeServer()
	// Metrics against an empty proc root errors; that still proves the
	// command path returns a structured result instead of executing
	// anything else. Use logs/restart/unknown for ok assertions.
	handled, err := agent.pollOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if handled != 3 {
		t.Fatalf("handled=%d want 3", handled)
	}
	if !brain.results["cmd-logs"].OK ||
		!strings.Contains(string(brain.results["cmd-logs"].Output), "line one") {
		t.Errorf("logs result = %+v", brain.results["cmd-logs"])
	}
	if !brain.results["cmd-restart"].OK {
		t.Errorf("restart result = %+v", brain.results["cmd-restart"])
	}
	if brain.results["cmd-unknown"].OK {
		t.Errorf("unknown tool executed: %+v", brain.results["cmd-unknown"])
	}
	for _, auth := range brain.authSeen {
		if auth != "Bearer vps-token-0123456789ab" {
			t.Errorf("poll/result auth = %q, want dedicated VPS token", auth)
		}
	}
	// Re-poll of the same commands re-posts cached results without
	// re-executing (restart would also fail nonce replay).
	callsBefore := len(runner.calls)
	if _, err := agent.pollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(runner.calls) != callsBefore {
		t.Errorf("commands re-executed on re-poll: %v", runner.calls)
	}
}

func TestPollRestartRejectsBadApprovals(t *testing.T) {
	now := time.Now()
	valid := mintToken(t, testSecret, "nginx", now.Add(30*time.Second), "nonce-poll-replay")
	cases := []struct {
		name string
		cmd  VpsCommand
	}{
		{"unsigned", VpsCommand{CommandID: "c1", ToolID: restartToolID,
			Params: map[string]string{"service": "nginx"}}},
		{"expired", VpsCommand{CommandID: "c2", ToolID: restartToolID,
			Params:        map[string]string{"service": "nginx"},
			ApprovalToken: mintToken(t, testSecret, "nginx", now.Add(-time.Second), "nonce-poll-exp")}},
		{"wrong secret", VpsCommand{CommandID: "c3", ToolID: restartToolID,
			Params:        map[string]string{"service": "nginx"},
			ApprovalToken: mintToken(t, "other-secret-0123456789abcd", "nginx", now.Add(30*time.Second), "nonce-poll-ws")}},
		{"non-allowlisted", VpsCommand{CommandID: "c4", ToolID: restartToolID,
			Params:        map[string]string{"service": "sshd"},
			ApprovalToken: mintToken(t, testSecret, "sshd", now.Add(30*time.Second), "nonce-poll-na")}},
		{"malformed expiry", VpsCommand{CommandID: "c6", ToolID: restartToolID,
			Params: map[string]string{"service": "nginx"}, ExpiresAt: "not-a-time",
			ApprovalToken: mintToken(t, testSecret, "nginx", now.Add(30*time.Second), "nonce-poll-badexp")}},
		{"extra param", VpsCommand{CommandID: "c5", ToolID: restartToolID,
			Params:        map[string]string{"service": "nginx", "shell": "id"},
			ApprovalToken: valid}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runner := &fakeRunner{}
			brain := &stubBrain{commands: []VpsCommand{tc.cmd}}
			agent, closeServer := pollingAgent(t, brain, runner)
			defer closeServer()
			if _, err := agent.pollOnce(context.Background()); err != nil {
				t.Fatal(err)
			}
			result := brain.results[tc.cmd.CommandID]
			if result.OK {
				t.Fatalf("bad restart accepted: %+v", result)
			}
			if len(runner.calls) != 0 {
				t.Fatalf("systemctl called for rejected restart: %v", runner.calls)
			}
		})
	}
	// Replay: same token in a fresh command id must be denied by the
	// daemon nonce store after one successful restart.
	runner := &fakeRunner{}
	brain := &stubBrain{commands: []VpsCommand{
		{CommandID: "r1", ToolID: restartToolID,
			Params: map[string]string{"service": "nginx"}, ApprovalToken: valid},
		{CommandID: "r2", ToolID: restartToolID,
			Params: map[string]string{"service": "nginx"}, ApprovalToken: valid},
	}}
	agent, closeServer := pollingAgent(t, brain, runner)
	defer closeServer()
	if _, err := agent.pollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !brain.results["r1"].OK {
		t.Fatalf("first restart failed: %+v", brain.results["r1"])
	}
	if brain.results["r2"].OK {
		t.Fatalf("replayed restart accepted: %+v", brain.results["r2"])
	}
	restarts := 0
	for _, call := range runner.calls {
		if len(call) > 1 && call[1] == "restart" {
			restarts++
		}
	}
	if restarts != 1 {
		t.Fatalf("restart executed %d times, want exactly 1", restarts)
	}
}

func TestPollConfigValidation(t *testing.T) {
	base := map[string]string{
		"BRAIN_URL": "https://brain.example.com", "BRAIN_API_TOKEN": "brain-token-0123456789",
		"KELLA_APPROVAL_SECRET": testSecret, "GUARDKO_NONCE_PATH": "/tmp/nonces.jsonl",
	}
	cfg, err := loadConfig(configGetter(base))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PollInterval != 5*time.Second || cfg.AgentID != "vps-agent" ||
		cfg.CommandToken() != cfg.BrainToken {
		t.Errorf("defaults = %+v", cfg)
	}
	withVps := map[string]string{}
	for k, v := range base {
		withVps[k] = v
	}
	withVps["VPS_AGENT_TOKEN"] = "vps-token-0123456789ab"
	withVps["GUARDKO_POLL_INTERVAL"] = "2s"
	withVps["GUARDKO_AGENT_ID"] = "meghly-vps-1"
	cfg, err = loadConfig(configGetter(withVps))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CommandToken() != "vps-token-0123456789ab" || cfg.PollInterval != 2*time.Second {
		t.Errorf("vps config = %+v", cfg)
	}
	for key, value := range map[string]string{
		"VPS_AGENT_TOKEN": "short", "GUARDKO_POLL_INTERVAL": "100ms",
		"GUARDKO_AGENT_ID": "bad id!",
	} {
		bad := map[string]string{}
		for k, v := range base {
			bad[k] = v
		}
		bad[key] = value
		if _, err := loadConfig(configGetter(bad)); err == nil {
			t.Errorf("%s=%q accepted, want fail-fast", key, value)
		}
	}
}

func TestOkResultTruncatedWrapperIsValidJSON(t *testing.T) {
	big := map[string]any{"blob": strings.Repeat("x\"\\\n", 40_000)}
	result := okResult(big)
	if !result.OK {
		t.Fatalf("okResult failed: %+v", result)
	}
	if len(result.Output) > maxCommandOutputBytes {
		t.Fatalf("output %d bytes exceeds cap %d", len(result.Output), maxCommandOutputBytes)
	}
	var decoded map[string]any
	if err := json.Unmarshal(result.Output, &decoded); err != nil {
		t.Fatalf("truncated output is not valid JSON: %v", err)
	}
	if decoded["truncated"] != true || decoded["preview"] == nil {
		t.Fatalf("wrapper missing truncated/preview: %v", decoded["truncated"])
	}
	// Whole CommandResult must also marshal (Brain decodes it).
	if _, err := json.Marshal(result); err != nil {
		t.Fatal(err)
	}
}

func TestCapLogLinesPreMarshal(t *testing.T) {
	// Lines heavy in JSON-escaped characters: raw bytes under cap
	// would still overflow once escaped if not capped pre-marshal.
	lines := make([]string, 0, 2000)
	for i := 0; i < 2000; i++ {
		lines = append(lines, strings.Repeat("\"\\\t", 20))
	}
	capped, truncated := capLogLines(lines)
	if !truncated || len(capped) == 0 || len(capped) >= len(lines) {
		t.Fatalf("capped=%d truncated=%v", len(capped), truncated)
	}
	result := okResult(map[string]any{
		"service": "nginx", "lines": capped, "truncated": truncated,
	})
	if len(result.Output) > maxCommandOutputBytes {
		t.Fatalf("log output %d exceeds cap", len(result.Output))
	}
	var decoded struct {
		Lines []string `json:"lines"`
	}
	if err := json.Unmarshal(result.Output, &decoded); err != nil {
		t.Fatalf("log output invalid JSON: %v", err)
	}
	// Single huge line keeps a valid truncated prefix.
	one, trunc := capLogLines([]string{strings.Repeat("é", 100_000)})
	if !trunc || len(one) != 1 || one[0] == "" {
		t.Fatalf("single line cap = %d lines trunc=%v", len(one), trunc)
	}
	raw, _ := json.Marshal(map[string]any{"service": "nginx", "lines": one, "truncated": true})
	if len(raw) > maxCommandOutputBytes {
		t.Fatalf("single-line output %d exceeds cap", len(raw))
	}
}

func TestPollOnceContinuesBatchOnPostError(t *testing.T) {
	runner := &fakeRunner{output: map[string][]byte{
		journalctlPath + " -u": []byte("hello\n"),
	}}
	brain := &stubBrain{
		commands: []VpsCommand{
			{CommandID: "cmd-fail-post", ToolID: "vps.tail_service_logs",
				Params: map[string]string{"service": "nginx"}},
			{CommandID: "cmd-after", ToolID: "vps.tail_service_logs",
				Params: map[string]string{"service": "docker"}},
		},
		failResults: map[string]bool{"cmd-fail-post": true},
	}
	agent, closeServer := pollingAgent(t, brain, runner)
	defer closeServer()
	handled, err := agent.pollOnce(context.Background())
	if err == nil {
		t.Fatal("expected aggregated post error")
	}
	if handled != 2 {
		t.Fatalf("handled=%d want 2", handled)
	}
	if brain.postAttempts["cmd-fail-post"] != 1 || brain.postAttempts["cmd-after"] != 1 {
		t.Fatalf("post attempts = %v, batch did not continue", brain.postAttempts)
	}
	if !brain.results["cmd-after"].OK {
		t.Fatalf("later command result not posted: %+v", brain.results)
	}
	// Next poll with the failure cleared re-posts the cached result
	// without re-executing either command.
	brain.mu.Lock()
	brain.failResults = nil
	brain.mu.Unlock()
	callsBefore := len(runner.calls)
	if _, err := agent.pollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(runner.calls) != callsBefore {
		t.Fatalf("commands re-executed: %v", runner.calls)
	}
	if !brain.results["cmd-fail-post"].OK {
		t.Fatalf("cached result not re-posted: %+v", brain.results)
	}
}
