-- Run once on the CHAT DB (Supabase project ikkoplkcekzstlnsohby), in the SQL editor.
-- Additive only: one new table. Nothing existing is changed.
--
-- Which invite code each client joined with, and how they arrived (QR, link or typed).
-- Written by the Clients API when a client is attached to a coach; read by the admin API
-- for the partner sign-up report. The funnel (finished setup, on a plan) is NOT copied
-- here: reports read it live from chat_users.
--
-- Rollback:  drop table if exists public.signup_attributions;

create table if not exists public.signup_attributions (
  id uuid primary key default gen_random_uuid(),
  -- One row per client. A later code replaces it (claiming is only allowed before onboarding ends).
  user_code text not null unique,
  -- The code as used, upper case. Kept as text so a renamed or deleted code still reports.
  code text not null check (code ~ '^[A-Z0-9-]{3,20}$'),
  -- The code's owner when the client joined.
  profile_id uuid references public.profiles(id) on delete set null,
  company_id uuid references public.companies(id) on delete set null,
  -- How the client arrived. 'legacy' = joined before this table existed (backfill below).
  source text not null check (source in ('qr', 'link', 'typed', 'legacy')),
  -- The link's label (#c=CODE&s=LABEL), e.g. qr-wall or instagram. Null when there was none.
  campaign text check (campaign is null or campaign ~ '^[a-z0-9_-]{1,40}$'),
  platform text check (platform is null or platform in ('ios', 'android', 'web')),
  created_at timestamptz not null default now()
);

create index if not exists signup_attributions_profile_idx on public.signup_attributions (profile_id, created_at);
create index if not exists signup_attributions_company_idx on public.signup_attributions (company_id, created_at);
create index if not exists signup_attributions_code_idx on public.signup_attributions (code);

-- Only the servers (service role) touch this table. Partners get counts through the admin API.
alter table public.signup_attributions enable row level security;

-- Backfill: every existing client who has a coach with an invite code gets a 'legacy' row dated
-- to their account, so reports start from real totals. Safe to run again (skips existing rows).
insert into public.signup_attributions (user_code, code, profile_id, company_id, source, created_at)
select u.user_code, s.invite_code, p.id, p.company_id, 'legacy', coalesce(u.created_at, now())
from public.chat_users u
join public.profiles p on p.id = u.provider_id
join public.dietitian_settings s on s.profile_id = p.id
where u.user_code is not null
  and s.invite_code is not null
on conflict (user_code) do nothing;
