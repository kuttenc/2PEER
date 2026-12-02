-- Efeito: cria armazenamento privado para as cobranças Cora do 2PEER e agenda a
-- verificação diária às 06:00 de Brasília (09:00 UTC). A emissão fica desativada por padrão.
-- Reversão: pause o job `cora-billing-2peer`, remova as políticas e tabelas `cora_billing_*`
-- após confirmar que não há faturas pendentes; remova os dois segredos homônimos do Vault.

begin;

set role peixeiro_2peer;

create table if not exists public.cora_billing_settings (
  id boolean primary key default true check (id),
  amount_cents integer not null default 0 check (amount_cents >= 0 and amount_cents <= 100000000),
  issue_days_before integer not null default 1 check (issue_days_before between 1 and 60),
  auto_send_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into public.cora_billing_settings (id)
values (true)
on conflict (id) do nothing;

create table if not exists public.cora_billing_subscriptions (
  id uuid primary key default gen_random_uuid(),
  customer_username text not null unique
    references public.mc_linhas(username) on update cascade on delete restrict,
  customer_name_snapshot text not null,
  customer_document_last4 char(4) not null,
  customer_phone_last4 char(4) not null,
  first_due_date date not null,
  status text not null default 'enabled'
    check (status in ('enabled', 'cancelled', 'review')),
  contract_confirmed_at timestamptz not null,
  confirmed_by text not null default 'painel',
  last_checked_at timestamptz,
  last_error_code text,
  created_at timestamptz not null default now()
);

alter table public.cora_billing_subscriptions
  add column if not exists customer_phone_last4 char(4);

create index if not exists idx_cora_billing_subscriptions_status
  on public.cora_billing_subscriptions (status, last_checked_at nulls first, created_at);

create table if not exists public.cora_billing_invoices (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null
    references public.cora_billing_subscriptions(id) on update cascade on delete restrict,
  cycle integer not null check (cycle >= 0),
  due_date date not null,
  amount_cents integer not null check (amount_cents between 100 and 100000000),
  status text not null default 'creating'
    check (status in ('creating', 'open', 'paid', 'cancelled', 'review')),
  send_status text not null default 'pending'
    check (send_status in ('pending', 'sending', 'sent', 'review')),
  cora_invoice_id text unique,
  boleto_url text,
  paid_at timestamptz,
  sent_at timestamptz,
  whatsapp_message_id text,
  last_error_code text,
  created_at timestamptz not null default now(),
  unique (subscription_id, cycle)
);

create index if not exists idx_cora_billing_invoices_due
  on public.cora_billing_invoices (status, due_date);

create table if not exists public.cora_billing_lock (
  id boolean primary key default true check (id),
  owner uuid,
  locked_until timestamptz not null default '-infinity'
);

insert into public.cora_billing_lock (id)
values (true)
on conflict (id) do nothing;

alter table public.cora_billing_settings enable row level security;
alter table public.cora_billing_subscriptions enable row level security;
alter table public.cora_billing_invoices enable row level security;
alter table public.cora_billing_lock enable row level security;

drop policy if exists cora_billing_settings_backend on public.cora_billing_settings;
drop policy if exists cora_billing_subscriptions_backend on public.cora_billing_subscriptions;
drop policy if exists cora_billing_invoices_backend on public.cora_billing_invoices;
drop policy if exists cora_billing_lock_backend on public.cora_billing_lock;

create policy cora_billing_settings_backend
  on public.cora_billing_settings for all to peixeiro_2peer
  using (true) with check (true);
create policy cora_billing_subscriptions_backend
  on public.cora_billing_subscriptions for all to peixeiro_2peer
  using (true) with check (true);
create policy cora_billing_invoices_backend
  on public.cora_billing_invoices for all to peixeiro_2peer
  using (true) with check (true);
create policy cora_billing_lock_backend
  on public.cora_billing_lock for all to peixeiro_2peer
  using (true) with check (true);

grant select, insert, update, delete on public.cora_billing_settings to peixeiro_2peer;
grant select, insert, update, delete on public.cora_billing_subscriptions to peixeiro_2peer;
grant select, insert, update, delete on public.cora_billing_invoices to peixeiro_2peer;
grant select, insert, update, delete on public.cora_billing_lock to peixeiro_2peer;

reset role;

do $migration$
begin
  if not exists (
    select 1 from cron.job where jobname = 'cora-billing-2peer'
  ) then
    perform cron.schedule(
      'cora-billing-2peer',
      '0 9 * * *',
      $job$
        select net.http_post(
          url := (
            select decrypted_secret
              from vault.decrypted_secrets
             where name = 'cora_billing_function_url_2peer'
          ),
          headers := jsonb_build_object(
            'content-type', 'application/json',
            'x-job-token', (
              select decrypted_secret
                from vault.decrypted_secrets
               where name = 'cora_billing_job_token_2peer'
            )
          ),
          body := '{"action":"run"}'::jsonb,
          timeout_milliseconds := 30000
        );
      $job$
    );
  end if;
end
$migration$;

commit;
