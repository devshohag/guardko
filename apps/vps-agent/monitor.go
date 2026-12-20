package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// Agent wires metrics, systemd checks, approvals and the Brain client.
type Agent struct {
	Config   Config
	Metrics  MetricsCollector
	Systemd  Systemd
	Brain    *BrainClient
	Approval *ApprovalVerifier
	Logger   *slog.Logger
	Now      func() time.Time

	mu           sync.Mutex
	lastSent     map[string]time.Time
	seenCommands map[string]CommandResult
}

func (a *Agent) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}

func (a *Agent) log() *slog.Logger {
	if a.Logger != nil {
		return a.Logger
	}
	return slog.Default()
}

// RestartService restarts an allowlisted service only after consuming a
// valid signed approval (vps.restart_allowlisted_service, CONFIRMED).
func (a *Agent) RestartService(ctx context.Context, service, token string) error {
	if err := a.Approval.VerifyAndConsume(token, service); err != nil {
		a.log().Warn("restart refused", "service", service, "reason", err.Error())
		return err
	}
	if err := a.Systemd.restartUnit(ctx, service); err != nil {
		a.log().Error("restart failed", "service", service, "error", err.Error())
		return err
	}
	a.log().Info("service restarted with signed approval", "service", service)
	return nil
}

// CheckOnce collects metrics, evaluates critical thresholds and watched
// services, and pushes critical events to the Brain (with cooldown
// dedupe). It returns the metrics and the events it attempted to send.
func (a *Agent) CheckOnce(ctx context.Context) (Metrics, []Event, error) {
	// A metrics failure must not suppress service-down alerts: collect
	// what we can, still check watched services, send every event, and
	// aggregate all errors for the caller/log.
	m, metricsErr := a.Metrics.Collect()
	var events []Event
	if metricsErr == nil && m.DiskPercent > a.Config.DiskCritical {
		events = append(events, Event{
			Source:   a.Config.Source,
			Severity: "critical",
			Summary: fmt.Sprintf("Disk usage critical: %.1f%% of %.1f GB used on %s",
				m.DiskPercent, m.DiskTotalGB, a.Config.DiskPath),
		})
	}
	if metricsErr == nil && m.RAMPercent > a.Config.RAMCritical {
		events = append(events, Event{
			Source:   a.Config.Source,
			Severity: "critical",
			Summary: fmt.Sprintf("RAM usage critical: %.1f%% (%d/%d MB used)",
				m.RAMPercent, m.RAMUsedMB, m.RAMTotalMB),
		})
	}
	for _, service := range a.Config.WatchServices {
		active, err := a.Systemd.IsActive(ctx, service)
		if err != nil {
			// Unknown state is not "down", but it must be visible:
			// log it and push a warn event (cooldown-deduped).
			a.log().Warn("service check failed", "service", service, "error", err.Error())
			events = append(events, Event{
				Source:   a.Config.Source,
				Severity: "warn",
				Summary:  fmt.Sprintf("Service %s check failed: %s", service, err.Error()),
			})
			continue
		}
		if !active {
			events = append(events, Event{
				Source:          a.Config.Source,
				Severity:        "critical",
				Summary:         fmt.Sprintf("Service %s is not active", service),
				SuggestedToolID: restartToolID,
				SuggestedParams: map[string]string{"service": service},
			})
		}
	}
	var errs []error
	if metricsErr != nil {
		errs = append(errs, fmt.Errorf("metrics collect: %w", metricsErr))
	}
	for _, ev := range events {
		if !a.shouldSend(ev) {
			continue
		}
		if err := a.Brain.SendEvent(ctx, ev); err != nil {
			a.log().Error("brain alert failed", "summary", ev.Summary, "error", err.Error())
			errs = append(errs, err)
			continue // not marked sent: retried next check
		}
		a.markSent(ev)
		a.log().Warn("critical alert sent to brain", "summary", ev.Summary)
	}
	return m, events, errors.Join(errs...)
}

func alertKey(ev Event) string {
	if ev.SuggestedToolID != "" && ev.SuggestedParams != nil && ev.SuggestedParams["service"] != "" {
		return ev.SuggestedToolID + ":" + ev.SuggestedParams["service"]
	}
	if svc, ok := strings.CutPrefix(ev.Summary, "Service "); ok {
		if name, _, found := strings.Cut(svc, " check failed"); found {
			return "service-check-failed:" + name
		}
	}
	// Threshold alerts key by kind, not exact percent, so 91% -> 92%
	// does not spam inside the cooldown.
	switch {
	case len(ev.Summary) >= 4 && ev.Summary[:4] == "Disk":
		return "disk-critical"
	case len(ev.Summary) >= 3 && ev.Summary[:3] == "RAM":
		return "ram-critical"
	default:
		return ev.Summary
	}
}

func (a *Agent) shouldSend(ev Event) bool {
	if a.Config.AlertCooldown <= 0 {
		return true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	last, ok := a.lastSent[alertKey(ev)]
	return !ok || a.now().Sub(last) >= a.Config.AlertCooldown
}

func (a *Agent) markSent(ev Event) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lastSent == nil {
		a.lastSent = map[string]time.Time{}
	}
	a.lastSent[alertKey(ev)] = a.now()
}

// Run is the daemon loop: check immediately, then every interval, until
// ctx is cancelled (SIGTERM/SIGINT). Check failures are logged, never
// fatal; config errors are caught before Run.
func (a *Agent) Run(ctx context.Context) error {
	a.log().Info("guardko vps-agent started",
		"source", a.Config.Source,
		"interval", a.Config.CheckInterval.String(),
		"poll_interval", a.Config.PollInterval.String(),
		"watch_services", a.Config.WatchServices)
	// Outbound command polling runs alongside the metrics/alert loop.
	go a.pollLoop(ctx)
	for {
		m, _, err := a.CheckOnce(ctx)
		if err != nil {
			a.log().Error("check failed", "error", err.Error())
		} else {
			a.log().Info("metrics",
				"cpu_percent", round1(m.CPUPercent),
				"ram_percent", round1(m.RAMPercent),
				"disk_percent", round1(m.DiskPercent),
				"load1", m.Load1)
		}
		select {
		case <-ctx.Done():
			a.log().Info("guardko vps-agent stopping")
			return nil
		case <-time.After(a.Config.CheckInterval):
		}
	}
}

func round1(f float64) float64 {
	return float64(int(f*10+0.5)) / 10
}
