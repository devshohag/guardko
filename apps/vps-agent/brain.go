package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Event matches the Phase 1.1 Event contract / Brain /v1/events/ingest.
type Event struct {
	Source          string            `json:"source"`
	Severity        string            `json:"severity"` // info | warn | critical
	Summary         string            `json:"summary"`
	SuggestedToolID string            `json:"suggested_tool_id,omitempty"`
	SuggestedParams map[string]string `json:"suggested_params,omitempty"`
}

// BrainClient pushes events outbound to the Cloud Brain. The daemon
// opens no inbound listener.
type BrainClient struct {
	BaseURL string
	Token   string
	// CommandToken is the dedicated VPS_AGENT_TOKEN for poll/result;
	// empty falls back to Token. Event ingest always uses Token.
	CommandToken string
	AgentID      string
	HTTP         *http.Client
	MaxRetries   int
	Backoff      time.Duration
	Sleep        func(time.Duration)
}

func (c *BrainClient) httpClient() *http.Client {
	base := c.HTTP
	if base == nil {
		base = &http.Client{Timeout: 10 * time.Second}
	}
	// Never follow redirects: a 3xx (same-host, cross-host, or an
	// https->http downgrade) must not carry the Bearer <redacted> to a
	// different endpoint. The 3xx response is surfaced as an error by
	// SendEvent and the event is not marked delivered.
	clone := *base
	clone.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &clone
}

// SendEvent POSTs one event with Bearer auth, retrying transient
// failures (network, 429, 5xx) with capped backoff. The token is never
// logged or included in errors.
func (c *BrainClient) SendEvent(ctx context.Context, ev Event) error {
	body, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	if c.MaxRetries < 0 {
		return fmt.Errorf("brain client MaxRetries must be >= 0, got %d", c.MaxRetries)
	}
	if c.Backoff < 0 {
		return fmt.Errorf("brain client Backoff must be >= 0, got %s", c.Backoff)
	}
	retries := c.MaxRetries
	if retries == 0 {
		retries = 3
	}
	backoff := c.Backoff
	if backoff == 0 {
		backoff = 500 * time.Millisecond
	}
	var lastErr error
	for attempt := 0; attempt <= retries; attempt++ {
		if attempt > 0 {
			delay := backoff << (attempt - 1)
			if delay <= 0 || delay > 5*time.Second {
				delay = 5 * time.Second
			}
			if c.Sleep != nil {
				c.Sleep(delay)
			} else {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(delay):
				}
			}
		}
		status, err := c.postOnce(ctx, body)
		if err == nil && status >= 200 && status < 300 {
			return nil
		}
		if err != nil {
			lastErr = err
			continue
		}
		if status >= 300 && status < 400 {
			return fmt.Errorf("brain ingest returned HTTP %d redirect, refusing to follow (check BRAIN_URL)", status)
		}
		lastErr = fmt.Errorf("brain ingest returned HTTP %d", status)
		if status != http.StatusTooManyRequests && status < 500 {
			return lastErr // auth/validation errors will not heal by retrying
		}
	}
	return lastErr
}

func (c *BrainClient) postOnce(ctx context.Context, body []byte) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		c.BaseURL+"/v1/events/ingest", bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return 0, fmt.Errorf("brain ingest request failed: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return resp.StatusCode, nil
}

func (c *BrainClient) commandToken() string {
	if c.CommandToken != "" {
		return c.CommandToken
	}
	return c.Token
}

// doJSON performs one request (no redirect following), returning the
// status and a capped response body. Tokens never appear in errors.
func (c *BrainClient) doJSON(ctx context.Context, method, path, token string, body []byte) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, reader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("brain request failed: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return resp.StatusCode, nil, fmt.Errorf("brain response read failed: %w", err)
	}
	return resp.StatusCode, data, nil
}

// PollCommands fetches queued commands for this agent (outbound only).
func (c *BrainClient) PollCommands(ctx context.Context) ([]VpsCommand, error) {
	agentID := c.AgentID
	if agentID == "" {
		agentID = "vps-agent"
	}
	status, data, err := c.doJSON(ctx, http.MethodGet,
		"/v1/vps/commands/poll?agent_id="+url.QueryEscape(agentID),
		c.commandToken(), nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("brain command poll returned HTTP %d", status)
	}
	var payload struct {
		Commands []VpsCommand `json:"commands"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, fmt.Errorf("brain command poll returned invalid JSON")
	}
	if len(payload.Commands) > 20 {
		return nil, fmt.Errorf("brain command poll returned too many commands")
	}
	return payload.Commands, nil
}

// PostCommandResult reports one command outcome back to the Brain.
func (c *BrainClient) PostCommandResult(ctx context.Context, commandID string, result CommandResult) error {
	agentID := c.AgentID
	if agentID == "" {
		agentID = "vps-agent"
	}
	result.AgentID = agentID
	if result.CompletedAt == "" {
		result.CompletedAt = time.Now().UTC().Format(time.RFC3339)
	}
	body, err := json.Marshal(result)
	if err != nil {
		return err
	}
	status, _, err := c.doJSON(ctx, http.MethodPost,
		"/v1/vps/commands/"+url.PathEscape(commandID)+"/result",
		c.commandToken(), body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("brain command result returned HTTP %d", status)
	}
	return nil
}
