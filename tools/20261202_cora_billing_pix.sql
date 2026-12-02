-- Efeito: adiciona o campo para armazenar o Pix Copia e Cola das cobranças recorrentes do 2PEER.
-- Reversão: após confirmar que não há cobranças Pix abertas, preservar os códigos necessários e
-- executar `alter table public.cora_billing_invoices drop column pix_copy_paste`.

begin;

alter table public.cora_billing_invoices
  add column if not exists pix_copy_paste text;

commit;
