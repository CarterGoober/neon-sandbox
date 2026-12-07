-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Creates the single row the host rewrites every minute so its liveness can be
-- checked from any browser: public/status.html reads it with the publishable
-- key. This is a different signal from keepalive.sql - that table proves the
-- database was read, this one proves the host itself is alive.
--
-- The row holds only a timestamp, the release, the protocol and the uptime. The
-- publishable key is in the page, so it can write this row too: the heartbeat
-- proves the host was running, not who wrote it. Limiting writes to id = 1 keeps
-- the table a single row that either is fresh or is not.

create table if not exists public.heartbeat (
  id int primary key,
  seen_at timestamptz not null,
  build text,
  protocol int,
  uptime_sec int
);

alter table public.heartbeat enable row level security;

create policy "anyone can read the heartbeat"
  on public.heartbeat for select to anon using (true);

create policy "the host can insert the heartbeat"
  on public.heartbeat for insert to anon with check (id = 1);

create policy "the host can update the heartbeat"
  on public.heartbeat for update to anon using (id = 1) with check (id = 1);
