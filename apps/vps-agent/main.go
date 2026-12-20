// Guardko VPS Agent — Linux headless daemon (Phase 1.4).
//
// Outbound-only: reads metrics, tails allowlisted systemd logs, restarts
// allowlisted services only with a Brain-signed approval, and pushes
// critical alerts to the Cloud Brain. No inbound listener, no shell,
// no raw command execution — fixed argv against a hardcoded allowlist.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
)

var version = "0.1.0-phase1.4"

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "guardko-vps-agent:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("guardko-vps-agent", flag.ContinueOnError)
	once := fs.Bool("once", false, "run one metrics/alert check, print JSON, exit")
	showVersion := fs.Bool("version", false, "print version and exit")
	logsService := fs.String("logs", "", "print recent journal logs for an allowlisted service and exit")
	logLines := fs.Int("lines", 100, "log lines for --logs (capped at 500)")
	restart := fs.String("restart", "", "restart an allowlisted service (requires signed approval) and exit")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument(s): %s", strings.Join(fs.Args(), " "))
	}
	modes := 0
	for _, on := range []bool{*showVersion, *logsService != "", *restart != "", *once} {
		if on {
			modes++
		}
	}
	if modes > 1 {
		return fmt.Errorf("--version, --logs, --restart and --once are mutually exclusive")
	}
	if *showVersion {
		fmt.Println("guardko-vps-agent", version)
		return nil
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	switch {
	case *logsService != "":
		// Logs need no Brain/approval secrets: allowlist check only.
		out, err := Systemd{Runner: execRunner{}}.TailLogs(ctx, *logsService, *logLines)
		if err != nil {
			return err
		}
		fmt.Print(out)
		return nil
	case *restart != "":
		cfg, err := loadRestartConfig(os.Getenv)
		if err != nil {
			return err
		}
		warnMemoryNonce(logger, cfg)
		agent := &Agent{
			Config:   cfg,
			Systemd:  Systemd{Runner: execRunner{}},
			Approval: &ApprovalVerifier{Secret: cfg.ApprovalSecret, NoncePath: cfg.NoncePath},
			Logger:   logger,
		}
		// Token via env, not argv, so it never shows in process lists.
		token := os.Getenv("GUARDKO_APPROVAL_TOKEN")
		if err := agent.RestartService(ctx, *restart, token); err != nil {
			return err
		}
		fmt.Printf("restarted %s\n", *restart)
		return nil
	}

	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		return err
	}
	warnMemoryNonce(logger, cfg)
	agent := &Agent{
		Config: cfg,
		Metrics: MetricsCollector{
			ProcRoot: cfg.ProcRoot,
			DiskPath: cfg.DiskPath,
		},
		Systemd: Systemd{Runner: execRunner{}},
		Brain: &BrainClient{
			BaseURL: cfg.BrainURL, Token: cfg.BrainToken,
			CommandToken: cfg.VpsAgentToken, AgentID: cfg.AgentID,
		},
		Approval: &ApprovalVerifier{Secret: cfg.ApprovalSecret, NoncePath: cfg.NoncePath},
		Logger:   logger,
	}

	if *once {
		m, events, err := agent.CheckOnce(ctx)
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if encErr := enc.Encode(map[string]any{"metrics": m, "alerts": events}); encErr != nil {
			return encErr
		}
		return err
	}
	return agent.Run(ctx)
}

// warnMemoryNonce makes the in-memory-only replay mode loud at
// startup: single-use then holds only within this one process.
func warnMemoryNonce(logger *slog.Logger, cfg Config) {
	if cfg.NoncePath == "" {
		logger.Warn("GUARDKO_NONCE_PATH unset: approval replay protection is IN-MEMORY ONLY " +
			"(single process, lost on restart); set GUARDKO_NONCE_PATH in production")
	}
}
