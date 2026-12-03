-- Efeito: guarda as credenciais Cora do 2PEER no Vault e cria acesso restrito à Edge Function.
-- Reversão: revogue os grants e remova estas funções; mantenha os segredos no Vault até confirmar
-- que nenhuma versão ativa da função depende deles e removê-los pelo painel seguro do Supabase.

begin;

create or replace function public.cora_billing_store_credentials(
  p_client_id text,
  p_certificate_pem text,
  p_private_key_pem text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, vault
as $function$
declare
  credential record;
  secret_id uuid;
begin
  if p_client_id is null or length(btrim(p_client_id)) not between 1 and 500
    or btrim(p_client_id) ~ '[[:cntrl:]]'
    or p_certificate_pem is null or length(btrim(p_certificate_pem)) > 131072
    or p_certificate_pem !~ '-----BEGIN CERTIFICATE-----'
    or p_certificate_pem !~ '-----END CERTIFICATE-----'
    or p_private_key_pem is null or length(btrim(p_private_key_pem)) > 131072
    or upper(p_private_key_pem) like '%ENCRYPTED%'
    or p_private_key_pem !~ '-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----'
    or p_private_key_pem !~ '-----END (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----'
  then
    raise exception 'Credenciais Cora inválidas' using errcode = '22023';
  end if;

  for credential in
    select *
      from (values
        ('cora_2peer_client_id', btrim(p_client_id), 'Client ID Cora do painel 2PEER'),
        ('cora_2peer_certificate_pem', btrim(p_certificate_pem), 'Certificado Cora do painel 2PEER'),
        ('cora_2peer_private_key_pem', btrim(p_private_key_pem), 'Chave privada Cora do painel 2PEER')
      ) as input(secret_name, secret_value, secret_description)
  loop
    secret_id := null;
    select id
      into secret_id
      from vault.secrets
     where name = credential.secret_name
     limit 1;

    if secret_id is null then
      perform vault.create_secret(
        credential.secret_value,
        credential.secret_name,
        credential.secret_description
      );
    else
      perform vault.update_secret(
        secret_id,
        credential.secret_value,
        credential.secret_name,
        credential.secret_description
      );
    end if;
  end loop;
end;
$function$;

create or replace function public.cora_billing_get_credentials()
returns table(client_id text, certificate_pem text, private_key_pem text)
language plpgsql
security definer
set search_path = pg_catalog, vault
as $function$
declare
  found_secrets integer;
begin
  select count(distinct name)::integer
    into found_secrets
    from vault.decrypted_secrets
   where name in (
     'cora_2peer_client_id',
     'cora_2peer_certificate_pem',
     'cora_2peer_private_key_pem'
   );

  if found_secrets = 0 then
    return;
  end if;
  if found_secrets <> 3 then
    raise exception 'Credenciais Cora incompletas' using errcode = '22023';
  end if;

  return query
    select
      (select decrypted_secret from vault.decrypted_secrets where name = 'cora_2peer_client_id' limit 1),
      (select decrypted_secret from vault.decrypted_secrets where name = 'cora_2peer_certificate_pem' limit 1),
      (select decrypted_secret from vault.decrypted_secrets where name = 'cora_2peer_private_key_pem' limit 1);
end;
$function$;

create or replace function public.cora_billing_has_custom_credentials()
returns boolean
language sql
security definer
set search_path = pg_catalog, vault
as $function$
  select count(distinct name) = 3
    from vault.secrets
   where name in (
     'cora_2peer_client_id',
     'cora_2peer_certificate_pem',
     'cora_2peer_private_key_pem'
   )
$function$;

revoke all on function public.cora_billing_store_credentials(text, text, text) from public, anon, authenticated;
revoke all on function public.cora_billing_get_credentials() from public, anon, authenticated;
revoke all on function public.cora_billing_has_custom_credentials() from public, anon, authenticated;
grant execute on function public.cora_billing_store_credentials(text, text, text) to peixeiro_2peer;
grant execute on function public.cora_billing_get_credentials() to peixeiro_2peer;
grant execute on function public.cora_billing_has_custom_credentials() to peixeiro_2peer;

commit;
