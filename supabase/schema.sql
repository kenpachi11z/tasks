-- Progress — Task & Reminder Board
-- Run this SQL in your Supabase Dashboard -> SQL Editor

create extension if not exists pgcrypto;

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  emoji text not null default '📌',
  created_at timestamptz not null default now(),
  start_time timestamptz not null,
  end_time timestamptz not null,
  completed boolean not null default false,
  progress_mode text not null default 'time' check (progress_mode in ('time', 'manual')),
  manual_percent integer not null default 0 check (manual_percent >= 0 and manual_percent <= 100)
);

-- Grant schema and table privileges to API roles
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.tasks to anon, authenticated;

-- Enable Row Level Security
alter table public.tasks enable row level security;

-- Personal board policy (allows public/anon read & write using the publishable key).
-- If you later add Supabase Auth, replace this with auth.uid()-scoped policies.
drop policy if exists "Allow anon full access to tasks" on public.tasks;
create policy "Allow anon full access to tasks"
  on public.tasks
  for all
  to anon, authenticated
  using (true)
  with check (true);

-- Enable Realtime updates for desktop <-> phone live sync
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'tasks'
  ) then
    alter publication supabase_realtime add table public.tasks;
  end if;
end $$;
