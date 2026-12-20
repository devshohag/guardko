package main

// Outbound command polling (Phase 1.8 Task 2). The daemon polls the
// Brain for queued vps.* commands, executes ONLY the 3 locked VPS
// tools, and posts results back. No inbound listener, no shell:
// metrics from /proc, logs via allowlisted journalctl argv, restart
// via allowlisted systemctl argv after signed-approval verification.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// VpsCommand is one queued command from GET /v1/vps/commands/poll.
// ApprovalToken is present only on restart commands and is never
// logged.
type VpsCommand struct {
	CommandID     string            `json:"command_id"`
	ToolID        string            `json:"tool_id"`
	Params        map[string]string `json:"params"`
	QueuedAt      string            `json:"queued_at"`
	ExpiresAt     string            `json:"expires_at"`
	ApprovalToken string            `json:"approval_token,omitempty"`
}

// CommandResult is posted to /v1/vps/commands/:id/result.
type CommandResult struct {
	AgentID     string          `json:"agent_id"`
	OK          bool            `json:"ok"`
	Output      json.RawMessage `json:"output,omitempty"`
	Error       string          `json:"error,omitempty"`
	CompletedAt string          `json:"completed_at"`
}

const (
	maxCommandOutputBytes = 64 << 10
	maxSeenCommands       = 256
)

// executeCommand runs one command and returns its result. Unknown
// tools, bad params, non-allowlisted services, and unsigned/expired/
// replayed restart approvals are rejected as ok=false results — the
// daemon never executes anything outside the 3 locked tools.
func (a *Agent) executeCommand(ctx context.Context, cmd VpsCommand) CommandResult {
	fail := func(err error) CommandResult {
		return CommandResult{OK: false, Error: truncate(err.Error(), 500)}
	}
	exp, err := time.Parse(time.RFC3339, cmd.ExpiresAt)
	if err != nil {
		return fail(fmt.Errorf("command has missing/malformed expires_at; refusing to execute"))
	}
	if !a.now().Before(exp) {
		return fail(fmt.Errorf("command expired before execution"))
	}
	switch cmd.ToolID {
	case "vps.metrics":
		if len(cmd.Params) != 0 {
			return fail(fmt.Errorf("vps.metrics takes no params"))
		}
		m, err := a.Metrics.Collect()
		if err != nil {
			return fail(fmt.Errorf("metrics collect: %w", err))
		}
		return okResult(m)
	case "vps.tail_service_logs":
		service, err := singleServiceParam(cmd.Params)
		if err != nil {
			return fail(err)
		}
		out, err := a.Systemd.TailLogs(ctx, service, 100)
		if err != nil {
			return fail(err)
		}
		lines, truncated := capLogLines(splitLines(out))
		return okResult(map[string]any{
			"service":   service,
			"lines":     lines,
			"truncated": truncated,
		})
	case restartToolID:
		service, err := singleServiceParam(cmd.Params)
		if err != nil {
			return fail(err)
		}
		// Verify + consume the signed approval and re-check the
		// allowlist (inside RestartService/restartUnit) before any
		// systemctl call. Missing/invalid/expired/replayed token or
		// non-allowlisted service: rejected, nothing executes.
		if err := a.RestartService(ctx, service, cmd.ApprovalToken); err != nil {
			return fail(err)
		}
		return okResult(map[string]any{"service": service, "restarted": true})
	default:
		return fail(fmt.Errorf("tool %q is not a locked VPS tool; refused", cmd.ToolID))
	}
}

func singleServiceParam(params map[string]string) (string, error) {
	if len(params) != 1 {
		return "", fmt.Errorf("exactly one service param is required")
	}
	service := params["service"]
	if service == "" {
		return "", fmt.Errorf("service param is required")
	}
	if !isAllowlisted(service) {
		return "", fmt.Errorf("service %q is not in the hardcoded allowlist", service)
	}
	return service, nil
}

// capLogLines caps log lines BEFORE marshaling, accounting for JSON
// string escaping per line plus wrapper overhead, so the marshaled
// result stays within maxCommandOutputBytes as valid JSON. A single
// over-long line is truncated on a UTF-8 boundary.
func capLogLines(lines []string) ([]string, bool) {
	const wrapperOverhead = 128 // service/truncated/keys/brackets
	budget := maxCommandOutputBytes - wrapperOverhead
	out := make([]string, 0, len(lines))
	used := 0
	for _, line := range lines {
		encoded, err := json.Marshal(line)
		if err != nil {
			continue
		}
		cost := len(encoded) + 1 // comma
		if used+cost > budget {
			if len(out) == 0 {
				// Keep a truncated prefix of the first line.
				keep := budget - 3 // quotes + comma
				for keep > 0 {
					prefix := truncateUTF8(line, keep)
					enc, _ := json.Marshal(prefix)
					if len(enc)+1 <= budget {
						out = append(out, prefix)
						break
					}
					keep -= len(enc) + 1 - budget
				}
			}
			return out, true
		}
		used += cost
		out = append(out, line)
	}
	return out, false
}

func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	s = s[:max]
	for len(s) > 0 && !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}

// okResult marshals output, and if it exceeds the cap wraps it in a
// valid-JSON truncated envelope (never slices raw JSON, which would
// produce invalid JSON the Brain would reject).
func okResult(output any) CommandResult {
	raw, err := json.Marshal(output)
	if err != nil {
		return CommandResult{OK: false, Error: "result encoding failed"}
	}
	if len(raw) <= maxCommandOutputBytes {
		return CommandResult{OK: true, Output: raw}
	}
	// Binary-search the longest preview whose escaped wrapper fits.
	lo, hi := 0, len(raw)
	var best []byte
	for lo <= hi {
		mid := (lo + hi) / 2
		preview := strings.ToValidUTF8(truncateUTF8(string(raw), mid), "")
		wrapped, err := json.Marshal(map[string]any{
			"truncated":      true,
			"original_bytes": len(raw),
			"preview":        preview,
		})
		if err != nil {
			return CommandResult{OK: false, Error: "result encoding failed"}
		}
		if len(wrapped) <= maxCommandOutputBytes {
			best = wrapped
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	return CommandResult{OK: true, Output: best}
}

func splitLines(s string) []string {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return []string{}
	}
	return strings.Split(s, "\n")
}

func truncate(s string, max int) string {
	if len(s) > max {
		return s[:max]
	}
	return s
}

// pollOnce polls once, executes each new command, and posts results.
// Command IDs are deduped in-process: a re-offered command (lost
// result response) re-posts its cached result instead of executing
// twice. Returns the number of commands handled.
func (a *Agent) pollOnce(ctx context.Context) (int, error) {
	commands, err := a.Brain.PollCommands(ctx)
	if err != nil {
		return 0, err
	}
	var postErrs []error
	for _, cmd := range commands {
		if ctx.Err() != nil {
			postErrs = append(postErrs, ctx.Err())
			break
		}
		if cmd.CommandID == "" || len(cmd.CommandID) > 128 {
			a.log().Warn("skipping command with invalid id")
			continue
		}
		result, seen := a.seenResult(cmd.CommandID)
		if !seen {
			result = a.executeCommand(ctx, cmd)
			a.rememberResult(cmd.CommandID, result)
		}
		if err := a.Brain.PostCommandResult(ctx, cmd.CommandID, result); err != nil {
			// Result stays cached; next poll re-posts without
			// re-executing (restart nonce also blocks replays).
			// Continue with the rest of the batch: one failed post
			// must not starve later claimed commands until expiry.
			a.log().Error("command result post failed",
				"command_id", cmd.CommandID, "tool_id", cmd.ToolID,
				"error", err.Error())
			postErrs = append(postErrs,
				fmt.Errorf("post result %s: %w", cmd.CommandID, err))
			continue
		}
		a.log().Info("vps command handled",
			"command_id", cmd.CommandID, "tool_id", cmd.ToolID, "ok", result.OK)
	}
	return len(commands), errors.Join(postErrs...)
}

func (a *Agent) seenResult(id string) (CommandResult, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	result, ok := a.seenCommands[id]
	return result, ok
}

func (a *Agent) rememberResult(id string, result CommandResult) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.seenCommands == nil {
		a.seenCommands = map[string]CommandResult{}
	}
	if len(a.seenCommands) >= maxSeenCommands {
		// Bounded memory: drop the cache (Brain queue TTL + restart
		// nonce still prevent harmful replays).
		a.seenCommands = map[string]CommandResult{}
	}
	a.seenCommands[id] = result
}

// pollLoop polls every PollInterval (default 5s) with exponential
// backoff on failure (cap 60s) until ctx is cancelled.
func (a *Agent) pollLoop(ctx context.Context) {
	interval := a.Config.PollInterval
	if interval <= 0 {
		interval = 5 * time.Second
	}
	backoff := interval
	for {
		_, err := a.pollOnce(ctx)
		delay := interval
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			a.log().Warn("command poll failed", "error", err.Error(),
				"retry_in", backoff.String())
			delay = backoff
			backoff *= 2
			if backoff > 60*time.Second {
				backoff = 60 * time.Second
			}
		} else {
			backoff = interval
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}
