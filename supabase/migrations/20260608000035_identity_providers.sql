-- ============================================================================
-- Arther — Migration 0035: identity providers wired to auth.identities
-- Closes the Phase-1 audit's F2 DB gaps (report F2 row + top gaps 3 & 8):
--   1. auth_providers was a dead table — nothing wrote it, so the F2.2
--      acceptance ("Google sign-in links an auth_providers row to the same
--      users row") was unmet. handle_new_identity() now mirrors every
--      auth.identities INSERT into public.auth_providers
--      (provider = identities.provider, provider_user_id =
--      identities.provider_id — GoTrue's provider-side subject: the Google
--      `sub`, or the auth.users id for the email provider).
--   2. handle_new_user() (0002) is INSERT-only — auth.users email/full_name
--      changes never re-mirrored to public.users. handle_user_updated()
--      re-mirrors them, field-by-field and only when the PROVIDER-side value
--      actually changed, so a name the user customised in public.users
--      (users_update_self policy) survives an unrelated email change.
--
-- Trigger ordering / race: within one GoTrue signup transaction auth.users is
-- inserted before auth.identities (identities.user_id FK requires it), and
-- 0002's AFTER INSERT trigger runs synchronously inside that statement — so
-- public.users exists by the time handle_new_identity() fires. It still
-- upserts the public.users mirror defensively (same INSERT … ON CONFLICT DO
-- NOTHING shape as handle_new_user) so a missing mirror row can never make an
-- identity write fail; both writes are idempotent, so replays are safe.
--
-- Single-handler audit (F8.6): auth.users now carries exactly TWO triggers —
-- 0002's insert-mirror and this update-mirror — each single-purpose on a
-- disjoint event, and auth.identities carries exactly one.
-- tests/db/single-handler.test.ts asserts this exact set (no duplicates).
--
-- Depends on: 0002 (public.users, public.auth_providers, handle_new_user).
-- ============================================================================

-- --- Mirror auth.identities -> public.auth_providers on provider link ---------
create or replace function public.handle_new_identity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- Defensive: guarantee the public.users mirror row exists before linking a
  -- provider to it (see header — ordering makes this a no-op in practice).
  insert into public.users (id, email, name)
  select u.id, u.email, coalesce(u.raw_user_meta_data->>'full_name', u.email)
  from auth.users u
  where u.id = new.user_id
  on conflict (id) do nothing;

  insert into public.auth_providers (user_id, provider, provider_user_id)
  values (new.user_id, new.provider, new.provider_id)
  on conflict (provider, provider_user_id) do nothing;
  return new;
end;
$$;
create trigger on_auth_identity_created after insert on auth.identities
  for each row execute function public.handle_new_identity();

-- --- Re-mirror auth.users -> public.users on provider-side profile change -----
-- Column-scoped so GoTrue's bookkeeping updates (last_sign_in_at, tokens)
-- never fire it; field-by-field distinct checks so only what changed at the
-- provider is re-mirrored.
create or replace function public.handle_user_updated()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.email is distinct from old.email then
    update public.users
       set email = new.email
     where id = new.id and email is distinct from new.email;
  end if;
  if (new.raw_user_meta_data->>'full_name') is distinct from (old.raw_user_meta_data->>'full_name') then
    update public.users
       set name = coalesce(new.raw_user_meta_data->>'full_name', new.email)
     where id = new.id
       and name is distinct from coalesce(new.raw_user_meta_data->>'full_name', new.email);
  end if;
  return new;
end;
$$;
create trigger on_auth_user_updated
  after update of email, raw_user_meta_data on auth.users
  for each row execute function public.handle_user_updated();

-- --- Backfill: link providers for users who signed up before this migration ---
-- Idempotent (same ON CONFLICT target as the trigger); scoped to users that
-- already have a public.users mirror row.
insert into public.auth_providers (user_id, provider, provider_user_id)
select i.user_id, i.provider, i.provider_id
from auth.identities i
join public.users u on u.id = i.user_id
on conflict (provider, provider_user_id) do nothing;
