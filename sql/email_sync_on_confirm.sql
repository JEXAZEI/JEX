-- ============================================================
-- email_sync_on_confirm.sql
--
-- WRITES. Adds rpc_email_available and a trigger on auth.users, closes
-- rpc_change_email_supa to the browser, and re-syncs any account whose two
-- emails already disagree. All in one block: any error changes nothing.
-- Re-running is a no-op. app.js is updated in the same commit and works with
-- or without this file.
--
-- ── What was wrong ──
--
-- Sign-in looks the student up in jex_users, then signs in to Supabase with
-- jex_users.email. Changing the email asked Supabase to switch AND wrote the
-- new address into jex_users straight away (rpc_change_email_supa). When
-- Supabase holds the change until a confirmation click ("Confirm email" on),
-- the two disagreed: the student could not sign in at all, by username or by
-- email, until they clicked -- and never, if they had mistyped the address.
-- Even with confirmation off, a failure between the two writes left them
-- disagreeing the same way.
--
-- ── What it does now ──
--
--   rpc_email_available(email)  read-only check the app makes BEFORE asking
--       Supabase: valid address, not one of the username-only officer roles,
--       not used by another JEX account. jex_users.email has no unique index
--       (uniqueness was only ever checked in these functions), and older
--       accounts exist only in jex_users, so Supabase cannot check this.
--
--   jex_sync_email_from_auth    trigger AFTER UPDATE OF email ON auth.users.
--       Runs when Supabase has really switched the sign-in address -- at once
--       with confirmation off, on the click with it on -- and copies it into
--       jex_users for that account (matched on auth_uid). If another JEX
--       account already has the address it leaves jex_users alone and logs a
--       warning: it must never raise, or Supabase's own confirmation fails.
--
--   rpc_change_email_supa       execute revoked from the browser, so an old
--       cached page cannot write the email early. The function is kept.
--
--   Re-sync                     accounts whose jex_users.email differs from
--       their Supabase sign-in email right now are set to the sign-in email,
--       which is the one their password works with. Skipped for an address
--       another JEX account already uses.
--
-- Older accounts that never moved to Supabase sign-in (rpc_change_email) have
-- nothing to confirm and are not touched.
--
-- ── Verification columns ──
--   availability_check   true: rpc_email_available exists and students can call it
--   trigger_installed    true: the trigger is on auth.users
--   early_write_closed   true: the browser can no longer call rpc_change_email_supa
--   still_out_of_sync    accounts whose two emails still differ. Should be 0;
--                        anything else is an address clash -- paste it back.
-- ============================================================

do $mig$
declare
  v_n int;
begin
  -- ── availability check ──
  execute $fn$
create or replace function public.rpc_email_available(p_email text)
 returns boolean
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $body$
declare
  v_uid text; v_role text;
  v_norm text := lower(trim(coalesce(p_email, '')));
begin
  select id, role into v_uid, v_role from jex_users where auth_uid = auth.uid();
  if v_uid is null then raise exception 'Not authenticated'; end if;
  if v_role in ('secretary','treasurer','compliance_officer') then raise exception 'This account cannot change its email'; end if;
  if v_norm = '' or position('@' in v_norm) = 0 then raise exception 'Enter a valid email address'; end if;
  return not exists (select 1 from jex_users where id <> v_uid and lower(email) = v_norm);
end;
$body$;
$fn$;
  execute 'revoke all on function public.rpc_email_available(text) from public, anon';
  execute 'grant execute on function public.rpc_email_available(text) to authenticated';

  -- ── the trigger ──
  execute $fn$
create or replace function public.jex_sync_email_from_auth()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $body$
declare
  v_norm text := lower(new.email);
begin
  if new.email is null or new.email is not distinct from old.email then return new; end if;
  begin
    if exists (select 1 from public.jex_users
                where lower(email) = v_norm and auth_uid is distinct from new.id) then
      raise warning 'jex_sync_email_from_auth: % is already used by another JEX account; jex_users left unchanged', v_norm;
    else
      update public.jex_users set email = v_norm
       where auth_uid = new.id and email is distinct from v_norm;
    end if;
  exception when others then
    -- Never block Supabase's own update.
    raise warning 'jex_sync_email_from_auth: % (%)', sqlerrm, sqlstate;
  end;
  return new;
end;
$body$;
$fn$;
  execute 'revoke all on function public.jex_sync_email_from_auth() from public, anon, authenticated';
  drop trigger if exists jex_sync_email_from_auth on auth.users;
  create trigger jex_sync_email_from_auth
    after update of email on auth.users
    for each row execute function public.jex_sync_email_from_auth();

  -- ── close the early write ──
  execute 'revoke execute on function public.rpc_change_email_supa(text) from public, anon, authenticated';

  -- ── re-sync what already disagrees ──
  with fixed as (
    update public.jex_users u
       set email = lower(a.email)
      from auth.users a, public.jex_users prev
     where a.id = u.auth_uid
       and prev.id = u.id
       and a.email is not null
       and lower(u.email) is distinct from lower(a.email)
       and not exists (select 1 from public.jex_users o
                        where o.id <> u.id and lower(o.email) = lower(a.email))
    returning u.id
  )
  select count(*) into v_n from fixed;
  raise notice 'Re-synced % account(s) to their sign-in email.', v_n;
end
$mig$;

-- ── verification ──
select
  (select has_function_privilege('authenticated', 'public.rpc_email_available(text)', 'execute')) as availability_check,
  (select count(*) = 1 from pg_trigger
    where tgrelid = 'auth.users'::regclass and tgname = 'jex_sync_email_from_auth')         as trigger_installed,
  (select not has_function_privilege('authenticated', 'public.rpc_change_email_supa(text)', 'execute')) as early_write_closed,
  (select count(*) from public.jex_users u join auth.users a on a.id = u.auth_uid
    where lower(u.email) is distinct from lower(a.email))                                  as still_out_of_sync;
