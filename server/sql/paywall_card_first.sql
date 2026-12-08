-- Run once on the MAIN Supabase project (same database as clients / paywall_settings),
-- AFTER the server version that reads card_trial_days is live.
--
-- Card first for everyone: after onboarding the client picks a plan and enters a card.
-- The first card_trial_days days are free (30 = one month), then the card is charged.
--
-- Length:        update public.paywall_settings set card_trial_days = 30 where id = 1;
-- Back to the no-card free month:
--                update public.paywall_settings set active_flow = 'free_month' where id = 1;
--
-- Clients already in a no-card free month keep it until it ends.

alter table public.paywall_settings
  add column if not exists card_trial_days integer not null default 30
  check (card_trial_days between 0 and 365);

update public.paywall_settings
set active_flow = 'card_trial', card_trial_days = 30, updated_at = now()
where id = 1;

comment on table public.paywall_settings is 'Payment step for everyone: card_trial (card first, card_trial_days free) or free_month (no card, free_month_days). Change active_flow to switch.';
