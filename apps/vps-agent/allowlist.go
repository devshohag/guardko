package main

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// Hardcoded service allowlist (ROADMAP Phase 1.4). This is the complete
// set of systemd units the daemon can ever inspect or restart. There is
// deliberately no configuration to widen it: adding a service means a
// code change + review.
var allowlistedServices = []string{
	"nginx", "postfix", "dovecot", "docker", "mysql", "mariadb", "php8.3-fpm",
}

// Absolute program paths: never resolved through PATH, so a writable
// PATH entry cannot substitute a fake systemctl/journalctl.
const (
	systemctlPath  = "/usr/bin/systemctl"
	journalctlPath = "/usr/bin/journalctl"
)

func isAllowlisted(service string) bool {
	for _, s := range allowlistedServices {
		if s == service {
			return true
		}
	}
	return false
}

// Runner executes a fixed program with an argv array. There is no shell
// anywhere in this daemon: implementations must use exec.Command-style
// argv execution, never a shell command string.
type Runner interface {
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
}

type execRunner struct{ maxOutput int }

func (r execRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	// name is only ever the compile-time constants systemctlPath /
	// journalctlPath from this package; args are fixed flags plus one
	// allowlisted unit name. No user input reaches argv unchecked.
	cmd := exec.CommandContext(ctx, name, args...)
	var buf cappedBuffer
	buf.limit = r.maxOutput
	if buf.limit <= 0 {
		buf.limit = 256 << 10
	}
	cmd.Stdout = &buf
	var errBuf cappedBuffer
	errBuf.limit = 16 << 10
	cmd.Stderr = &errBuf
	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg != "" {
			return buf.Bytes(), fmt.Errorf("%s: %w: %s", name, err, msg)
		}
		return buf.Bytes(), fmt.Errorf("%s: %w", name, err)
	}
	return buf.Bytes(), nil
}

type cappedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.Len(); room > 0 {
		if len(p) > room {
			b.Buffer.Write(p[:room])
		} else {
			b.Buffer.Write(p)
		}
	}
	return len(p), nil // report full write so the child never blocks
}

// Systemd performs allowlisted unit operations via fixed argv.
type Systemd struct {
	Runner  Runner
	Timeout time.Duration
}

func (s Systemd) run(ctx context.Context, name string, args ...string) ([]byte, error) {
	timeout := s.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return s.Runner.Run(ctx, name, args...)
}

func unitName(service string) (string, error) {
	if !isAllowlisted(service) {
		return "", fmt.Errorf("service %q is not in the hardcoded allowlist", service)
	}
	return service + ".service", nil
}

// IsActive reports whether an allowlisted unit is active.
func (s Systemd) IsActive(ctx context.Context, service string) (bool, error) {
	unit, err := unitName(service)
	if err != nil {
		return false, err
	}
	out, err := s.run(ctx, systemctlPath, "is-active", "--", unit)
	state := strings.TrimSpace(string(out))
	if state == "active" {
		return true, nil
	}
	if state != "" {
		return false, nil // inactive/failed/etc: a state, not an error
	}
	return false, err
}

const (
	maxLogLines = 500
	maxLogBytes = 128 << 10
)

// TailLogs returns the last lines of an allowlisted unit's journal,
// capped by both line count and bytes.
func (s Systemd) TailLogs(ctx context.Context, service string, lines int) (string, error) {
	unit, err := unitName(service)
	if err != nil {
		return "", err
	}
	if lines <= 0 {
		lines = 100
	}
	if lines > maxLogLines {
		lines = maxLogLines
	}
	out, err := s.run(ctx, journalctlPath,
		"-u", unit, "-n", fmt.Sprint(lines), "--no-pager", "-o", "short-iso")
	if err != nil {
		return "", err
	}
	if len(out) > maxLogBytes {
		out = out[len(out)-maxLogBytes:]
		if i := bytes.IndexByte(out, '\n'); i >= 0 {
			out = out[i+1:]
		}
	}
	return string(out), nil
}

// restartUnit restarts an allowlisted unit. Callers must verify a signed
// approval first (see approval.go); this function only re-checks the
// allowlist as defense in depth.
func (s Systemd) restartUnit(ctx context.Context, service string) error {
	unit, err := unitName(service)
	if err != nil {
		return err
	}
	_, err = s.run(ctx, systemctlPath, "restart", "--", unit)
	return err
}
