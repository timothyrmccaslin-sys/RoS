-- Fix: the Before User Created hook runs as supabase_auth_admin, and row level
-- security hid every invite code from it, so every signup was refused.
drop policy if exists "auth hook reads codes" on public.invite_codes;
create policy "auth hook reads codes" on public.invite_codes
  for select to supabase_auth_admin using (true);
