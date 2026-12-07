-- Race On Stream studio: each member's Twitch stream key, kept server-side.
-- The twitch-key edge function writes it after the member allows streaming;
-- the studio server reads it with the service role key. Members never read
-- the key back, only whether one is stored (my_streaming()).
-- Safe to run more than once, and whether or not 0002 was run.

create table if not exists public.platform_tokens (
  user_id uuid not null references auth.users (id) on delete cascade,
  platform text not null,
  access_token text not null,
  refresh_token text,
  scope text,
  expires_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, platform)
);
alter table public.platform_tokens add column if not exists stream_key text;
alter table public.platform_tokens add column if not exists username text;
alter table public.platform_tokens add column if not exists platform_user_id text;
alter table public.platform_tokens enable row level security;
revoke all on public.platform_tokens from authenticated, anon;

-- What the account page may know: which platforms are ready to stream, not the keys.
create or replace function public.my_streaming()
returns table (platform text, username text, ready boolean, updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select t.platform, t.username, t.stream_key is not null, t.updated_at
  from public.platform_tokens t where t.user_id = auth.uid()
$$;
revoke execute on function public.my_streaming() from public, anon;
grant execute on function public.my_streaming() to authenticated;

-- Disconnecting Twitch on the account page also forgets its stream key.
create or replace function public.drop_identity_tokens() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.platform_tokens where user_id = old.user_id and platform = old.provider;
  return old;
end $$;
-- Some Supabase projects don't allow triggers on auth.identities; skip it there.
do $$ begin
  drop trigger if exists on_identity_unlinked on auth.identities;
  create trigger on_identity_unlinked after delete on auth.identities
    for each row execute function public.drop_identity_tokens();
exception when insufficient_privilege then
  raise notice 'Skipped the unlink trigger (no permission on auth.identities).';
end $$;

grant select, insert, update, delete on public.platform_tokens to service_role;

-- Check: this should list stream_key, username and platform_user_id.
select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'platform_tokens' order by ordinal_position;
