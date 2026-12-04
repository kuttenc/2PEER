export function validDocument(value) {
  const document = String(value || "").replace(/\D/g, "");
  if (!/^\d{11}$|^\d{14}$/.test(document) || /^(\d)\1+$/.test(document)) return false;
  const digit = (part, weights) => {
    const sum = [...part].reduce((total, current, index) => total + Number(current) * weights[index], 0);
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const weights = document.length === 11
    ? [10, 9, 8, 7, 6, 5, 4, 3, 2]
    : [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const base = document.slice(0, -2);
  return digit(base, weights) === Number(document.at(-2)) &&
    digit(document.slice(0, -1), document.length === 11 ? [11, ...weights] : [6, ...weights]) ===
      Number(document.at(-1));
}

export function normalizeCpf(value) {
  const input = String(value ?? "").trim();
  if (!input) return "";
  const cpf = input.replace(/\D/g, "");
  if (!/^\d{11}$/.test(cpf) || !validDocument(cpf)) {
    throw new Error("Invalid CPF");
  }
  return cpf;
}

export function normalizeCoraCredentials(clientIdValue, certificateValue, privateKeyValue) {
  const clientId = String(clientIdValue ?? "").trim();
  const certificatePem = String(certificateValue ?? "").trim();
  const privateKeyPem = String(privateKeyValue ?? "").trim();
  const maxPemLength = 131_072;

  if (!clientId || clientId.length > 500 || /[\u0000-\u001f]/.test(clientId)) {
    throw new Error("Invalid Cora client ID");
  }
  if (
    certificatePem.length > maxPemLength ||
    !/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.test(certificatePem)
  ) {
    throw new Error("Invalid Cora certificate");
  }
  if (
    privateKeyPem.length > maxPemLength ||
    /ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,ENCRYPTED/i.test(privateKeyPem) ||
    !/-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----[\s\S]+?-----END \1-----/.test(privateKeyPem)
  ) {
    throw new Error("Invalid Cora private key");
  }

  return { clientId, certificatePem, privateKeyPem };
}

export function normalizeCustomerName(value) {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (name.length > 60 || (name && !/\p{L}/u.test(name))) {
    throw new Error("Invalid customer name");
  }
  return name;
}

export function billingIdentityMatches(subscription, customer) {
  return String(customer.document_last4 || "") === String(subscription.customer_document_last4 || "").trim() &&
    String(customer.name || "") === String(subscription.customer_name_snapshot || "") &&
    String(customer.phone_last4 || "") === String(subscription.customer_phone_last4 || "").trim();
}

export function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function cycleDate(firstDueDate, cycle) {
  if (!validDate(firstDueDate) || !Number.isInteger(cycle) || cycle < 0) {
    throw new Error("Invalid billing cycle");
  }
  const [year, month, day] = firstDueDate.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month + cycle, 0));
  return new Date(Date.UTC(
    lastDay.getUTCFullYear(),
    lastDay.getUTCMonth(),
    Math.min(day, lastDay.getUTCDate()),
  )).toISOString().slice(0, 10);
}

export function saoPauloDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function billingIssueDate(today, daysBefore) {
  if (!validDate(today) || !Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > 60) {
    throw new Error("Invalid billing schedule");
  }
  return new Date(Date.parse(`${today}T12:00:00Z`) + daysBefore * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export function invoiceIssueDate(today, daysBefore, dueDate, allowSameDayIssue = false) {
  const scheduledDate = billingIssueDate(today, daysBefore);
  return allowSameDayIssue && dueDate === today ? today : scheduledDate;
}

export function nextFutureDueDate(anchorDate, today, daysBefore) {
  if (!validDate(anchorDate)) throw new Error("Invalid due-date anchor");
  const earliest = billingIssueDate(today, daysBefore);
  for (let cycle = 0; cycle <= 36; cycle++) {
    const dueDate = cycleDate(anchorDate, cycle);
    if (dueDate >= earliest) return dueDate;
  }
  throw new Error("No due date found in the allowed range");
}

export function validBillingAmount(amountCents) {
  return Number.isInteger(amountCents) && amountCents >= 100 && amountCents <= 100_000_000;
}

export function pixInvoicePayload(invoice, payer) {
  const name = String(payer?.customer_name || "").trim();
  const document = String(payer?.customer_document || "").replace(/\D/g, "");
  if (!name || name.length > 60 || !validDocument(document) ||
    !validBillingAmount(invoice?.amount_cents) || !validDate(invoice?.due_date) ||
    !/^[0-9a-f-]{36}$/i.test(String(invoice?.id || ""))) {
    throw new Error("Invalid boleto invoice data");
  }
  return {
    code: invoice.id,
    customer: {
      name,
      document: { identity: document, type: document.length === 11 ? "CPF" : "CNPJ" },
    },
    services: [{
      name: "Plano mensal 2PEER",
      description: "Cobrança mensal 2PEER",
      amount: invoice.amount_cents,
    }],
    payment_terms: { due_date: invoice.due_date },
    payment_forms: ["PIX"],
  };
}

export function pixCopyPasteFromInvoice(invoice) {
  const emv = typeof invoice?.pix?.emv === "string" ? invoice.pix.emv.trim() : "";
  if (!emv) throw new Error("Cora não retornou o código Pix Copia e Cola");
  return emv;
}

export function pixInvoiceMessages(invoice, customerName, pixCopyPaste) {
  const name = String(customerName || "").trim();
  const amountCents = Number(invoice?.amount_cents);
  const dueDate = String(invoice?.due_date || "");
  const pix = String(pixCopyPaste || "").trim();
  if (!name || !validBillingAmount(amountCents) || !validDate(dueDate) || !pix) {
    throw new Error("Invalid Pix invoice message data");
  }
  const amount = (amountCents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
  const formattedDueDate = dueDate.split("-").reverse().join("/");
  return {
    details: `*2PEER — cobrança Pix disponível*\nOlá, ${name}.\nValor: ${amount}\nVencimento: ${formattedDueDate}\n\nPague pelo Pix copiando e colando o código que enviarei em outra mensagem. Confira o favorecido e o valor antes de confirmar.`,
    pixCopyPaste: pix,
  };
}

export function verifiedOpenPixInvoice(invoice, remote) {
  return remote?.id === invoice?.cora_invoice_id &&
    remote?.code === invoice?.id &&
    remote?.status === "OPEN" &&
    Number(remote?.total_amount) === Number(invoice?.amount_cents) &&
    Number(remote?.total_paid) === 0 &&
    remote?.payment_terms?.due_date === invoice?.due_date;
}

export function nextCycle(subscription, invoices, today, daysBefore = 1) {
  if (subscription.status !== "enabled") return null;
  const issueDate = billingIssueDate(today, daysBefore);
  if (!invoices.length) {
    return subscription.first_due_date <= issueDate
      ? { cycle: 0, due_date: subscription.first_due_date }
      : null;
  }

  const cycles = new Map(invoices.map((invoice) => [invoice.cycle, invoice.status]));
  const lastCycle = Math.max(...cycles.keys());
  for (let cycle = 0; cycle <= lastCycle; cycle++) {
    if (cycles.get(cycle) !== "paid") return null;
  }

  const cycle = lastCycle + 1;
  const dueDate = cycleDate(subscription.first_due_date, cycle);
  return dueDate <= issueDate ? { cycle, due_date: dueDate } : null;
}

export function verifiedPaid(invoice, remote) {
  return remote.id === invoice.cora_invoice_id &&
    remote.code === invoice.id &&
    remote.status === "PAID" &&
    Number(remote.total_amount) === invoice.amount_cents &&
    Number(remote.total_paid) >= invoice.amount_cents;
}
