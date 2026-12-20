package main

import (
	"fmt"
	"math"
	"net"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
)

// Config is loaded from environment only. Secrets never have defaults:
// the daemon fails fast when they are missing or too short.
type Config struct {
	BrainURL   string
	BrainToken string
	// VpsAgentToken is the dedicated poll/result token
	// (VPS_AGENT_TOKEN); empty means fall back to BrainToken.
	VpsAgentToken  string
	AgentID        string
	PollInterval   time.Duration
	ApprovalSecret string
	Source         string
	ProcRoot       string
	DiskPath       string
	NoncePath      string
	// AllowMemoryNonce is the explicit opt-in for in-memory-only replay
	// protection (single process). Without it GUARDKO_NONCE_PATH is
	// required so replay protection survives restarts/processes.
	AllowMemoryNonce bool
	CheckInterval    time.Duration
	AlertCooldown    time.Duration
	DiskCritical     float64 // percent
	RAMCritical      float64 // percent
	WatchServices    []string
}

func loadConfig(getenv func(string) string) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	cfg := Config{
		BrainURL:         strings.TrimRight(strings.TrimSpace(getenv("BRAIN_URL")), "/"),
		BrainToken:       getenv("BRAIN_API_TOKEN"),
		ApprovalSecret:   getenv("KELLA_APPROVAL_SECRET"),
		Source:           envOr(getenv, "GUARDKO_SOURCE", "vps-agent"),
		ProcRoot:         envOr(getenv, "GUARDKO_PROC_ROOT", "/proc"),
		DiskPath:         envOr(getenv, "GUARDKO_DISK_PATH", "/"),
		NoncePath:        strings.TrimSpace(getenv("GUARDKO_NONCE_PATH")),
		AllowMemoryNonce: strings.TrimSpace(getenv("GUARDKO_ALLOW_MEMORY_NONCE")) == "1",
		VpsAgentToken:    getenv("VPS_AGENT_TOKEN"),
		AgentID:          envOr(getenv, "GUARDKO_AGENT_ID", "vps-agent"),
		PollInterval:     5 * time.Second,
		CheckInterval:    60 * time.Second,
		AlertCooldown:    15 * time.Minute,
		DiskCritical:     90,
		RAMCritical:      95,
	}
	if cfg.BrainURL == "" {
		return cfg, fmt.Errorf("BRAIN_URL is required (e.g. https://brain.example.com)")
	}
	normalized, err := normalizeBrainURL(cfg.BrainURL)
	if err != nil {
		return cfg, err
	}
	cfg.BrainURL = normalized
	if len(cfg.BrainToken) < 16 {
		return cfg, fmt.Errorf("BRAIN_API_TOKEN is required (min 16 characters)")
	}
	if len(cfg.ApprovalSecret) < 16 {
		return cfg, fmt.Errorf("KELLA_APPROVAL_SECRET is required (min 16 characters, same secret as Brain)")
	}
	if cfg.VpsAgentToken != "" &&
		(len(cfg.VpsAgentToken) < 16 || strings.ContainsAny(cfg.VpsAgentToken, " \t\r\n")) {
		return cfg, fmt.Errorf("VPS_AGENT_TOKEN must be at least 16 characters without whitespace")
	}
	// Pairwise distinct whenever set (Batch C): a leaked daemon token
	// must not double as the operator token or the approval secret.
	// VPS_AGENT_TOKEN unset keeps the documented BRAIN_API_TOKEN
	// fallback for poll/result; that reuse is the operator's explicit
	// choice, and setting a dedicated token is recommended.
	if err := distinctSecrets(
		secretPair{"BRAIN_API_TOKEN", cfg.BrainToken},
		secretPair{"KELLA_APPROVAL_SECRET", cfg.ApprovalSecret},
		secretPair{"VPS_AGENT_TOKEN", cfg.VpsAgentToken},
	); err != nil {
		return cfg, err
	}
	if !validAgentID(cfg.AgentID) {
		return cfg, fmt.Errorf("GUARDKO_AGENT_ID must be 1-64 chars of [A-Za-z0-9._-] starting alphanumeric")
	}
	if err := cfg.requireNonceStore(); err != nil {
		return cfg, err
	}
	if v := strings.TrimSpace(getenv("GUARDKO_POLL_INTERVAL")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < time.Second || d > time.Minute {
			return cfg, fmt.Errorf("GUARDKO_POLL_INTERVAL must be a duration in [1s, 60s]")
		}
		cfg.PollInterval = d
	}
	if v := strings.TrimSpace(getenv("GUARDKO_CHECK_INTERVAL")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < 5*time.Second {
			return cfg, fmt.Errorf("GUARDKO_CHECK_INTERVAL must be a duration >= 5s")
		}
		cfg.CheckInterval = d
	}
	if v := strings.TrimSpace(getenv("GUARDKO_ALERT_COOLDOWN")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			return cfg, fmt.Errorf("GUARDKO_ALERT_COOLDOWN must be a duration > 0")
		}
		cfg.AlertCooldown = d
	}
	if cfg.DiskCritical, err = envPercent(getenv, "GUARDKO_DISK_CRITICAL_PERCENT", cfg.DiskCritical); err != nil {
		return cfg, err
	}
	if cfg.RAMCritical, err = envPercent(getenv, "GUARDKO_RAM_CRITICAL_PERCENT", cfg.RAMCritical); err != nil {
		return cfg, err
	}
	if v := strings.TrimSpace(getenv("GUARDKO_WATCH_SERVICES")); v != "" {
		seen := map[string]bool{}
		for _, s := range strings.Split(v, ",") {
			s = strings.TrimSpace(s)
			if s == "" || seen[s] {
				continue
			}
			if !isAllowlisted(s) {
				return cfg, fmt.Errorf("GUARDKO_WATCH_SERVICES: %q is not in the hardcoded allowlist", s)
			}
			seen[s] = true
			cfg.WatchServices = append(cfg.WatchServices, s)
		}
	}
	return cfg, nil
}

func envOr(getenv func(string) string, key, fallback string) string {
	if v := strings.TrimSpace(getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envPercent(getenv func(string) string, key string, fallback float64) (float64, error) {
	v := strings.TrimSpace(getenv(key))
	if v == "" {
		return fallback, nil
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f > 100 {
		return 0, fmt.Errorf("%s must be a percent in (0, 100]", key)
	}
	return f, nil
}

// requireNonceStore enforces persistent replay protection in
// production: GUARDKO_NONCE_PATH must be set unless the operator
// explicitly opts into in-memory-only nonces with
// GUARDKO_ALLOW_MEMORY_NONCE=1 (single process, lost on restart).
func (c Config) requireNonceStore() error {
	if c.NoncePath == "" && !c.AllowMemoryNonce {
		return fmt.Errorf("GUARDKO_NONCE_PATH is required for persistent replay protection " +
			"(or set GUARDKO_ALLOW_MEMORY_NONCE=1 for in-memory-only, single-process nonces)")
	}
	return nil
}

// normalizeBrainURL requires https (plain http only to loopback, for
// local dev), no userinfo/query/fragment, a port in 1-65535 when
// present, and a clean base path: duplicate slashes and "." segments
// are collapsed, while ".." segments and encoded traversal/separators
// (%2e, %2f, %5c) are rejected outright rather than cleaned, so the
// configured base can never escape to a different path than written.
// An optional base path is allowed (e.g. https://host/brain); events
// POST to <base>/v1/.... Returns the normalized URL, no trailing slash.
func normalizeBrainURL(raw string) (string, error) {
	invalid := fmt.Errorf("BRAIN_URL must be an https URL without credentials, query or fragment")
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" ||
		u.ForceQuery || u.Fragment != "" || u.RawFragment != "" || u.Opaque != "" {
		return "", invalid
	}
	switch u.Scheme {
	case "https":
	case "http":
		if !isLoopbackHost(u.Hostname()) {
			return "", fmt.Errorf("BRAIN_URL must use https (http is allowed only for loopback)")
		}
	default:
		return "", invalid
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("BRAIN_URL port must be in 1-65535")
		}
	} else if strings.HasSuffix(u.Host, ":") {
		return "", fmt.Errorf("BRAIN_URL port must be in 1-65535")
	}
	cleaned, err := cleanBrainBasePath(u.EscapedPath())
	if err != nil {
		return "", err
	}
	u.Path = cleaned
	u.RawPath = ""
	return strings.TrimRight(u.String(), "/"), nil
}

// cleanBrainBasePath validates and cleans the escaped base path.
// Segments are unescaped once for inspection: a segment that decodes
// to ".." (including %2e forms) or contains a decoded separator
// (%2f, %5c) or backslash/control characters is rejected. Remaining
// segments are path.Clean'ed (collapsing "//" and ".").
func cleanBrainBasePath(escaped string) (string, error) {
	if escaped == "" || escaped == "/" {
		return "", nil
	}
	segments := []string{}
	for _, seg := range strings.Split(escaped, "/") {
		if seg == "" {
			continue // duplicate or leading/trailing slash: collapse
		}
		lower := strings.ToLower(seg)
		if strings.Contains(lower, "%2e") || strings.Contains(lower, "%2f") ||
			strings.Contains(lower, "%5c") {
			return "", fmt.Errorf("BRAIN_URL base path must not contain encoded traversal or separators")
		}
		decoded, err := url.PathUnescape(seg)
		if err != nil {
			return "", fmt.Errorf("BRAIN_URL base path is not valid percent-encoding")
		}
		if decoded == ".." {
			return "", fmt.Errorf("BRAIN_URL base path must not contain .. segments")
		}
		if strings.ContainsAny(decoded, "\\") || strings.ContainsRune(decoded, 0) {
			return "", fmt.Errorf("BRAIN_URL base path must not contain backslashes or NUL")
		}
		for _, r := range decoded {
			if r < 0x20 || r == 0x7f {
				return "", fmt.Errorf("BRAIN_URL base path must not contain control characters")
			}
		}
		segments = append(segments, decoded)
	}
	if len(segments) == 0 {
		return "", nil
	}
	return path.Clean("/" + strings.Join(segments, "/")), nil
}

func isLoopbackHost(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// loadRestartConfig loads only what --restart needs: the approval
// secret and the nonce store. Brain settings are not required.
func loadRestartConfig(getenv func(string) string) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	cfg := Config{
		ApprovalSecret:   getenv("KELLA_APPROVAL_SECRET"),
		NoncePath:        strings.TrimSpace(getenv("GUARDKO_NONCE_PATH")),
		AllowMemoryNonce: strings.TrimSpace(getenv("GUARDKO_ALLOW_MEMORY_NONCE")) == "1",
	}
	if len(cfg.ApprovalSecret) < 16 {
		return cfg, fmt.Errorf("KELLA_APPROVAL_SECRET is required (min 16 characters, same secret as Brain)")
	}
	if err := cfg.requireNonceStore(); err != nil {
		return cfg, err
	}
	return cfg, nil
}

// validAgentID mirrors the Brain poll-route agent_id validation.
func validAgentID(id string) bool {
	if len(id) < 1 || len(id) > 64 {
		return false
	}
	for i, r := range id {
		alnum := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'
		if alnum || (i > 0 && (r == '.' || r == '_' || r == '-')) {
			continue
		}
		return false
	}
	return true
}

// CommandToken is the bearer for poll/result: dedicated token when
// configured, else the Brain token (Brain accepts either there).
func (c Config) CommandToken() string {
	if c.VpsAgentToken != "" {
		return c.VpsAgentToken
	}
	return c.BrainToken
}

type secretPair struct {
	name  string
	value string
}

// distinctSecrets fails when any two set (non-empty after trim)
// secrets share a value. Error names the pair, never the value.
func distinctSecrets(secrets ...secretPair) error {
	seen := map[string]string{}
	for _, secret := range secrets {
		value := strings.TrimSpace(secret.value)
		if value == "" {
			continue
		}
		if other, ok := seen[value]; ok {
			return fmt.Errorf("%s must be distinct from %s: "+
				"each Guardko secret must be its own random value", secret.name, other)
		}
		seen[value] = secret.name
	}
	return nil
}
