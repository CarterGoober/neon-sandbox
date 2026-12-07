-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Creates the single row the host queries every four hours so a free project is
-- not paused for inactivity. Supabase counts user database activity, so this
-- table read is the signal that actually protects the project; the Storage
-- heartbeat the host falls back to reports itself as "weak" in /health.
-- The anon key may read this row and nothing else.

create table if not exists public.keepalive (
  id int primary key,
  seen timestamptz not null default now()
);

insert into public.keepalive (id) values (1) on conflict (id) do nothing;

alter table public.keepalive enable row level security;

create policy "anon can read keepalive"
  on public.keepalive for select to anon using (true);
