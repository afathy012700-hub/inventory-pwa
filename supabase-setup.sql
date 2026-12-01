-- Run once in Supabase: SQL Editor -> New query -> paste -> Run
create table if not exists public.ledgers (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb       not null,
  version    bigint      not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.ledgers enable row level security;

create policy "ledger select own" on public.ledgers
  for select using (auth.uid() = user_id);
create policy "ledger insert own" on public.ledgers
  for insert with check (auth.uid() = user_id);
create policy "ledger update own" on public.ledgers
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- live updates between devices
alter publication supabase_realtime add table public.ledgers;
