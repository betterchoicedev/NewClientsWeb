-- Run once on the CHAT DB (Supabase project ikkoplkcekzstlnsohby), in the SQL editor.
-- Additive only: one new table. Nothing existing is changed.
--
-- "This phone number is already registered" at sign-up: the person proves the number is theirs
-- by sending one WhatsApp message that carries a short code, and their login is then connected
-- to the account that already holds the number.
--
-- The Clients API creates a row (services/phone-claim.js) and reads its status. The AI server
-- marks it verified when a WhatsApp message with the code arrives from that same number.
-- Only a hash of the code is stored.
--
-- Rollback:  drop table if exists public.phone_claims;

create table if not exists public.phone_claims (
  id uuid primary key default gen_random_uuid(),
  -- The login asking (auth user id on the Clients DB) and the new account it started.
  auth_user_id uuid not null,
  claimant_user_code text,
  -- The number being claimed, as chat_users stores it: a + and the digits.
  phone text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  -- sha256 of the code, hex. The code itself is only ever in the person's WhatsApp message.
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  -- Language of the WhatsApp reply.
  lang text not null default 'en' check (lang in ('en', 'he')),
  status text not null default 'pending'
    check (status in ('pending', 'verified', 'completed', 'expired', 'cancelled')),
  -- Set when completed: attached | has_login | needs_support | free.
  outcome text check (outcome is null or outcome in ('attached', 'has_login', 'needs_support', 'free')),
  -- Messages that carried the code but came from another number.
  wrong_number_tries smallint not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  verified_at timestamptz,
  completed_at timestamptz
);

create index if not exists phone_claims_user_idx on public.phone_claims (auth_user_id, created_at desc);

-- Only the servers (service role) touch this table.
alter table public.phone_claims enable row level security;
