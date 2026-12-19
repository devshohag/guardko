package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func configGetter(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func baseConfigMap() map[string]string {
	return map[string]string{
		"BRAIN_URL":             "https://brain.example.com",
		"BRAIN_API_TOKEN":       "brain-token-0123456789",
		"KELLA_APPROVAL_SECRET": testSecret,
		"GUARDKO_NONCE_PATH":    "/var/lib/guardko/nonces.jsonl",
	}
}

// Findings 3+5: config strictness.
func TestConfigStrictnessQA(t *testing.T) {
	invalid := map[string]func(map[string]string){
		"disk NaN":      func(m map[string]string) { m["GUARDKO_DISK_CRITICAL_PERCENT"] = "NaN" },
		"ram +Inf":      func(m map[string]string) { m["GUARDKO_RAM_CRITICAL_PERCENT"] = "+Inf" },
		"disk -Inf":     func(m map[string]string) { m["GUARDKO_DISK_CRITICAL_PERCENT"] = "-Inf" },
		"http remote":   func(m map[string]string) { m["BRAIN_URL"] = "http://brain.example.com" },
		"url query":     func(m map[string]string) { m["BRAIN_URL"] = "https://brain.example.com?x=1" },
		"url fragment":  func(m map[string]string) { m["BRAIN_URL"] = "https://brain.example.com#frag" },
		"url userinfo":  func(m map[string]string) { m["BRAIN_URL"] = "https://u:p@brain.example.com" },
		"cooldown zero": func(m map[string]string) { m["GUARDKO_ALERT_COOLDOWN"] = "0s" },
		"cooldown neg":  func(m map[string]string) { m["GUARDKO_ALERT_COOLDOWN"] = "-5m" },
		"nonce missing": func(m map[string]string) { delete(m, "GUARDKO_NONCE_PATH") },
		"memory nonce yes": func(m map[string]string) {
			delete(m, "GUARDKO_NONCE_PATH")
			m["GUARDKO_ALLOW_MEMORY_NONCE"] = "yes" // only explicit =1 counts
		},
	}
	for name, mutate := range invalid {
		m := baseConfigMap()
		mutate(m)
		if _, err := loadConfig(configGetter(m)); err == nil {
			t.Errorf("%s: config accepted, want error", name)
		}
	}

	valid := map[string]func(map[string]string){
		"https base path": func(m map[string]string) { m["BRAIN_URL"] = "https://brain.example.com/brain" },
		"http loopback":   func(m map[string]string) { m["BRAIN_URL"] = "http://127.0.0.1:8787" },
		"http localhost":  func(m map[string]string) { m["BRAIN_URL"] = "http://localhost:8787" },
		"http ipv6 loop":  func(m map[string]string) { m["BRAIN_URL"] = "http://[::1]:8787" },
		"memory nonce=1": func(m map[string]string) {
			delete(m, "GUARDKO_NONCE_PATH")
			m["GUARDKO_ALLOW_MEMORY_NONCE"] = "1"
		},
	}
	for name, mutate := range valid {
		m := baseConfigMap()
		mutate(m)
		if _, err := loadConfig(configGetter(m)); err != nil {
			t.Errorf("%s: config rejected: %v", name, err)
		}
	}

	m := baseConfigMap()
	m["GUARDKO_WATCH_SERVICES"] = "nginx, nginx ,mysql,nginx"
	cfg, err := loadConfig(configGetter(m))
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.WatchServices) != 2 || cfg.WatchServices[0] != "nginx" || cfg.WatchServices[1] != "mysql" {
		t.Errorf("watch services not deduped: %v", cfg.WatchServices)
	}
}

// Finding 7: --restart config needs no Brain settings; --logs none.
func TestRestartConfigNeedsNoBrain(t *testing.T) {
	cfg, err := loadRestartConfig(configGetter(map[string]string{
		"KELLA_APPROVAL_SECRET": testSecret,
		"GUARDKO_NONCE_PATH":    "/var/lib/guardko/nonces.jsonl",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BrainURL != "" || cfg.NoncePath == "" {
		t.Errorf("unexpected restart cfg: %+v", cfg)
	}
	if _, err := loadRestartConfig(configGetter(map[string]string{
		"KELLA_APPROVAL_SECRET": testSecret,
	})); err == nil {
		t.Error("restart config without nonce path accepted")
	}
}

func TestCLIArgsQA(t *testing.T) {
	t.Setenv("BRAIN_URL", "")
	t.Setenv("BRAIN_API_TOKEN", "")
	t.Setenv("KELLA_APPROVAL_SECRET", "")
	if err := run([]string{"extra"}); err == nil || !strings.Contains(err.Error(), "unexpected argument") {
		t.Errorf("positional arg: err=%v", err)
	}
	// --logs must fail on the allowlist, not on missing Brain secrets.
	if err := run([]string{"--logs", "sshd"}); err == nil || !strings.Contains(err.Error(), "allowlist") {
		t.Errorf("--logs sshd without secrets: err=%v, want allowlist error", err)
	}
	if err := run([]string{"--once", "--logs", "nginx"}); err == nil ||
		!strings.Contains(err.Error(), "mutually exclusive") {
		t.Errorf("conflicting modes: err=%v", err)
	}
}

// Finding 6: metrics sanity/clamps.
func TestMetricsSanityQA(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\n")
	writeFixture(t, dir, "meminfo", "MemTotal: 1000000 kB\nMemAvailable: 500000 kB\n")
	writeFixture(t, dir, "loadavg", "NaN +Inf -1 1/100 1\n")
	writeFixture(t, dir, "uptime", "NaN 1\n")

	badDisk := MetricsCollector{
		ProcRoot: dir, SampleDelay: time.Millisecond,
		Statfs: func(string) (uint64, uint64, error) { return 100, 101, nil }, // avail > total
	}
	if _, err := badDisk.Collect(); err == nil {
		t.Error("disk avail>total accepted")
	}

	ok := MetricsCollector{
		ProcRoot: dir, SampleDelay: time.Millisecond,
		Statfs: func(string) (uint64, uint64, error) { return 100 << 30, 0, nil },
	}
	m, err := ok.Collect()
	if err != nil {
		t.Fatal(err)
	}
	if m.DiskPercent != 100 {
		t.Errorf("disk percent = %v, want clamped 100", m.DiskPercent)
	}
	if m.Load1 != 0 || m.Load5 != 0 || m.Load15 != 0 || m.UptimeSec != 0 {
		t.Errorf("non-finite load/uptime not sanitized: %+v", m)
	}

	cases := []struct {
		first, second cpuSample
		want          float64
	}{
		{cpuSample{1000, 800}, cpuSample{500, 400}, 0},  // counter reset
		{cpuSample{1000, 800}, cpuSample{2000, 700}, 0}, // idle went backwards
		{cpuSample{1000, 0}, cpuSample{2000, 1500}, 0},  // idle delta > total delta
		{cpuSample{1000, 1000}, cpuSample{2000, 1000}, 100},
		{cpuSample{1000, 800}, cpuSample{2000, 1300}, 50},
	}
	for i, c := range cases {
		if got := cpuPercent(c.first, c.second); got != c.want || math.IsNaN(got) {
			t.Errorf("case %d: cpuPercent=%v want %v", i, got, c.want)
		}
	}
	if clampPercent(math.NaN()) != 0 || clampPercent(-5) != 0 || clampPercent(150) != 100 {
		t.Error("clampPercent wrong")
	}
}

// Finding 7: IsActive error surfaces as a warn event (deduped).
func TestIsActiveErrorWarnEvent(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\n")
	writeFixture(t, dir, "meminfo", "MemTotal: 1000000 kB\nMemAvailable: 900000 kB\n")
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

	runner := &fakeRunner{err: errors.New("systemctl exploded")}
	agent := &Agent{
		Config: Config{
			Source: "test-vps", DiskPath: "/", DiskCritical: 90, RAMCritical: 95,
			AlertCooldown: time.Hour, WatchServices: []string{"nginx"},
		},
		Metrics: MetricsCollector{
			ProcRoot: dir, SampleDelay: time.Millisecond,
			Statfs: func(string) (uint64, uint64, error) { return 100 << 30, 50 << 30, nil },
		},
		Systemd: Systemd{Runner: runner},
		Brain:   &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}},
	}
	_, events, err := agent.CheckOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || len(received) != 1 || received[0].Severity != "warn" ||
		!strings.Contains(received[0].Summary, "check failed") {
		t.Fatalf("events=%+v received=%+v, want one warn check-failed event", events, received)
	}
	// Cooldown dedupes the warn event too.
	if _, _, err := agent.CheckOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(received) != 1 {
		t.Errorf("warn event re-sent inside cooldown: %d total", len(received))
	}
}
