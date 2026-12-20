-- Guardko Phase 1.8 Task 4: optional Supabase persistence.
-- Apply in the Supabase SQL editor (or `supabase db push`) before
-- setting SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY on the Brain.
-- Audit rows store only the SHA-256 params hash + param key names,
-- never raw params, approval tokens, or secrets.

create extension if not exists pgcrypto;

create table if not exists public.guardko_audit_logs (
  id uuid primary key default gen_random_uuid(),
  ts timestamptz not null,
  tool_id text,
  risk_tier text,
  decision text not null
    check (decision in ('ALLOW', 'DENY', 'NEEDS_APPROVAL', 'APPROVAL_ISSUED')),
  reason text not null,
  params_hash text,
  param_keys text[] not null default '{}',
  created_at timestamptz not null default now()
);

create table if not exists public.guardko_catchup_brief (
  id uuid primary key default gen_random_uuid(),
  ts timestamptz not null,
  severity text not null check (severity in ('info', 'warn', 'critical')),
  source text not null default 'brain',
  summary text not null,
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.guardko_chat_messages (
  id uuid primary key,
  ts timestamptz not null,
  role text not null check (role in ('user', 'assistant')),
  text text not null,
  created_at timestamptz not null default now()
);

create index if not exists guardko_audit_logs_ts_idx
  on public.guardko_audit_logs (ts desc);
create index if not exists guardko_catchup_brief_unread_idx
  on public.guardko_catchup_brief (ts desc) where read = false;
create index if not exists guardko_chat_messages_ts_idx
  on public.guardko_chat_messages (ts desc);

-- Row Level Security: enabled with NO policies for anon/authenticated,
-- so only the service_role key (which bypasses RLS) can read or write.
-- The Brain is the only client and always uses the service-role key
-- server-side; never expose it to the desktop/PWA clients.
alter table public.guardko_audit_logs enable row level security;
alter table public.guardko_catchup_brief enable row level security;
alter table public.guardko_chat_messages enable row level security;

revoke all on public.guardko_audit_logs from anon, authenticated;
revoke all on public.guardko_catchup_brief from anon, authenticated;
revoke all on public.guardko_chat_messages from anon, authenticated;
