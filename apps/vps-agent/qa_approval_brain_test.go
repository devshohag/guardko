package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Finding 1: ProcSubset=pid would hide /proc/stat + /proc/meminfo.
func TestSystemdUnitHardening(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("deploy", "guardko-agent.service"))
	if err != nil {
		t.Fatal(err)
	}
	unit := string(raw)
	for _, bad := range []string{"\nProcSubset=pid", "ProtectKernelControlGroups"} {
		if strings.Contains(unit, bad) {
			t.Errorf("unit contains forbidden directive %q", bad)
		}
	}
	for _, want := range []string{
		"ProtectProc=invisible",
		"ProtectControlGroups=true",
		"StartLimitIntervalSec=",
		"StartLimitBurst=",
		"Environment=GUARDKO_NONCE_PATH=/var/lib/guardko/nonces.jsonl",
		"SupplementaryGroups=systemd-journal",
	} {
		if !strings.Contains(unit, want) {
			t.Errorf("unit missing %q", want)
		}
	}
}

// Finding 1: metrics failure must not suppress service-down alerts.
func TestCheckOnceMetricsErrorStillAlertsServiceDown(t *testing.T) {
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
		// Empty proc root: Collect() fails (no stat file).
		Metrics: MetricsCollector{ProcRoot: t.TempDir(), SampleDelay: time.Millisecond},
		Systemd: Systemd{Runner: runner},
		Brain:   &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}},
	}
	_, events, err := agent.CheckOnce(context.Background())
	if err == nil || !strings.Contains(err.Error(), "metrics collect") {
		t.Fatalf("err = %v, want aggregated metrics error", err)
	}
	if len(events) != 1 || len(received) != 1 {
		t.Fatalf("events=%d received=%d, want service-down alert sent despite metrics failure", len(events), len(received))
	}
	if received[0].Severity != "critical" || received[0].SuggestedParams["service"] != "nginx" {
		t.Errorf("unexpected alert: %+v", received[0])
	}
}

// Finding 2: corrupt/oversized nonce store fails closed, repeatedly.
func TestNonceStoreCorruptFailsClosedRepeatedly(t *testing.T) {
	for name, content := range map[string]string{
		"garbage line":   "not json\n",
		"empty nonce":    "{\"nonce\":\"\",\"exp\":9999999999999}\n",
		"oversized line": strings.Repeat("x", maxNonceLine+100) + "\n",
		"blank line":     "\n",
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(privateTempDir(t), "nonces.jsonl")
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			v := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
			token := mintToken(t, testSecret, "nginx", time.Now().Add(30*time.Second), "nonce-corrupt")
			for attempt := 0; attempt < 2; attempt++ {
				if err := v.VerifyAndConsume(token, "nginx"); err == nil {
					t.Fatalf("attempt %d: corrupt nonce store accepted token", attempt)
				}
				if v.loaded {
					t.Fatal("loaded=true after failed load (fail-open)")
				}
			}
		})
	}
}

// Finding 3: two verifier instances (processes) racing one token:
// exactly one accepts, via flock load-check-append.
func TestNonceCrossProcessReplayExactlyOneAccepts(t *testing.T) {
	path := filepath.Join(privateTempDir(t), "nonces.jsonl")
	token := mintToken(t, testSecret, "docker", time.Now().Add(30*time.Second), "nonce-race")
	verifiers := []*ApprovalVerifier{
		{Secret: testSecret, NoncePath: path},
		{Secret: testSecret, NoncePath: path},
	}
	var successes atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for _, v := range verifiers {
		wg.Add(1)
		go func(v *ApprovalVerifier) {
			defer wg.Done()
			<-start
			if err := v.VerifyAndConsume(token, "docker"); err == nil {
				successes.Add(1)
			}
		}(v)
	}
	close(start)
	wg.Wait()
	if successes.Load() != 1 {
		t.Fatalf("successes = %d, want exactly 1", successes.Load())
	}
	// A third, fresh verifier must also deny.
	v3 := &ApprovalVerifier{Secret: testSecret, NoncePath: path}
	if err := v3.VerifyAndConsume(token, "docker"); err == nil {
		t.Fatal("fresh verifier accepted replayed token")
	}
}

// Finding 4: redirects are never followed, token never forwarded.
func TestBrainClientRefusesRedirects(t *testing.T) {
	var targetHits atomic.Int32
	var targetAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/target" {
			targetHits.Add(1)
			targetAuth.Store(r.Header.Get("Authorization"))
			w.WriteHeader(http.StatusOK)
			return
		}
		http.Redirect(w, r, "/target", http.StatusTemporaryRedirect)
	}))
	defer srv.Close()

	client := &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}}
	err := client.SendEvent(context.Background(), Event{Source: "s", Severity: "critical", Summary: "x"})
	if err == nil || !strings.Contains(err.Error(), "redirect") {
		t.Fatalf("err = %v, want redirect refusal", err)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target hit %d times, auth=%v", targetHits.Load(), targetAuth.Load())
	}
}

func TestBrainClientRefusesHTTPSDowngradeRedirect(t *testing.T) {
	var plainHits atomic.Int32
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plainHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer plain.Close()
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plain.URL+"/v1/events/ingest", http.StatusMovedPermanently)
	}))
	defer tlsSrv.Close()

	client := &BrainClient{
		BaseURL: tlsSrv.URL, Token: "brain-token-0123456789",
		HTTP: tlsSrv.Client(), Sleep: func(time.Duration) {},
	}
	err := client.SendEvent(context.Background(), Event{Source: "s", Severity: "critical", Summary: "x"})
	if err == nil || !strings.Contains(err.Error(), "redirect") {
		t.Fatalf("err = %v, want downgrade redirect refusal", err)
	}
	if plainHits.Load() != 0 {
		t.Fatalf("downgrade target hit %d times (token would leak over http)", plainHits.Load())
	}
}

// Finding 4/7: redirect failure is not marked delivered (retried next
// check despite cooldown); negative MaxRetries is an error.
func TestRedirectNotMarkedDeliveredAndNegativeRetries(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\n")
	writeFixture(t, dir, "meminfo", "MemTotal: 1000000 kB\nMemAvailable: 900000 kB\n")
	writeFixture(t, dir, "loadavg", "0.10 0.10 0.10 1/100 1\n")
	writeFixture(t, dir, "uptime", "100.0 100.0\n")

	var ingestHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ingestHits.Add(1)
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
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
			Statfs: func(string) (uint64, uint64, error) { return 100 << 30, 50 << 30, nil },
		},
		Systemd: Systemd{Runner: runner},
		Brain:   &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", Sleep: func(time.Duration) {}},
	}
	for i := 0; i < 2; i++ {
		if _, _, err := agent.CheckOnce(context.Background()); err == nil {
			t.Fatalf("check %d: redirect accepted as delivered", i)
		}
	}
	if ingestHits.Load() != 2 {
		t.Fatalf("ingest hits = %d, want 2 (failed alert retried, not cooldown-suppressed)", ingestHits.Load())
	}

	bad := &BrainClient{BaseURL: srv.URL, Token: "brain-token-0123456789", MaxRetries: -1}
	if err := bad.SendEvent(context.Background(), Event{Source: "s", Severity: "warn", Summary: "x"}); err == nil {
		t.Fatal("negative MaxRetries accepted (silent success risk)")
	}
	if ingestHits.Load() != 2 {
		t.Fatal("negative MaxRetries still sent a request")
	}
}
