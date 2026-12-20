package main

import (
	"strings"
	"testing"
)

// Batch C: daemon secrets must be pairwise distinct when set; the
// VPS_AGENT_TOKEN-unset fallback to BRAIN_API_TOKEN stays explicit.
func TestSecretDistinctnessBatchC(t *testing.T) {
	collisions := map[string]func(map[string]string){
		"brain == approval": func(m map[string]string) {
			m["KELLA_APPROVAL_SECRET"] = m["BRAIN_API_TOKEN"]
		},
		"brain == vps": func(m map[string]string) {
			m["VPS_AGENT_TOKEN"] = m["BRAIN_API_TOKEN"]
		},
		"approval == vps": func(m map[string]string) {
			m["VPS_AGENT_TOKEN"] = m["KELLA_APPROVAL_SECRET"]
		},
	}
	for name, mutate := range collisions {
		m := baseConfigMap()
		mutate(m)
		_, err := loadConfig(configGetter(m))
		if err == nil {
			t.Errorf("%s: config accepted, want distinctness error", name)
			continue
		}
		if !strings.Contains(err.Error(), "must be distinct") {
			t.Errorf("%s: error = %v, want distinctness message", name, err)
		}
		if strings.Contains(err.Error(), m["BRAIN_API_TOKEN"]) {
			t.Errorf("%s: error leaks the secret value", name)
		}
	}

	// Distinct dedicated token accepted and used for poll/result.
	m := baseConfigMap()
	m["VPS_AGENT_TOKEN"] = "vps-token-0123456789ab"
	cfg, err := loadConfig(configGetter(m))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CommandToken() != "vps-token-0123456789ab" {
		t.Errorf("CommandToken = %q, want dedicated token", cfg.CommandToken())
	}

	// Unset: documented fallback to the Brain token.
	cfg, err = loadConfig(configGetter(baseConfigMap()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CommandToken() != cfg.BrainToken {
		t.Errorf("unset VPS_AGENT_TOKEN must fall back to BRAIN_API_TOKEN")
	}
}
