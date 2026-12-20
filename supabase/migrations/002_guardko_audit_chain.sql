-- Guardko Batch C: audit hash chain + completion entries.
-- Apply BEFORE upgrading the Brain when Supabase mirroring is on:
-- the Brain now appends COMPLETED entries (after each execution
-- outcome) and sends prev_hash/hash chain columns. Without this
-- migration those inserts fail and LOGGED/CONFIRMED actions fail
-- closed (by design), so apply it first.

alter table public.guardko_audit_logs
  add column if not exists prev_hash text,
  add column if not exists hash text;

alter table public.guardko_audit_logs
  drop constraint if exists guardko_audit_logs_decision_check;

alter table public.guardko_audit_logs
  add constraint guardko_audit_logs_decision_check
  check (decision in
    ('ALLOW', 'DENY', 'NEEDS_APPROVAL', 'APPROVAL_ISSUED', 'COMPLETED'));
