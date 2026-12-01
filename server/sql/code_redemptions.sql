-- Run once on the CHAT DB (Supabase project ikkoplkcekzstlnsohby), in the SQL editor.
-- Additive only: one new table. Nothing existing is changed.
--
-- Who used which promo code: free-access codes (applied in the app) and Stripe discount
-- codes (seen when a checkout completes). Written by the Clients API; read by the admin API
-- for the per-code usage count and user list on the dietitian site, so commission can be paid
-- when those users start paying.
--
-- Rollback:  drop table if exists public.code_redemptions;

create table if not exists public.code_redemptions (
  id uuid primary key default gen_random_uuid(),
  -- The user (auth user id on the Clients DB) and their chat_users code.
  user_id uuid not null,
  user_code text,
  -- The code as used, upper case. Kept as text so a renamed or deleted code still reports.
  code text not null check (code ~ '^[A-Z0-9_-]{1,40}$'),
  code_type text not null check (code_type in ('free', 'discount')),
  -- The company that issued the code. Null for a Stripe code that no company owns.
  company_id uuid references public.companies(id) on delete set null,
  free_months smallint check (free_months is null or free_months between 1 and 12),
  stripe_promotion_code_id text,
  stripe_checkout_session_id text,
  redeemed_at timestamptz not null default now(),
  -- The user's first real (non-zero) payment after using the code. Null = has not paid yet.
  first_paid_at timestamptz,
  -- A user counts once per code, at their first use.
  unique (user_id, code)
);

create index if not exists code_redemptions_company_idx on public.code_redemptions (company_id, redeemed_at);
create index if not exists code_redemptions_code_idx on public.code_redemptions (code);

-- Only the servers (service role) touch this table.
alter table public.code_redemptions enable row level security;
