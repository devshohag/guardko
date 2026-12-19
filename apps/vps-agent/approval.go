package main

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Signed restart approvals, wire-compatible with the Brain Kella gate
// (services/brain-gateway/src/approvalTokens.ts):
//
//	v1.<base64url(payload JSON)>.<base64url(HMAC-SHA256(secret, "v1."+body))>
//	payload = {tool_id, params_hash, exp (ms epoch), nonce}
//	params_hash = sha256 hex of canonical params JSON, here exactly
//	              {"service":"<allowlisted service>"}
//
// So a token the Brain issues for vps.restart_allowlisted_service after a
// human Confirm verifies here unchanged. The daemon only verifies and
// consumes; it never mints approvals.
const (
	restartToolID   = "vps.restart_allowlisted_service"
	maxApprovalTTL  = 60 * time.Second
	approvalSkew    = 5 * time.Second
	maxApprovalSize = 4096
)

type approvalPayload struct {
	ToolID     string `json:"tool_id"`
	ParamsHash string `json:"params_hash"`
	Exp        int64  `json:"exp"`
	Nonce      string `json:"nonce"`
}

func restartParamsHash(service string) string {
	canonical, _ := json.Marshal(map[string]string{"service": service})
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:])
}

// ApprovalVerifier verifies + consumes single-use restart approvals.
// When NoncePath is set, the nonce file is flock(2)-locked across the
// whole load-check-append sequence, so replay protection holds across
// processes and daemon restarts inside the token's 60s window, and the
// record is fsynced before the restart runs. Without NoncePath the
// consumed set is in-memory only: single-use holds within this one
// process only (config requires an explicit opt-in for that mode).
type ApprovalVerifier struct {
	Secret    string
	NoncePath string
	Now       func() time.Time

	mu       sync.Mutex
	consumed map[string]int64 // nonce -> exp ms
	loaded   bool
}

func (v *ApprovalVerifier) now() time.Time {
	if v.Now != nil {
		return v.Now()
	}
	return time.Now()
}

// VerifyAndConsume checks signature, expiry, tool/service binding and
// single-use, consuming the nonce atomically before returning success.
func (v *ApprovalVerifier) VerifyAndConsume(token, service string) error {
	if !isAllowlisted(service) {
		return fmt.Errorf("service %q is not in the hardcoded allowlist", service)
	}
	if len(v.Secret) < 16 {
		return fmt.Errorf("approval secret not configured")
	}
	if token == "" {
		return fmt.Errorf("signed approval token is required to restart %s", service)
	}
	if len(token) > maxApprovalSize {
		return fmt.Errorf("approval token too large")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "v1" || parts[1] == "" || parts[2] == "" {
		return fmt.Errorf("malformed approval token")
	}
	mac := hmac.New(sha256.New, []byte(v.Secret))
	mac.Write([]byte("v1." + parts[1]))
	expected := mac.Sum(nil)
	presented, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(expected, presented) {
		return fmt.Errorf("approval token signature mismatch")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return fmt.Errorf("malformed approval token payload")
	}
	var p approvalPayload
	if err := json.Unmarshal(raw, &p); err != nil ||
		p.ToolID == "" || p.ParamsHash == "" || p.Nonce == "" || p.Exp == 0 {
		return fmt.Errorf("malformed approval token payload")
	}
	now := v.now()
	if now.UnixMilli() >= p.Exp {
		return fmt.Errorf("approval token expired")
	}
	if time.UnixMilli(p.Exp).Sub(now) > maxApprovalTTL+approvalSkew {
		return fmt.Errorf("approval token expiry exceeds 60s TTL")
	}
	if p.ToolID != restartToolID {
		return fmt.Errorf("approval token was issued for a different tool")
	}
	if !hmac.Equal([]byte(p.ParamsHash), []byte(restartParamsHash(service))) {
		return fmt.Errorf("approval token was issued for a different service")
	}

	v.mu.Lock()
	defer v.mu.Unlock()
	if v.consumed == nil {
		v.consumed = map[string]int64{}
	}
	if v.NoncePath == "" {
		// In-memory only (single process). See type comment.
		v.pruneLocked(now)
		if _, used := v.consumed[p.Nonce]; used {
			return fmt.Errorf("approval token already used (replay denied)")
		}
		v.consumed[p.Nonce] = p.Exp
		v.loaded = true
		return nil
	}
	// File-backed: hold an exclusive flock across load-check-append so
	// two processes cannot both accept the same token.
	f, err := openNonceFile(v.NoncePath)
	if err != nil {
		return fmt.Errorf("nonce store unavailable, refusing restart: %w", err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("nonce store lock failed, refusing restart: %w", err)
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN) //nolint:errcheck
	// Reload from disk under the lock on every verify: another process
	// may have consumed nonces since our last check. Any load error is
	// fail-closed and v.loaded stays false, so the next attempt retries
	// the load instead of trusting a partial/empty set.
	records, err := readNonceRecords(f)
	if err != nil {
		return fmt.Errorf("nonce store unavailable, refusing restart: %w", err)
	}
	// Bound store growth: once it holds >1000 records, rewrite it under
	// the same flock keeping only unexpired + recently-expired (10m)
	// records. Unexpired records always survive, so replay of a live
	// token is still denied after pruning.
	if len(records) > maxNonceRecords {
		records, err = pruneNonceFile(f, records, now)
		if err != nil {
			return fmt.Errorf("nonce store prune failed, refusing restart: %w", err)
		}
	}
	v.loaded = true
	for nonce, exp := range records {
		v.consumed[nonce] = exp
	}
	v.pruneLocked(now)
	if _, used := v.consumed[p.Nonce]; used {
		return fmt.Errorf("approval token already used (replay denied)")
	}
	if err := appendNonceRecord(f, p.Nonce, p.Exp); err != nil {
		return fmt.Errorf("nonce store write failed, refusing restart: %w", err)
	}
	v.consumed[p.Nonce] = p.Exp
	return nil
}

func (v *ApprovalVerifier) pruneLocked(now time.Time) {
	for nonce, exp := range v.consumed {
		if now.UnixMilli() >= exp {
			delete(v.consumed, nonce)
		}
	}
}

type nonceRecord struct {
	Nonce string `json:"nonce"`
	Exp   int64  `json:"exp"`
}

// maxNonceLine bounds one nonce record; a longer line means the store
// is corrupt and verification must fail closed, never skip the line.
const maxNonceLine = 4096

// openNonceFile opens the nonce store fail-closed against symlink and
// permission attacks: O_NOFOLLOW (a symlinked store is refused, never
// followed), an existing group/world-writable file is refused (someone
// else could delete replay records), and a group/world-writable parent
// directory is refused (someone else could replace the file). The
// systemd unit's StateDirectoryMode=0700 satisfies the parent check;
// a bare /tmp/... path does not — use a private subdirectory. The file
// is fchmod'ed 0600 on every open.
func openNonceFile(path string) (*os.File, error) {
	dir := filepath.Dir(path)
	if dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	parent := dir
	if parent == "" {
		parent = "."
	}
	info, err := os.Stat(parent)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("nonce store parent %q is not a directory", parent)
	}
	if info.Mode().Perm()&0o022 != 0 {
		return nil, fmt.Errorf("nonce store parent %q is group/world-writable (%04o), refusing", parent, info.Mode().Perm())
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		f.Close()
		return nil, fmt.Errorf("nonce store %q is not a regular file", path)
	}
	if fi.Mode().Perm()&0o022 != 0 {
		f.Close()
		return nil, fmt.Errorf("nonce store %q is group/world-writable (%04o), refusing", path, fi.Mode().Perm())
	}
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// Pruning bounds: rewrite once the store exceeds maxNonceRecords,
// keeping records that expired at most nonceRetention ago (tokens live
// 60s, so 10m is generous). Caller must hold the flock.
const (
	maxNonceRecords = 1000
	nonceRetention  = 10 * time.Minute
)

// pruneNonceFile rewrites the store in place with only retained
// records and returns them. It overwrites before truncating, so a
// crash mid-rewrite leaves a corrupt (fail-closed) store rather than
// a silently emptied one that would resurrect replayed tokens.
func pruneNonceFile(f *os.File, records map[string]int64, now time.Time) (map[string]int64, error) {
	cutoff := now.Add(-nonceRetention).UnixMilli()
	kept := map[string]int64{}
	for nonce, exp := range records {
		if exp > cutoff {
			kept[nonce] = exp
		}
	}
	nonces := make([]string, 0, len(kept))
	for nonce := range kept {
		nonces = append(nonces, nonce)
	}
	sort.Strings(nonces)
	var buf bytes.Buffer
	for _, nonce := range nonces {
		line, _ := json.Marshal(nonceRecord{Nonce: nonce, Exp: kept[nonce]})
		buf.Write(append(line, '\n'))
	}
	if _, err := f.Seek(0, 0); err != nil {
		return nil, err
	}
	if _, err := f.Write(buf.Bytes()); err != nil {
		return nil, err
	}
	if err := f.Truncate(int64(buf.Len())); err != nil {
		return nil, err
	}
	if err := f.Sync(); err != nil {
		return nil, err
	}
	return kept, nil
}

// readNonceRecords parses the whole nonce file strictly: any malformed
// or oversized line is an error (fail-closed), never silently skipped,
// because a skipped line could be the record that blocks a replay.
func readNonceRecords(f *os.File) (map[string]int64, error) {
	if _, err := f.Seek(0, 0); err != nil {
		return nil, err
	}
	records := map[string]int64{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 1024), maxNonceLine)
	for sc.Scan() {
		var rec nonceRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil || rec.Nonce == "" || rec.Exp <= 0 {
			return nil, fmt.Errorf("corrupt nonce record in store")
		}
		records[rec.Nonce] = rec.Exp
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("read nonce store: %w", err)
	}
	return records, nil
}

func appendNonceRecord(f *os.File, nonce string, exp int64) error {
	if _, err := f.Seek(0, 2); err != nil {
		return err
	}
	line, _ := json.Marshal(nonceRecord{Nonce: nonce, Exp: exp})
	if _, err := f.Write(append(line, '\n')); err != nil {
		return err
	}
	return f.Sync()
}
