-- Race On Stream: platform accounts linked outside Supabase Auth (Kick).
-- Twitch and YouTube link through Supabase Auth identities. Kick has no built-in
-- Supabase provider, so the kick-link edge function does the OAuth exchange and
-- writes here. Run this once in the SQL editor, after 0001.

create table if not exists public.platform_links (
  user_id uuid not null references auth.users (id) on delete cascade,
  platform text not null check (platform in ('kick')),
  platform_user_id text not null,
  username text,
  created_at timestamptz not null default now(),
  primary key (user_id, platform),
  unique (platform, platform_user_id)   -- one Kick account per member
);

-- Tokens stay server-side: no policies, so only the service role can read them.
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

alter table public.platform_links enable row level security;
alter table public.platform_tokens enable row level security;

drop policy if exists "read own links" on public.platform_links;
create policy "read own links" on public.platform_links for select to authenticated using (user_id = auth.uid());
drop policy if exists "remove own links" on public.platform_links;
create policy "remove own links" on public.platform_links for delete to authenticated using (user_id = auth.uid());
grant select, delete on public.platform_links to authenticated;
revoke all on public.platform_tokens from authenticated, anon;

-- Disconnecting also drops the stored tokens.
create or replace function public.drop_platform_tokens() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.platform_tokens where user_id = old.user_id and platform = old.platform;
  return old;
end $$;
drop trigger if exists on_platform_unlinked on public.platform_links;
create trigger on_platform_unlinked after delete on public.platform_links
  for each row execute function public.drop_platform_tokens();
