-- Efeito: registra separadamente os identificadores e horários das mensagens
-- de detalhes e do Pix Copia e Cola para evitar reenvios duplicados.
-- Reversão: somente após conferir a auditoria de todas as cobranças:
-- alter table public.cora_billing_invoices
--   drop column whatsapp_details_message_id,
--   drop column details_sent_at,
--   drop column whatsapp_pix_message_id,
--   drop column pix_sent_at;

begin;

alter table public.cora_billing_invoices
  add column if not exists whatsapp_details_message_id text,
  add column if not exists details_sent_at timestamptz,
  add column if not exists whatsapp_pix_message_id text,
  add column if not exists pix_sent_at timestamptz;

commit;
