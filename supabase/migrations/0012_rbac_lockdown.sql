-- ============================================================================
-- THE ORIGINAL FIT — migration 0012
-- RBAC lockdown: profiles.is_admin becomes read-only for the browser
--
--   * profiles.is_admin is the only role source (public.is_admin() reads it).
--   * anon/authenticated lose all table privileges; SELECT is re-granted and
--     authenticated may update exactly three columns (full_name, phone, email).
--   * The self-insert policy is dropped: profile rows are created by the
--     security-definer handle_new_user() trigger, never by the browser.
--   * A guard trigger rejects any is_admin change made through the API
--     (auth.uid() is not null), so a signed-in user cannot promote themselves
--     even if a future grant or policy is too wide. SQL-editor promotion has
--     no auth.uid() and keeps working.
--
-- Idempotent: safe to re-run. Run AFTER 0011.
-- ============================================================================

-- 1) Column-level write access ------------------------------------------------
revoke all on public.profiles from anon, authenticated;
revoke all on public.profiles from public;

grant select on public.profiles to anon, authenticated;
grant update (full_name, phone, email) on public.profiles to authenticated;

-- profiles are created by handle_new_user(); no client INSERT path remains
drop policy if exists "profiles_insert_own" on public.profiles;

-- 2) Role guard ---------------------------------------------------------------
create or replace function public.profiles_guard_admin_flag()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.is_admin is distinct from old.is_admin and auth.uid() is not null then
    raise exception 'profiles.is_admin can only be changed by a database administrator'
      using errcode = '42501',
            hint = 'Promote admins in the Supabase SQL editor, never from the app.';
  end if;
  return new;
end;
$$;

revoke all on function public.profiles_guard_admin_flag() from public;

drop trigger if exists profiles_guard_admin_flag on public.profiles;
create trigger profiles_guard_admin_flag
  before update of is_admin on public.profiles
  for each row execute function public.profiles_guard_admin_flag();

comment on function public.profiles_guard_admin_flag() is
  'Blocks any API-role change to profiles.is_admin; SQL-editor/service-role changes (auth.uid() is null) are allowed.';

-- PostgREST caches table/column privileges: reload so the new grants apply
-- immediately instead of after the next project restart.
notify pgrst, 'reload schema';

-- VERIFY ---------------------------------------------------------------------
--   select grantee, privilege_type, column_name
--     from information_schema.column_privileges
--    where table_schema = 'public' and table_name = 'profiles'
--      and grantee in ('anon','authenticated')
--    order by grantee, privilege_type, column_name;
--   -- authenticated: SELECT on every column, UPDATE only on
--   -- full_name / phone / email; anon: SELECT only; no INSERT/DELETE.
--
--   select polname from pg_policy
--    where polrelid = 'public.profiles'::regclass;
--   -- profiles_insert_own must be gone.
--
--   -- as a signed-in normal user (run from the app's browser console):
--   --   update profiles set is_admin = true where id = auth.uid();
--   --   must FAIL with 42501 / permission denied for table profiles.
