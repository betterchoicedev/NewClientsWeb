-- Run once on the CLIENTS DB (the main project, where auth.users and clients live), in the SQL editor.
-- Additive only: one new table. Nothing existing is changed. NOT applied yet.
-- Apply before deploying the server that serves /api/profile/email-updates.
--
-- Who agreed to emails with tips and offers, when, and to which words. A row appears only when
-- a signed-in person ticks the box themselves. Nobody is copied in from anywhere:
-- clients.newsletter was never asked for, so it is not used.
--
-- Rollback:  drop table if exists public.email_subscriptions;

create table if not exists public.email_subscriptions (
  -- Deleting the account deletes the row.
  user_id uuid primary key references auth.users(id) on delete cascade,
  subscribed boolean not null default false,
  language text not null default 'en' check (language in ('en', 'he')),
  source text not null check (source in ('signup', 'settings')),
  -- The exact words next to the box they ticked.
  consent_text text not null,
  consented_at timestamptz not null,
  unsubscribed_at timestamptz,
  -- Goes in the unsubscribe link of every email. Opens nothing else.
  unsubscribe_token uuid not null unique default gen_random_uuid()
);

-- No policies: only the Clients API (service role) reads and writes it.
alter table public.email_subscriptions enable row level security;
revoke all on table public.email_subscriptions from anon, authenticated;
grant select, insert, update, delete on table public.email_subscriptions to service_role;

comment on table public.email_subscriptions is
  'Consent to marketing emails. Send only where subscribed = true.';
