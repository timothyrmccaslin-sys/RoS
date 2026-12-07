-- Race On Stream: accounts and invite-only registration.
--
-- Rules:
--   * Signing up needs an unused invite code (sent as user metadata "invite_code").
--   * Every new account gets exactly one code of its own to give out.
--   * A code works once.
--
-- Two layers enforce this:
--   1. hook_require_invite: a "Before User Created" auth hook. Rejects the signup
--      with a clear message before anything is written. Turn it on in the dashboard:
--      Authentication > Hooks > Before User Created > Postgres > public.hook_require_invite
--   2. on_auth_user_created: a trigger that claims the code in the same transaction
--      that creates the user, so two people racing for one code can't both win.
--
-- Run this whole file once in the Supabase SQL editor. It ends by printing the
-- first (owner) invite code.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tables
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) <= 40),
  invited_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.invite_codes (
  code text primary key,
  owner uuid references auth.users (id) on delete cascade,   -- null = owner seed code
  used_by uuid unique references auth.users (id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
-- exactly one code per account
create unique index if not exists invite_codes_one_per_owner on public.invite_codes (owner) where owner is not null;

alter table public.profiles enable row level security;
alter table public.invite_codes enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles for select to authenticated using (id = auth.uid());
drop policy if exists "update own profile" on public.profiles;
create policy "update own profile" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "read own invite code" on public.invite_codes;
create policy "read own invite code" on public.invite_codes for select to authenticated using (owner = auth.uid());

-- Only these columns are writable by the signed-in user.
revoke update on public.profiles from authenticated;
grant update (display_name) on public.profiles to authenticated;
grant select on public.profiles, public.invite_codes to authenticated;

-- ---------------------------------------------------------------- codes
-- 10 characters from an alphabet with no look-alikes (no 0/O, 1/I/L), shown as XXXXX-XXXXX.
create or replace function public.new_invite_code() returns text
language plpgsql volatile set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  raw bytea := extensions.gen_random_bytes(10);
  out text := '';
begin
  for i in 0..9 loop
    out := out || substr(alphabet, 1 + (get_byte(raw, i) % length(alphabet)), 1);
    if i = 4 then out := out || '-'; end if;
  end loop;
  return out;
end $$;

create or replace function public.normalize_invite_code(c text) returns text
language sql immutable set search_path = '' as $$
  select case when c is null then null else
    (select substr(x, 1, 5) || '-' || substr(x, 6) from (select upper(regexp_replace(c, '[^A-Za-z0-9]', '', 'g')) as x) s)
  end
$$;

-- ---------------------------------------------------------------- hook
create or replace function public.hook_require_invite(event jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  c text := public.normalize_invite_code(event -> 'user' -> 'user_metadata' ->> 'invite_code');
begin
  if c is null or not exists (select 1 from public.invite_codes where code = c and used_by is null) then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403,
      'message', 'Race On Stream is invite only. That invite code is missing, wrong or already used.'));
  end if;
  return '{}'::jsonb;
end $$;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.hook_require_invite(jsonb) to supabase_auth_admin;
grant execute on function public.normalize_invite_code(text) to supabase_auth_admin;
grant select on public.invite_codes to supabase_auth_admin;
-- The hook runs as supabase_auth_admin, which row level security still applies to.
drop policy if exists "auth hook reads codes" on public.invite_codes;
create policy "auth hook reads codes" on public.invite_codes for select to supabase_auth_admin using (true);
revoke execute on function public.hook_require_invite(jsonb) from authenticated, anon, public;

-- ---------------------------------------------------------------- trigger
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  c text := public.normalize_invite_code(new.raw_user_meta_data ->> 'invite_code');
  inviter uuid;
  tries int := 0;
begin
  update public.invite_codes set used_by = new.id, used_at = now()
    where code = c and used_by is null
    returning owner into inviter;
  if not found then
    raise exception 'invite code missing, wrong or already used' using errcode = 'P0001';
  end if;

  insert into public.profiles (id, display_name, invited_by)
    values (new.id, left(coalesce(new.raw_user_meta_data ->> 'display_name', split_part(new.email, '@', 1)), 40), inviter);

  loop  -- the new account's one code to give out
    begin
      insert into public.invite_codes (code, owner) values (public.new_invite_code(), new.id);
      exit;
    exception when unique_violation then
      tries := tries + 1;
      if tries > 5 then raise; end if;
    end;
  end loop;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- owner seed
-- The first code, for the site owner. Shown in the results below.
insert into public.invite_codes (code)
  select public.new_invite_code()
  where not exists (select 1 from public.invite_codes where owner is null);

select code as owner_invite_code from public.invite_codes where owner is null and used_by is null;
