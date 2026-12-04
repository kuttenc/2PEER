import { coraClient, type CoraCredentials } from "../_shared/cora-client.ts";
import {
  billingIdentityMatches,
  billingIssueDate,
  invoiceIssueDate,
  pixCopyPasteFromInvoice,
  pixInvoicePayload,
  nextCycle,
  nextFutureDueDate,
  normalizeCoraCredentials,
  normalizeCustomerName,
  normalizeCpf,
  pixInvoiceMessages,
  saoPauloDay,
  validBillingAmount,
  validDate,
  validDocument,
  verifiedOpenPixInvoice,
  verifiedPaid,
} from "../_shared/cora-billing.mjs";
import { consultar, consultar1, igual } from "../peixeiro/db.ts";
import { obterConfig } from "../peixeiro/banco.ts";
import { estadoInstancia, enviarTexto } from "../peixeiro/greenapi.ts";
import { modoTeste } from "../peixeiro/mcapi.ts";
import { usuarioAutenticado } from "../peixeiro/sessao.ts";
import { nomeAproveitavel, normalizarWhatsapp, telefoneValido } from "../peixeiro/texto.ts";

type Settings = {
  amount_cents: number;
  issue_days_before: number;
  auto_send_enabled: boolean;
  amount_configured: boolean;
  provider_enabled: boolean;
};

type BillingError = { username: string; error: string };

const PANEL_ORIGIN = "https://kuttenc.github.io";
const CANDIDATE_PAGE_SIZE = 50;

function response(body: unknown, status: number, origin: string): Response {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "vary": "Origin",
  };
  if (!origin || origin === PANEL_ORIGIN) {
    headers["access-control-allow-origin"] = PANEL_ORIGIN;
    headers["access-control-allow-headers"] = "authorization, content-type, x-job-token";
    headers["access-control-allow-methods"] = "POST, OPTIONS";
    headers["access-control-max-age"] = "600";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function digits(value: unknown): string {
  return String(value || "").replace(/\D/g, "");
}

function maskLastFour(value: unknown): string {
  const valueDigits = digits(value);
  return valueDigits.length >= 4 ? `••••••${valueDigits.slice(-4)}` : "";
}

function providerEnabled(): boolean {
  return Deno.env.get("CORA_BILLING_ENABLED") === "true";
}

async function customCoraCredentials(): Promise<CoraCredentials | null> {
  const row = await consultar1(
    `select client_id, certificate_pem, private_key_pem
       from public.cora_billing_get_credentials()`,
  );
  if (!row) return null;
  return {
    clientId: String(row.client_id),
    certificatePem: String(row.certificate_pem),
    privateKeyPem: String(row.private_key_pem),
  };
}

async function settings(): Promise<Settings> {
  const row = await consultar1(
    `select amount_cents, issue_days_before, auto_send_enabled
       from public.cora_billing_settings
      where id = true`,
  );
  if (!row) throw new Error("Configuração de cobrança não encontrada");
  const amountCents = Number(row.amount_cents);
  return {
    amount_cents: amountCents,
    issue_days_before: Number(row.issue_days_before),
    auto_send_enabled: row.auto_send_enabled === true,
    amount_configured: validBillingAmount(amountCents),
    provider_enabled: providerEnabled(),
  };
}

async function providerHealth() {
  let coraAuthenticated = false;
  let coraError = "";
  try {
    const client = await coraClient(await customCoraCredentials());
    client.close();
    coraAuthenticated = true;
  } catch (error) {
    coraError = error instanceof Error ? error.message : "Falha na autenticação Cora";
  }

  const config = await obterConfig();
  const whatsappState = config ? await estadoInstancia(config, true) : { ok: false, state: "sem configuração" };
  const whatsappReady = whatsappState.ok === true && String(whatsappState.state).toUpperCase() === "AUTHORIZED";
  return {
    ok: coraAuthenticated && whatsappReady,
    cora_authenticated: coraAuthenticated,
    cora_error: coraError,
    whatsapp_ready: whatsappReady,
    whatsapp_state: String(whatsappState.state || "indisponível"),
    provider_enabled: providerEnabled(),
  };
}

function validPhone(value: unknown): string {
  const phone = normalizarWhatsapp(String(value || ""));
  return telefoneValido(phone) ? phone : "";
}

async function candidates(body: Record<string, unknown>) {
  const search = String(body.search || "").trim().toLowerCase().slice(0, 100);
  const offset = Number(body.offset || 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    return { status: 400, body: { ok: false, error: "Página inválida" } };
  }
  const today = saoPauloDay();
  const config = await settings();
  const rows = await consultar(
    `select c.usuario, c.cpf, c.nome, m.telefone, m.notes,
            to_char(m.exp_date at time zone 'America/Sao_Paulo', 'YYYY-MM-DD') as expiry_date,
            s.status as subscription_status,
            s.first_due_date::text as subscription_due_date,
            s.last_error_code as subscription_error,
            exists (
              select 1
                from public.cora_billing_invoices i
                join public.cora_billing_subscriptions existing on existing.id = i.subscription_id
               where existing.customer_username = c.usuario
            ) as has_invoice_history,
            exists (
              select 1
                from public.cora_billing_invoices i
                join public.cora_billing_subscriptions existing on existing.id = i.subscription_id
               where existing.customer_username = c.usuario
                 and existing.status = 'enabled'
                 and existing.first_due_date = $4::date
                 and i.cycle = 0
                 and i.due_date = $4::date
                 and (
                   (i.status = 'creating' and i.send_status = 'pending' and i.cora_invoice_id is null)
                   or (i.status = 'open' and i.send_status = 'pending'
                       and i.cora_invoice_id is not null and coalesce(i.pix_copy_paste, '') <> '')
                 )
            ) as recoverable_invoice
       from public.cliente_pix c
       join public.mc_linhas m on m.username = c.usuario
       left join public.cora_billing_subscriptions s on s.customer_username = c.usuario
      where m.status = 1
        and length(regexp_replace(coalesce(c.cpf, ''), '[^0-9]', '', 'g')) in (11, 14)
        and (
          $1 = '' or position($1 in lower(c.usuario)) > 0
          or position($1 in lower(c.nome)) > 0
          or position($1 in lower(coalesce(m.notes, ''))) > 0
        )
      order by c.nome, c.usuario
      limit $2 offset $3`,
    [search, CANDIDATE_PAGE_SIZE, offset, today],
  );

  const items = rows.rows.flatMap((row) => {
    const document = digits(row.cpf);
    if (!validDocument(document)) return [];
    const customerName = nomeAproveitavel(String(row.nome || "")) ||
      nomeAproveitavel(String(row.notes || ""));
    const phone = validPhone(row.telefone);
    if (!customerName || customerName.length > 60 || !phone || !validDate(String(row.expiry_date || ""))) {
      return [];
    }
    return [{
      username: String(row.usuario),
      customer_name: customerName,
      document_masked: maskLastFour(document),
      phone_masked: maskLastFour(phone),
      expiry_date: String(row.expiry_date),
      has_invoice_history: row.has_invoice_history === true,
      suggested_due_date: nextFutureDueDate(
        String(row.expiry_date),
        today,
        config.issue_days_before,
      ),
      subscription_status: String(row.subscription_status || ""),
      recovery_due_date: String(row.subscription_due_date || ""),
      recovery_eligible: String(row.subscription_due_date || "") === today && (
        (row.subscription_status === "review" &&
          row.subscription_error === "customer_identity_changed" &&
          row.has_invoice_history !== true) ||
        (row.subscription_status === "enabled" && row.recoverable_invoice === true)
      ),
    }];
  });

  return {
    status: 200,
    body: { ok: true, candidates: items, offset, limit: CANDIDATE_PAGE_SIZE },
  };
}

async function listBilling() {
  const [config, subscriptions, invoices, credentials] = await Promise.all([
    settings(),
    consultar(
      `select id, customer_username, customer_name_snapshot, first_due_date::text as first_due_date,
              customer_document_last4, status, last_checked_at, last_error_code, created_at
         from public.cora_billing_subscriptions
        order by created_at desc
        limit 100`,
    ),
    consultar(
      `select i.id, i.subscription_id, s.customer_username, s.customer_name_snapshot,
              i.cycle, i.due_date::text as due_date, i.amount_cents, i.status, i.send_status,
              i.boleto_url, i.pix_copy_paste, i.sent_at, i.last_error_code,
              i.whatsapp_details_message_id, i.whatsapp_pix_message_id
         from public.cora_billing_invoices i
         join public.cora_billing_subscriptions s on s.id = i.subscription_id
        order by i.created_at desc
        limit 100`,
    ),
    consultar1(
      `select public.cora_billing_has_custom_credentials() as configured`,
    ),
  ]);
  return {
    status: 200,
    body: {
      ok: true,
      config,
      credentials_customized: credentials?.configured === true,
      subscriptions: subscriptions.rows,
      invoices: invoices.rows.map((invoice) => ({
        ...invoice,
        boleto_url: String(invoice.boleto_url || "").startsWith("https://")
          ? String(invoice.boleto_url)
          : "",
        pix_copy_paste: typeof invoice.pix_copy_paste === "string"
          ? invoice.pix_copy_paste
          : "",
      })),
    },
  };
}

async function saveConfig(body: Record<string, unknown>) {
  const amountCents = Number(body.amount_cents);
  const daysBefore = Number(body.issue_days_before);
  const autoSendEnabled = body.auto_send_enabled;
  if (
    !validBillingAmount(amountCents) ||
    !Number.isInteger(daysBefore) ||
    daysBefore < 1 ||
    daysBefore > 60 ||
    typeof autoSendEnabled !== "boolean"
  ) {
    return {
      status: 400,
      body: { ok: false, error: "Informe valor de R$ 1,00 a R$ 1.000.000,00 e antecedência de 1 a 60 dias" },
    };
  }
  if (autoSendEnabled) {
    if (!providerEnabled()) {
      return { status: 409, body: { ok: false, error: "Emissão bloqueada na configuração segura do servidor" } };
    }
    const health = await providerHealth();
    if (!health.ok) {
      return { status: 409, body: { ok: false, error: "Cora e WhatsApp precisam estar prontos antes da ativação", health } };
    }
  }
  await consultar(
    `update public.cora_billing_settings
        set amount_cents = $1,
            issue_days_before = $2,
            auto_send_enabled = $3,
            updated_at = now()
      where id = true`,
    [amountCents, daysBefore, autoSendEnabled],
  );
  return { status: 200, body: { ok: true, config: await settings() } };
}

async function pauseBilling() {
  await consultar(
    `update public.cora_billing_settings
        set auto_send_enabled = false, updated_at = now()
      where id = true`,
  );
  return {
    status: 200,
    body: { ok: true, paused: true, config: await settings() },
  };
}

async function saveCustomerCpf(body: Record<string, unknown>) {
  const username = String(body.username || "").trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
    return { status: 400, body: { ok: false, error: "Usuário inválido" } };
  }

  let cpf: string;
  try {
    cpf = normalizeCpf(body.cpf);
  } catch {
    return { status: 400, body: { ok: false, error: "Informe um CPF válido de 11 dígitos ou deixe o campo vazio" } };
  }

  const knownCustomer = await consultar1(
    `select (
       exists (select 1 from public.mc_linhas where username = $1)
       or exists (select 1 from public.usuarios_criados_ip where username = $1)
       or exists (select 1 from public.cliente_pix where usuario = $1)
     ) as found`,
    [username],
  );
  if (knownCustomer?.found !== true) {
    return { status: 404, body: { ok: false, error: "Cliente não encontrado" } };
  }

  if (!cpf) {
    const activeSubscription = await consultar1(
      `select 1 from public.cora_billing_subscriptions
        where customer_username = $1 and status = 'enabled'
        limit 1`,
      [username],
    );
    if (activeSubscription) {
      return {
        status: 409,
        body: { ok: false, error: "Desative a cobrança deste cliente antes de apagar o CPF" },
      };
    }
  }

  const saved = await consultar(
    `with customer as (
       insert into public.cliente_pix (usuario, cpf)
       values ($1, $2)
       on conflict (usuario) do update
         set cpf = excluded.cpf, atualizado_em = now()
       returning usuario
     ),
     updated_subscriptions as (
       update public.cora_billing_subscriptions subscription
          set customer_document_last4 = right($2, 4)
         from customer
        where subscription.customer_username = customer.usuario
          and subscription.status = 'enabled'
          and $2 <> ''
       returning subscription.id
     )
     select count(*)::int as subscriptions_updated from updated_subscriptions`,
    [username, cpf],
  );
  return {
    status: 200,
    body: {
      ok: true,
      username,
      cpf,
      updated_subscriptions: Number(saved.rows[0]?.subscriptions_updated || 0),
    },
  };
}

async function saveCustomerName(body: Record<string, unknown>) {
  const username = String(body.username || "").trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
    return { status: 400, body: { ok: false, error: "Usuário inválido" } };
  }

  let name: string;
  try {
    name = normalizeCustomerName(body.name);
  } catch {
    return { status: 400, body: { ok: false, error: "Informe um nome de até 60 caracteres" } };
  }
  if (name && !nomeAproveitavel(name)) {
    return { status: 400, body: { ok: false, error: "Informe o nome do cliente, não um status da conta" } };
  }

  const knownCustomer = await consultar1(
    `select (
       exists (select 1 from public.mc_linhas where username = $1)
       or exists (select 1 from public.usuarios_criados_ip where username = $1)
       or exists (select 1 from public.cliente_pix where usuario = $1)
     ) as found`,
    [username],
  );
  if (knownCustomer?.found !== true) {
    return { status: 404, body: { ok: false, error: "Cliente não encontrado" } };
  }

  if (!name) {
    const activeSubscription = await consultar1(
      `select 1 from public.cora_billing_subscriptions
        where customer_username = $1 and status = 'enabled'
        limit 1`,
      [username],
    );
    if (activeSubscription) {
      return {
        status: 409,
        body: { ok: false, error: "Desative a cobrança deste cliente antes de apagar o nome" },
      };
    }
  }

  const saved = await consultar(
    `with customer as (
       insert into public.cliente_pix (usuario, nome)
       values ($1, $2)
       on conflict (usuario) do update
         set nome = excluded.nome, atualizado_em = now()
       returning usuario
     ),
     updated_subscriptions as (
       update public.cora_billing_subscriptions subscription
          set customer_name_snapshot = $2
         from customer
        where subscription.customer_username = customer.usuario
          and subscription.status = 'enabled'
          and $2 <> ''
       returning subscription.id
     )
     select count(*)::int as subscriptions_updated from updated_subscriptions`,
    [username, name],
  );
  return {
    status: 200,
    body: {
      ok: true,
      username,
      name,
      updated_subscriptions: Number(saved.rows[0]?.subscriptions_updated || 0),
    },
  };
}

async function saveCoraCredentials(body: Record<string, unknown>) {
  let credentials: ReturnType<typeof normalizeCoraCredentials>;
  try {
    credentials = normalizeCoraCredentials(
      body.client_id,
      body.certificate_pem,
      body.private_key_pem,
    );
  } catch {
    return {
      status: 400,
      body: { ok: false, error: "Confira o Client ID, o certificado .pem e a chave .key em PEM sem senha" },
    };
  }

  let testClient: Awaited<ReturnType<typeof coraClient>> | null = null;
  try {
    testClient = await coraClient({
      clientId: credentials.clientId,
      certificatePem: credentials.certificatePem,
      privateKeyPem: credentials.privateKeyPem,
    });
  } catch {
    return {
      status: 422,
      body: { ok: false, error: "A Cora não autenticou com esses dados. Confira o Client ID e os arquivos." },
    };
  } finally {
    testClient?.close();
  }

  await consultar(
    `select public.cora_billing_store_credentials($1, $2, $3)`,
    [credentials.clientId, credentials.certificatePem, credentials.privateKeyPem],
  );
  return {
    status: 200,
    body: { ok: true, credentials_customized: true },
  };
}

async function subscribe(body: Record<string, unknown>, confirmedBy: "painel" | "operador" = "painel") {
  const username = String(body.username || "").trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
    return { status: 400, body: { ok: false, error: "Usuário inválido" } };
  }
  if (body.contract_confirmed !== true) {
    return { status: 400, body: { ok: false, error: "Confirme o contrato ativo antes de ativar a cobrança" } };
  }
  const config = await settings();
  if (!config.provider_enabled) {
    return { status: 409, body: { ok: false, error: "Ativação de clientes bloqueada na configuração segura do servidor" } };
  }

  const customer = await consultar1(
    `select c.usuario, c.cpf, c.nome, m.telefone, m.notes,
            to_char(m.exp_date at time zone 'America/Sao_Paulo', 'YYYY-MM-DD') as expiry_date
       from public.cliente_pix c
       join public.mc_linhas m on m.username = c.usuario
      where c.usuario = $1 and m.status = 1`,
    [username],
  );
  if (!customer) {
    return { status: 404, body: { ok: false, error: "Cliente ativo com dados de cobrança não encontrado" } };
  }
  const document = digits(customer.cpf);
  const customerName = nomeAproveitavel(String(customer.nome || "")) ||
    nomeAproveitavel(String(customer.notes || ""));
  const phone = validPhone(customer.telefone);
  const expiryDate = String(customer.expiry_date || "");
  if (!validDocument(document) || !customerName || customerName.length > 60 || !phone || !validDate(expiryDate)) {
    return { status: 409, body: { ok: false, error: "Nome, CPF, telefone ou vencimento inválido; cobrança não ativada" } };
  }

  const today = saoPauloDay();
  const dueDate = String(body.due_date || "");
  const earliest = billingIssueDate(today, config.issue_days_before);
  const latest = new Date(Date.parse(`${today}T12:00:00Z`) + 365 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  if (!validDate(dueDate) || dueDate < earliest || dueDate > latest) {
    return {
      status: 400,
      body: { ok: false, error: "Vencimento fora do intervalo permitido", earliest_due_date: earliest },
    };
  }

  const existing = await consultar1(
    `select id, status
       from public.cora_billing_subscriptions
      where customer_username = $1`,
    [username],
  );
  if (existing?.status === "enabled") {
    return { status: 200, body: { ok: true, already_registered: true, subscription_id: existing.id } };
  }
  if (existing?.status === "review") {
    return { status: 409, body: { ok: false, error: "Cadastro em revisão; resolva antes de reativar" } };
  }
  if (existing?.status === "cancelled") {
    const history = await consultar1(
      `select exists (
         select 1 from public.cora_billing_invoices where subscription_id = $1
       ) as has_invoices`,
      [existing.id],
    );
    if (history?.has_invoices === true) {
      return {
        status: 409,
        body: { ok: false, error: "Este cliente tem faturas anteriores; a reativação precisa de revisão manual" },
      };
    }
  }

  const confirmation = new Date().toISOString();
  if (existing?.id) {
    await consultar(
      `update public.cora_billing_subscriptions
          set customer_name_snapshot = $2,
              customer_document_last4 = $3,
              customer_phone_last4 = $4,
              first_due_date = $5,
              status = 'enabled',
              contract_confirmed_at = $6,
              confirmed_by = $7,
              last_error_code = null,
              last_checked_at = null
        where id = $1`,
      [existing.id, customerName, document.slice(-4), phone.slice(-4), dueDate, confirmation, confirmedBy],
    );
    return { status: 200, body: { ok: true, reactivated: true, subscription_id: existing.id } };
  }

  const created = await consultar1(
    `insert into public.cora_billing_subscriptions (
       customer_username, customer_name_snapshot, customer_document_last4, customer_phone_last4,
       first_due_date, status, contract_confirmed_at, confirmed_by
     ) values ($1, $2, $3, $4, $5, 'enabled', $6, $7)
     on conflict (customer_username) do nothing
     returning id`,
    [username, customerName, document.slice(-4), phone.slice(-4), dueDate, confirmation, confirmedBy],
  );
  if (!created) {
    return { status: 409, body: { ok: false, error: "Cliente já foi alterado por outra sessão; atualize a lista" } };
  }
  return { status: 200, body: { ok: true, subscription_id: created.id } };
}

async function cancelSubscription(body: Record<string, unknown>) {
  const id = String(body.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return { status: 400, body: { ok: false, error: "Cadastro inválido" } };
  }
  const result = await consultar(
    `update public.cora_billing_subscriptions
        set status = 'cancelled', last_error_code = null
      where id = $1 and status <> 'cancelled'`,
    [id],
  );
  if (!result.rowCount) {
    return { status: 404, body: { ok: false, error: "Cadastro não encontrado ou já cancelado" } };
  }
  return {
    status: 200,
    body: { ok: true, message: "Novas cobranças Pix interrompidas; cobranças já emitidas continuam na Cora" },
  };
}

async function markSubscriptionForReview(id: string, errorCode: string) {
  await consultar(
    `update public.cora_billing_subscriptions
        set status = 'review', last_error_code = $2, last_checked_at = now()
      where id = $1`,
    [id, errorCode],
  );
}

async function markInvoiceForReview(id: string, errorCode: string) {
  await consultar(
    `update public.cora_billing_invoices
        set status = 'review', last_error_code = $2
      where id = $1`,
    [id, errorCode],
  );
}

async function sendPixAsSeparateMessages(
  invoice: Record<string, unknown>,
  customerName: string,
  phone: string,
  config: Awaited<ReturnType<typeof obterConfig>>,
): Promise<string | null> {
  const messages = pixInvoiceMessages(invoice, customerName, String(invoice.pix_copy_paste || ""));
  const detailsSent = await enviarTexto(config, phone, messages.details);
  const detailsMessageId = String(detailsSent.response?.idMessage || "");
  if (!detailsSent.ok || detailsSent.simulado || !detailsMessageId) {
    const error = detailsSent.error === "bloqueado" ? "recipient_blocked" : "whatsapp_delivery_unconfirmed";
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = $2
        where id = $1 and send_status = 'sending'`,
      [invoice.id, error],
    );
    return error;
  }

  const storedDetails = await consultar1(
    `update public.cora_billing_invoices
        set whatsapp_details_message_id = $2, details_sent_at = now()
      where id = $1 and send_status = 'sending'
        and whatsapp_details_message_id is null
      returning id`,
    [invoice.id, detailsMessageId],
  );
  if (!storedDetails) {
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = 'delivery_state_conflict'
        where id = $1 and send_status = 'sending'`,
      [invoice.id],
    );
    return "delivery_state_conflict";
  }

  const pixSent = await enviarTexto(config, phone, messages.pixCopyPaste);
  const pixMessageId = String(pixSent.response?.idMessage || "");
  if (!pixSent.ok || pixSent.simulado || !pixMessageId) {
    const error = pixSent.error === "bloqueado" ? "recipient_blocked" : "whatsapp_delivery_unconfirmed";
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = $2
        where id = $1 and send_status = 'sending'`,
      [invoice.id, error],
    );
    return error;
  }

  const storedPix = await consultar1(
    `update public.cora_billing_invoices
        set whatsapp_pix_message_id = $2, pix_sent_at = now(),
            send_status = 'sent', sent_at = now(), last_error_code = null
      where id = $1 and send_status = 'sending'
        and whatsapp_pix_message_id is null
      returning id`,
    [invoice.id, pixMessageId],
  );
  if (!storedPix) {
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = 'delivery_state_conflict'
        where id = $1 and send_status = 'sending'`,
      [invoice.id],
    );
    return "delivery_state_conflict";
  }
  return null;
}

async function notifyInvoice(
  invoice: Record<string, unknown>,
  subscription: Record<string, unknown>,
  customer: Record<string, unknown>,
  config: Awaited<ReturnType<typeof obterConfig>>,
): Promise<string | null> {
  const claimed = await consultar1(
    `update public.cora_billing_invoices
        set send_status = 'sending'
      where id = $1 and send_status = 'pending'
      returning id`,
    [invoice.id],
  );
  if (!claimed) return null;

  const phone = validPhone(customer.telefone);
  const pixCopyPaste = String(invoice.pix_copy_paste || "").trim();
  const boletoUrl = String(invoice.boleto_url || "");
  if (!phone || !config || (!pixCopyPaste && !boletoUrl)) {
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = 'delivery_data_invalid'
        where id = $1`,
      [invoice.id],
    );
    return "delivery_data_invalid";
  }

  if (pixCopyPaste && config) {
    return await sendPixAsSeparateMessages(
      invoice,
      String(subscription.customer_name_snapshot || ""),
      phone,
      config,
    );
  }

  const amount = (Number(invoice.amount_cents) / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
  const dueDate = String(invoice.due_date).split("-").reverse().join("/");
  const name = String(subscription.customer_name_snapshot || "");
  const message = `*2PEER — boleto disponível*\nOlá, ${name}.\nValor: ${amount}\nVencimento: ${dueDate}\n\nAcesse e pague seu boleto: ${boletoUrl}`;
  const sent = await enviarTexto(config, phone, message);
  const messageId = String(sent.response?.idMessage || "");
  if (sent.ok && !sent.simulado && messageId) {
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'sent', sent_at = now(), whatsapp_message_id = $2,
              last_error_code = null
        where id = $1`,
      [invoice.id, messageId],
    );
    return null;
  }
  await consultar(
    `update public.cora_billing_invoices
        set send_status = 'review', last_error_code = $2
      where id = $1`,
    [invoice.id, sent.error === "bloqueado" ? "recipient_blocked" : "whatsapp_delivery_unconfirmed"],
  );
  return sent.error === "bloqueado" ? "recipient_blocked" : "whatsapp_delivery_unconfirmed";
}

async function processSubscription(
  subscription: Record<string, unknown>,
  today: string,
  config: Settings,
  cora: Awaited<ReturnType<typeof coraClient>>,
  whatsappConfig: Awaited<ReturnType<typeof obterConfig>>,
  allowSameDayIssue = false,
): Promise<string | null> {
  const subscriptionId = String(subscription.id);
  const customer = await consultar1(
    `select c.cpf, c.nome, m.telefone, m.notes, m.status as client_status
       from public.cliente_pix c
       join public.mc_linhas m on m.username = c.usuario
      where c.usuario = $1`,
    [subscription.customer_username],
  );
  if (!customer) {
    await markSubscriptionForReview(subscriptionId, "customer_record_missing");
    return "customer_record_missing";
  }
  if (Number(customer.client_status) !== 1) {
    await markSubscriptionForReview(subscriptionId, "customer_inactive");
    return "customer_inactive";
  }

  const document = digits(customer.cpf);
  const customerName = nomeAproveitavel(String(customer.nome || "")) ||
    nomeAproveitavel(String(customer.notes || ""));
  const phone = validPhone(customer.telefone);
  if (!validDocument(document) || !phone || !customerName ||
    !billingIdentityMatches(subscription, {
      document_last4: document.slice(-4),
      name: customerName,
      phone_last4: phone.slice(-4),
    })) {
    await markSubscriptionForReview(subscriptionId, "customer_identity_changed");
    return "customer_identity_changed";
  }

  const invoiceResult = await consultar(
    `select id, cycle, due_date::text as due_date, amount_cents, status, send_status,
            cora_invoice_id, boleto_url, pix_copy_paste, last_error_code
       from public.cora_billing_invoices
      where subscription_id = $1
      order by cycle`,
    [subscriptionId],
  );
  const invoices = invoiceResult.rows;
  let processingError: string | null = null;
  for (const invoice of invoices.filter(
    (item) => item.status === "open" && item.send_status === "sending",
  )) {
    await consultar(
      `update public.cora_billing_invoices
          set send_status = 'review', last_error_code = 'whatsapp_delivery_unconfirmed'
        where id = $1 and send_status = 'sending'`,
      [invoice.id],
    );
    invoice.send_status = "review";
    processingError = "whatsapp_delivery_unconfirmed";
  }
  for (const invoice of invoices.filter((item) => item.status === "open").slice(-3)) {
    const remote = await cora.request(
      `/v2/invoices/${encodeURIComponent(String(invoice.cora_invoice_id))}`,
    );
    if (verifiedPaid(invoice, remote)) {
      await consultar(
        `update public.cora_billing_invoices
            set status = 'paid', paid_at = now()
          where id = $1`,
        [invoice.id],
      );
      invoice.status = "paid";
    } else if (remote.id === invoice.cora_invoice_id && remote.status === "CANCELLED") {
      await consultar(
        `update public.cora_billing_invoices
            set status = 'cancelled'
          where id = $1`,
        [invoice.id],
      );
      invoice.status = "cancelled";
    }
  }

  const next = nextCycle(subscription, invoices, today, config.issue_days_before);
  if (next) {
    const created = await consultar1(
      `insert into public.cora_billing_invoices (
         subscription_id, cycle, due_date, amount_cents, status, send_status
       ) values ($1, $2, $3, $4, 'creating', 'pending')
       on conflict (subscription_id, cycle) do nothing
       returning id, cycle, due_date::text as due_date, amount_cents, status, send_status,
                 cora_invoice_id, boleto_url, pix_copy_paste, last_error_code`,
      [subscriptionId, next.cycle, next.due_date, config.amount_cents],
    );
    if (created) invoices.push(created);
  }

  const issueDate = billingIssueDate(today, config.issue_days_before);
  for (const invoice of invoices.filter((item) => item.status === "creating")) {
    if (String(invoice.due_date) < issueDate &&
      !(allowSameDayIssue && String(invoice.due_date) === today)) {
      await markInvoiceForReview(String(invoice.id), "missed_issue_window");
      invoice.status = "review";
      processingError = "missed_issue_window";
      continue;
    }
    if (String(invoice.due_date) !==
      invoiceIssueDate(today, config.issue_days_before, String(invoice.due_date), allowSameDayIssue)) {
      continue;
    }

    try {
      const remote = await cora.request(
        "/v2/invoices",
        pixInvoicePayload(invoice, {
          customer_name: customerName,
          customer_document: document,
        }),
        String(invoice.id),
      );
      if (!remote.id) throw new Error("Cora não retornou a identificação da cobrança Pix");
      let pixCopyPaste = "";
      try {
        pixCopyPaste = pixCopyPasteFromInvoice(remote);
      } catch {
        const details = await cora.request(`/v2/invoices/${encodeURIComponent(String(remote.id))}`);
        pixCopyPaste = pixCopyPasteFromInvoice(details);
      }
      const saved = await consultar1(
        `update public.cora_billing_invoices
            set cora_invoice_id = $2, status = 'open', pix_copy_paste = $3,
                last_error_code = null
          where id = $1
          returning id, cycle, due_date::text as due_date, amount_cents, status, send_status,
                    cora_invoice_id, boleto_url, pix_copy_paste, last_error_code`,
        [invoice.id, String(remote.id), pixCopyPaste],
      );
      if (saved) {
        Object.assign(invoice, saved);
      }
    } catch {
      await markInvoiceForReview(String(invoice.id), "cora_issue_unconfirmed");
      invoice.status = "review";
      processingError = "cora_issue_unconfirmed";
    }
  }

  for (const invoice of invoices.filter(
    (item) => item.status === "open" && item.send_status === "pending",
  )) {
    if (String(invoice.due_date) < today) {
      await consultar(
        `update public.cora_billing_invoices
            set send_status = 'review', last_error_code = 'invoice_past_due_not_sent'
          where id = $1 and send_status = 'pending'`,
        [invoice.id],
      );
      invoice.send_status = "review";
      processingError = "invoice_past_due_not_sent";
      continue;
    }
    const notificationError = await notifyInvoice(invoice, subscription, customer, whatsappConfig);
    if (notificationError) processingError = notificationError;
  }
  await consultar(
    `update public.cora_billing_subscriptions
        set last_checked_at = now()
      where id = $1`,
    [subscriptionId],
  );
  return processingError;
}

async function recoverSameDayInvoice(body: Record<string, unknown>) {
  const username = String(body.username || "").trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
    return { status: 400, body: { ok: false, error: "Usuário inválido" } };
  }

  const config = await settings();
  if (!config.provider_enabled || !config.auto_send_enabled || !config.amount_configured) {
    return { status: 409, body: { ok: false, error: "Emissão automática indisponível" } };
  }
  if (modoTeste()) {
    return { status: 409, body: { ok: false, error: "Recuperação de cobrança bloqueada em modo de teste" } };
  }

  const today = saoPauloDay();
  const target = await consultar1(
    `select id, first_due_date::text as first_due_date, status, last_error_code, contract_confirmed_at
       from public.cora_billing_subscriptions
      where customer_username = $1`,
    [username],
  );
  const isReviewRecovery = target?.status === "review" &&
    target.last_error_code === "customer_identity_changed";
  if (!target || (!isReviewRecovery && target.status !== "enabled") ||
    !target.contract_confirmed_at || String(target.first_due_date) !== today) {
    return {
      status: 409,
      body: { ok: false, error: "A cobrança não atende aos critérios seguros de recuperação para vencimento hoje" },
    };
  }

  const initialInvoices = await consultar(
    `select cycle, due_date::text as due_date, status, send_status,
            cora_invoice_id, pix_copy_paste
       from public.cora_billing_invoices
      where subscription_id = $1
      order by cycle`,
    [target.id],
  );
  const canResumeExistingInvoice = (invoice: Record<string, unknown>) =>
    Number(invoice.cycle) === 0 &&
    String(invoice.due_date) === today &&
    ((invoice.status === "creating" && invoice.send_status === "pending" && !invoice.cora_invoice_id) ||
      (invoice.status === "open" && invoice.send_status === "pending" &&
        Boolean(invoice.cora_invoice_id) && Boolean(String(invoice.pix_copy_paste || "").trim())));
  if ((isReviewRecovery && initialInvoices.rows.length > 0) ||
    (target.status === "enabled" &&
      (initialInvoices.rows.length !== 1 || !canResumeExistingInvoice(initialInvoices.rows[0])))) {
    return {
      status: 409,
      body: { ok: false, error: "A fatura não está em um estado seguro para recuperação; não será criada outra cobrança" },
    };
  }

  const lockOwner = crypto.randomUUID();
  const lock = await consultar1(
    `update public.cora_billing_lock
        set owner = $1, locked_until = now() + interval '15 minutes'
      where id = true and locked_until < now()
      returning owner`,
    [lockOwner],
  );
  if (!lock) return { status: 409, body: { ok: false, error: "Há outro processamento Cora em andamento" } };

  let cora: Awaited<ReturnType<typeof coraClient>> | null = null;
  try {
    const lockedTarget = await consultar1(
      `select id, first_due_date::text as first_due_date, status, last_error_code,
              contract_confirmed_at, customer_name_snapshot, customer_document_last4,
              customer_phone_last4
         from public.cora_billing_subscriptions
        where id = $1`,
      [target.id],
    );
    const lockedReviewRecovery = lockedTarget?.status === "review" &&
      lockedTarget.last_error_code === "customer_identity_changed";
    if (!lockedTarget || (!lockedReviewRecovery && lockedTarget.status !== "enabled") ||
      !lockedTarget.contract_confirmed_at || String(lockedTarget.first_due_date) !== today) {
      return {
        status: 409,
        body: { ok: false, error: "A cobrança mudou desde a verificação; nenhuma fatura criada" },
      };
    }
    const lockedInvoices = await consultar(
      `select cycle, due_date::text as due_date, status, send_status,
              cora_invoice_id, pix_copy_paste
         from public.cora_billing_invoices
        where subscription_id = $1
        order by cycle`,
      [target.id],
    );
    if ((lockedReviewRecovery && lockedInvoices.rows.length > 0) ||
      (lockedTarget.status === "enabled" &&
        (lockedInvoices.rows.length !== 1 || !canResumeExistingInvoice(lockedInvoices.rows[0])))) {
      return {
        status: 409,
        body: { ok: false, error: "A fatura mudou para um estado não recuperável; não será criada outra cobrança" },
      };
    }
    const health = await providerHealth();
    if (!health.ok) {
      return { status: 409, body: { ok: false, error: "Cora ou WhatsApp indisponível; nenhuma fatura criada" } };
    }
    const customer = await consultar1(
      `select c.cpf, c.nome, m.telefone, m.notes, m.status as client_status
         from public.cliente_pix c
         join public.mc_linhas m on m.username = c.usuario
        where c.usuario = $1`,
      [username],
    );
    if (!customer || Number(customer.client_status) !== 1) {
      return { status: 409, body: { ok: false, error: "Cadastro do cliente inválido; nenhuma fatura criada" } };
    }
    const document = digits(customer.cpf);
    const customerName = nomeAproveitavel(String(customer.nome || "")) ||
      nomeAproveitavel(String(customer.notes || ""));
    const phone = validPhone(customer.telefone);
    if (!validDocument(document) || !customerName || customerName.length > 60 || !phone ||
      !billingIdentityMatches(lockedTarget, {
        document_last4: document.slice(-4),
        name: customerName,
        phone_last4: phone.slice(-4),
      })) {
      return { status: 409, body: { ok: false, error: "Dados do cliente não correspondem à assinatura; nenhuma fatura criada" } };
    }
    if (lockedReviewRecovery) {
      const restored = await consultar1(
        `update public.cora_billing_subscriptions
            set status = 'enabled', last_error_code = null, last_checked_at = null
          where id = $1
            and status = 'review'
            and last_error_code = 'customer_identity_changed'
            and contract_confirmed_at is not null
            and first_due_date = $2
          returning id`,
        [target.id, today],
      );
      if (!restored) {
        return { status: 409, body: { ok: false, error: "Não foi possível restaurar somente esta assinatura" } };
      }
    }
    const subscription = await consultar1(
      `select id, customer_username, customer_name_snapshot, customer_document_last4,
              customer_phone_last4, first_due_date::text as first_due_date, status
         from public.cora_billing_subscriptions
        where id = $1 and status = 'enabled'`,
      [target.id],
    );
    if (!subscription) {
      return { status: 409, body: { ok: false, error: "O cadastro não passou na revalidação; nenhuma fatura criada" } };
    }

    const whatsappConfig = await obterConfig();
    cora = await coraClient(await customCoraCredentials());
    const error = await processSubscription(
      subscription,
      today,
      config,
      cora,
      whatsappConfig,
      true,
    );
    const invoice = await consultar1(
      `select due_date::text as due_date, amount_cents, status, send_status, last_error_code
         from public.cora_billing_invoices
        where subscription_id = $1 and cycle = 0`,
      [subscription.id],
    );
    if (!invoice) {
      return { status: 502, body: { ok: false, error: error || "A Cora não criou a fatura" } };
    }
    return {
      status: error ? 502 : 200,
      body: {
        ok: !error,
        restored_subscriptions: lockedReviewRecovery ? 1 : 0,
        invoice: {
          due_date: String(invoice.due_date),
          amount_cents: Number(invoice.amount_cents),
          status: String(invoice.status),
          send_status: String(invoice.send_status),
          error: String(invoice.last_error_code || ""),
        },
      },
    };
  } finally {
    cora?.close();
    await consultar(
      `update public.cora_billing_lock
          set owner = null, locked_until = '-infinity'
        where id = true and owner = $1`,
      [lockOwner],
    );
  }
}

async function resendPixSeparately(body: Record<string, unknown>) {
  const invoiceId = String(body.invoice_id || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) {
    return { status: 400, body: { ok: false, error: "Fatura inválida" } };
  }
  if (modoTeste()) {
    return { status: 409, body: { ok: false, error: "Reenvio bloqueado em modo de teste" } };
  }

  const lockOwner = crypto.randomUUID();
  const lock = await consultar1(
    `update public.cora_billing_lock
        set owner = $1, locked_until = now() + interval '15 minutes'
      where id = true and locked_until < now()
      returning owner`,
    [lockOwner],
  );
  if (!lock) return { status: 409, body: { ok: false, error: "Há outro processamento Cora em andamento" } };

  let cora: Awaited<ReturnType<typeof coraClient>> | null = null;
  try {
    const invoice = await consultar1(
      `select i.id, i.subscription_id, i.due_date::text as due_date, i.amount_cents,
              i.status, i.send_status, i.cora_invoice_id, i.pix_copy_paste,
              i.whatsapp_details_message_id, i.whatsapp_pix_message_id,
              s.customer_username, s.customer_name_snapshot, s.customer_document_last4,
              s.customer_phone_last4, s.status as subscription_status
         from public.cora_billing_invoices i
         join public.cora_billing_subscriptions s on s.id = i.subscription_id
        where i.id = $1`,
      [invoiceId],
    );
    if (!invoice || invoice.status !== "open" || invoice.send_status !== "sent" ||
      invoice.subscription_status !== "enabled" || !invoice.cora_invoice_id ||
      !String(invoice.pix_copy_paste || "").trim() ||
      invoice.whatsapp_details_message_id || invoice.whatsapp_pix_message_id ||
      String(invoice.due_date) < saoPauloDay()) {
      return { status: 409, body: { ok: false, error: "A fatura não está elegível para envio separado" } };
    }

    const customer = await consultar1(
      `select c.cpf, c.nome, m.telefone, m.notes, m.status as client_status
         from public.cliente_pix c
         join public.mc_linhas m on m.username = c.usuario
        where c.usuario = $1`,
      [invoice.customer_username],
    );
    if (!customer || Number(customer.client_status) !== 1) {
      return { status: 409, body: { ok: false, error: "Cadastro do cliente inválido; nenhuma mensagem enviada" } };
    }
    const document = digits(customer.cpf);
    const customerName = nomeAproveitavel(String(customer.nome || "")) ||
      nomeAproveitavel(String(customer.notes || ""));
    const phone = validPhone(customer.telefone);
    if (!validDocument(document) || !customerName || !phone ||
      !billingIdentityMatches(invoice, {
        document_last4: document.slice(-4),
        name: customerName,
        phone_last4: phone.slice(-4),
      })) {
      return { status: 409, body: { ok: false, error: "Identidade do cliente não confere; nenhuma mensagem enviada" } };
    }

    cora = await coraClient(await customCoraCredentials());
    const remote = await cora.request(
      `/v2/invoices/${encodeURIComponent(String(invoice.cora_invoice_id))}`,
    );
    if (!verifiedOpenPixInvoice(invoice, remote) ||
      pixCopyPasteFromInvoice(remote) !== String(invoice.pix_copy_paste).trim()) {
      return { status: 409, body: { ok: false, error: "A Cora não confirma que esta fatura está aberta e sem pagamento" } };
    }

    const claimed = await consultar1(
      `update public.cora_billing_invoices
          set send_status = 'sending'
        where id = $1 and status = 'open' and send_status = 'sent'
          and whatsapp_details_message_id is null and whatsapp_pix_message_id is null
        returning id`,
      [invoiceId],
    );
    if (!claimed) {
      return { status: 409, body: { ok: false, error: "O estado da fatura mudou; nenhuma mensagem enviada" } };
    }

    const config = await obterConfig();
    const error = !config
      ? "delivery_data_invalid"
      : await sendPixAsSeparateMessages(invoice, String(invoice.customer_name_snapshot), phone, config);
    if (error) {
      if (!config) {
        await consultar(
          `update public.cora_billing_invoices
              set send_status = 'review', last_error_code = $2
            where id = $1 and send_status = 'sending'`,
          [invoiceId, error],
        );
      }
      return { status: 502, body: { ok: false, error: "Envio incompleto ou não confirmado; não tente reenviar automaticamente" } };
    }
    return { status: 200, body: { ok: true, invoice_status: "open", send_status: "sent", messages_sent: 2 } };
  } finally {
    cora?.close();
    await consultar(
      `update public.cora_billing_lock
          set owner = null, locked_until = '-infinity'
        where id = true and owner = $1`,
      [lockOwner],
    );
  }
}

async function runBilling() {
  const config = await settings();
  if (!config.provider_enabled || !config.auto_send_enabled || !config.amount_configured) {
    return { ok: true, enabled: false, message: "Emissão automática desativada" };
  }
  if (modoTeste()) {
    return { ok: true, enabled: false, simulated: true, message: "Modo de teste: nenhuma cobrança criada" };
  }

  const owner = crypto.randomUUID();
  const lock = await consultar1(
    `update public.cora_billing_lock
        set owner = $1, locked_until = now() + interval '15 minutes'
      where id = true and locked_until < now()
      returning owner`,
    [owner],
  );
  if (!lock) return { ok: true, busy: true };

  let cora: Awaited<ReturnType<typeof coraClient>> | null = null;
  try {
    const providers = await providerHealth();
    if (!providers.ok) {
      return { ok: false, enabled: true, error: "Cora ou WhatsApp indisponível; nenhuma fatura processada" };
    }
    cora = await coraClient(await customCoraCredentials());
    const whatsappConfig = await obterConfig();
    const rows = await consultar(
      `select id, customer_username, customer_name_snapshot, customer_document_last4,
              customer_phone_last4, first_due_date::text as first_due_date, status
         from public.cora_billing_subscriptions
        where status = 'enabled'
        order by last_checked_at nulls first, created_at
        limit 50`,
    );
    const failures: BillingError[] = [];
    let processed = 0;
    const today = saoPauloDay();
    for (const subscription of rows.rows) {
      try {
        const error = await processSubscription(subscription, today, config, cora, whatsappConfig);
        if (error) failures.push({ username: String(subscription.customer_username), error });
        else processed++;
      } catch {
        failures.push({
          username: String(subscription.customer_username),
          error: "processing_failed_needs_review",
        });
        await consultar(
          `update public.cora_billing_subscriptions
              set last_checked_at = now(), last_error_code = 'processing_failed_needs_review'
            where id = $1`,
          [subscription.id],
        );
      }
    }
    return { ok: true, enabled: true, processed, failures };
  } finally {
    cora?.close();
    await consultar(
      `update public.cora_billing_lock
          set owner = null, locked_until = '-infinity'
        where id = true and owner = $1`,
      [owner],
    );
  }
}

async function dispatch(body: Record<string, unknown>, confirmedBy: "painel" | "operador" = "painel") {
  const action = String(body.action || "");
  if (action === "health") {
    return { status: 200, body: { ...await providerHealth(), config: await settings() } };
  }
  if (action === "config") {
    return { status: 200, body: { ok: true, config: await settings() } };
  }
  if (action === "save_config") return await saveConfig(body);
  if (action === "pause") return await pauseBilling();
  if (action === "save_customer_cpf") return await saveCustomerCpf(body);
  if (action === "save_customer_name") return await saveCustomerName(body);
  if (action === "save_credentials") return await saveCoraCredentials(body);
  if (action === "candidates") return await candidates(body);
  if (action === "list") return await listBilling();
  if (action === "subscribe") return await subscribe(body, confirmedBy);
  if (action === "recover_same_day_invoice") return await recoverSameDayInvoice(body);
  if (action === "send_pix_separately") return await resendPixSeparately(body);
  if (action === "cancel") return await cancelSubscription(body);
  if (action === "run") return { status: 200, body: await runBilling() };
  return { status: 404, body: { ok: false, error: "Ação inexistente" } };
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("origin") || "";
  if (origin && origin !== PANEL_ORIGIN) {
    return response({ ok: false, error: "Origem não autorizada" }, 403, "");
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: response({}, 200, origin).headers });
  }
  if (request.method !== "POST") {
    return response({ ok: false, error: "Método não permitido" }, 405, origin);
  }
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(contentLength) && contentLength > 350_000) {
    return response({ ok: false, error: "Arquivos excedem o limite permitido" }, 413, origin);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return response({ ok: false, error: "Requisição inválida" }, 400, origin);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return response({ ok: false, error: "JSON inválido" }, 400, origin);
  }

  const action = String(body.action || "");
  const jobToken = Deno.env.get("CORA_BILLING_JOB_TOKEN") || "";
  const suppliedJobToken = request.headers.get("x-job-token") || "";
  const isJob = Boolean(jobToken && igual(jobToken, suppliedJobToken));
  const isOperatorEnrollment = action === "subscribe" && isJob;
  const isOperatorRecovery = action === "recover_same_day_invoice" && isJob;
  const isOperatorPixResend = action === "send_pix_separately" && isJob;
  if (action === "run" && isJob) {
    try {
      const result = await runBilling();
      return response(result, 200, origin);
    } catch {
      return response({ ok: false, error: "Falha no processamento; verifique a aba Integração" }, 500, origin);
    }
  }
  if (isOperatorRecovery) {
    try {
      const result = await recoverSameDayInvoice(body);
      return response(result.body, result.status, origin);
    } catch {
      return response({ ok: false, error: "Falha na recuperação; confira o estado da fatura antes de tentar novamente" }, 500, origin);
    }
    if (isOperatorPixResend) {
      try {
        const result = await resendPixSeparately(body);
        return response(result.body, result.status, origin);
      } catch {
        return response({ ok: false, error: "Falha no reenvio; confira o status antes de tentar novamente" }, 500, origin);
      }
    }
  }
  if (
    action !== "health" &&
    !isOperatorEnrollment &&
    !(await usuarioAutenticado(request.headers.get("authorization") || ""))
  ) {
    return response({ ok: false, error: "Sessão do painel inválida" }, 401, origin);
  }
  if (action === "health" && !isJob && !(await usuarioAutenticado(request.headers.get("authorization") || ""))) {
    return response({ ok: false, error: "Sessão do painel inválida" }, 401, origin);
  }

  try {
    const result = await dispatch(body, isOperatorEnrollment ? "operador" : "painel");
    return response(result.body, result.status, origin);
  } catch {
    return response({ ok: false, error: "Falha interna; nenhum dado sensível foi registrado" }, 500, origin);
  }
});
