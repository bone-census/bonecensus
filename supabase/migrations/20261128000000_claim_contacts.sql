-- Contact details left with a correction. The only place a contributor's email is stored.
-- The Sheet holds the claim; this table holds who to tell about it. Row level security is on with
-- no policies, so the public (anon) and signed-in keys can read or write nothing. Only the inbox
-- Worker, using the secret key, can reach it.
create table if not exists public.claim_contacts (
  claim_id          text primary key check (claim_id ~ '^CLM-[0-9]{6}-[A-Z0-9]{4}$'),
  email             text check (email is null or position('@' in email) > 1),
  display_requested text check (display_requested is null or length(display_requested) <= 60),
  created_at        timestamptz not null default now(),
  notified_at       timestamptz,
  user_id           uuid references auth.users (id) on delete set null   -- filled once sign-in launches
);
alter table public.claim_contacts enable row level security;
revoke all on public.claim_contacts from anon, authenticated;

-- Retention: contact details are deleted a year after they were left (privacy page).
create or replace function public.purge_old_claim_contacts() returns void
language sql security definer set search_path = public as $$
  delete from public.claim_contacts where created_at < now() - interval '12 months';
$$;
revoke all on function public.purge_old_claim_contacts() from public, anon, authenticated;
-- Schedule with pg_cron (Database > Extensions > pg_cron), once:
--   select cron.schedule('purge-claim-contacts', '15 3 * * *', 'select public.purge_old_claim_contacts()');
