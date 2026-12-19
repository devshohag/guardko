package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func writeFixture(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestMetricsParsingFixtures(t *testing.T) {
	dir := t.TempDir()
	// cpu: user nice system idle iowait irq softirq steal
	writeFixture(t, dir, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\n")
	writeFixture(t, dir, "meminfo", "MemTotal:       16384000 kB\nMemFree:         1024000 kB\nMemAvailable:    4096000 kB\n")
	writeFixture(t, dir, "loadavg", "1.50 1.00 0.50 2/345 6789\n")
	writeFixture(t, dir, "uptime", "123456.78 987654.32\n")

	collector := MetricsCollector{
		ProcRoot:    dir,
		DiskPath:    "/",
		SampleDelay: time.Millisecond,
		Statfs: func(string) (uint64, uint64, error) {
			return 100 << 30, 5 << 30, nil // 95% used
		},
	}
	m, err := collector.Collect()
	if err != nil {
		t.Fatal(err)
	}
	if m.CPUPercent != 0 { // identical samples in fixture
		t.Errorf("cpu = %v, want 0 for identical samples", m.CPUPercent)
	}
	if m.RAMPercent != 75 || m.RAMTotalMB != 16000 {
		t.Errorf("ram = %.1f%% total %dMB, want 75%% 16000MB", m.RAMPercent, m.RAMTotalMB)
	}
	if m.DiskPercent != 95 {
		t.Errorf("disk = %v, want 95", m.DiskPercent)
	}
	if m.Load1 != 1.5 || m.Load15 != 0.5 || m.UptimeSec != 123456.78 {
		t.Errorf("load/uptime wrong: %+v", m)
	}

	// CPU percent math: half the delta busy.
	if got := cpuPercent(cpuSample{total: 1000, idle: 800}, cpuSample{total: 2000, idle: 1300}); got != 50 {
		t.Errorf("cpuPercent = %v, want 50", got)
	}
	if _, _, err := parseMeminfo("MemTotal: 100 kB\n"); err == nil {
		t.Error("meminfo without MemAvailable accepted")
	}
	if _, err := parseCPUStat("intr 123\n"); err == nil {
		t.Error("stat without cpu line accepted")
	}
}

func TestBrainClientAuthAndPayload(t *testing.T) {
	var gotAuth, gotPath string
	var gotEvent Event
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotEvent)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()

	client := &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}}
	ev := Event{
		Source: "test-vps", Severity: "critical",
		Summary:         "Service nginx is not active",
		SuggestedToolID: restartToolID,
		SuggestedParams: map[string]string{"service": "nginx"},
	}
	if err := client.SendEvent(context.Background(), ev); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer brain-token-0123456789" {
		t.Errorf("auth header = %q", gotAuth)
	}
	if gotPath != "/v1/events/ingest" {
		t.Errorf("path = %q", gotPath)
	}
	if gotEvent.Severity != "critical" || gotEvent.SuggestedParams["service"] != "nginx" {
		t.Errorf("payload wrong: %+v", gotEvent)
	}
}

func TestBrainClientRetriesTransientOnly(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	client := &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}}
	if err := client.SendEvent(context.Background(), Event{Source: "s", Severity: "critical", Summary: "x"}); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 3 {
		t.Errorf("calls = %d, want 3 (2 failures + success)", calls.Load())
	}

	var authCalls atomic.Int32
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authCalls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv2.Close()
	client.BaseURL = srv2.URL
	err := client.SendEvent(context.Background(), Event{Source: "s", Severity: "critical", Summary: "x"})
	if err == nil {
		t.Fatal("401 accepted")
	}
	if authCalls.Load() != 1 {
		t.Errorf("401 retried %d times, want no retry", authCalls.Load())
	}
	if strings.Contains(err.Error(), client.Token) {
		t.Error("error leaks brain token")
	}
}

func TestCheckOnceCriticalAlertsAndCooldown(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\n")
	writeFixture(t, dir, "meminfo", "MemTotal: 1000000 kB\nMemAvailable: 10000 kB\n") // 99% RAM
	writeFixture(t, dir, "loadavg", "0.10 0.10 0.10 1/100 1\n")
	writeFixture(t, dir, "uptime", "100.0 100.0\n")

	var received []Event
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var ev Event
		_ = json.NewDecoder(r.Body).Decode(&ev)
		received = append(received, ev)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	runner := &fakeRunner{output: map[string][]byte{"/usr/bin/systemctl is-active": []byte("inactive\n")}}
	agent := &Agent{
		Config: Config{
			Source: "test-vps", DiskPath: "/", DiskCritical: 90, RAMCritical: 95,
			AlertCooldown: time.Hour, WatchServices: []string{"nginx"},
		},
		Metrics: MetricsCollector{
			ProcRoot: dir, SampleDelay: time.Millisecond,
			Statfs: func(string) (uint64, uint64, error) { return 100 << 30, 2 << 30, nil },
		},
		Systemd: Systemd{Runner: runner},
		Brain:   &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}},
	}
	_, events, err := agent.CheckOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 3 { // disk, RAM, service down
		t.Fatalf("events = %d, want 3: %+v", len(events), events)
	}
	if len(received) != 3 {
		t.Fatalf("brain received %d, want 3", len(received))
	}
	for _, ev := range received {
		if ev.Severity != "critical" {
			t.Errorf("severity = %q, want critical", ev.Severity)
		}
	}
	// Second check inside cooldown: no re-send.
	if _, _, err := agent.CheckOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(received) != 3 {
		t.Errorf("cooldown failed: brain received %d total", len(received))
	}
}

func TestConfigValidation(t *testing.T) {
	base := map[string]string{
		"BRAIN_URL":             "https://brain.example.com/",
		"BRAIN_API_TOKEN":       "brain-token-0123456789",
		"KELLA_APPROVAL_SECRET": testSecret,
		"GUARDKO_NONCE_PATH":    "/var/lib/guardko/nonces.jsonl",
	}
	get := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	cfg, err := loadConfig(get(base))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BrainURL != "https://brain.example.com" || cfg.CheckInterval != time.Minute {
		t.Errorf("defaults wrong: %+v", cfg)
	}
	for name, mutate := range map[string]func(map[string]string){
		"missing brain url":  func(m map[string]string) { delete(m, "BRAIN_URL") },
		"missing token":      func(m map[string]string) { delete(m, "BRAIN_API_TOKEN") },
		"short secret":       func(m map[string]string) { m["KELLA_APPROVAL_SECRET"] = "short" },
		"bad url scheme":     func(m map[string]string) { m["BRAIN_URL"] = "ftp://x" },
		"url with creds":     func(m map[string]string) { m["BRAIN_URL"] = "https://u:p@brain.example.com" },
		"watch not allowed":  func(m map[string]string) { m["GUARDKO_WATCH_SERVICES"] = "nginx,sshd" },
		"interval too small": func(m map[string]string) { m["GUARDKO_CHECK_INTERVAL"] = "1s" },
		"bad percent":        func(m map[string]string) { m["GUARDKO_DISK_CRITICAL_PERCENT"] = "101" },
	} {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		mutate(m)
		if _, err := loadConfig(get(m)); err == nil {
			t.Errorf("%s: config accepted, want error", name)
		}
	}
	m := map[string]string{}
	for k, v := range base {
		m[k] = v
	}
	m["GUARDKO_WATCH_SERVICES"] = "nginx, php8.3-fpm"
	cfg, err = loadConfig(get(m))
	if err != nil || len(cfg.WatchServices) != 2 {
		t.Errorf("watch services: cfg=%+v err=%v", cfg, err)
	}
}
