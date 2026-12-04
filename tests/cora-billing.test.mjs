import test from "node:test";
import assert from "node:assert/strict";
import {
  billingIdentityMatches,
  billingIssueDate,
  invoiceIssueDate,
  normalizeCoraCredentials,
  normalizeCustomerName,
  pixCopyPasteFromInvoice,
  pixInvoiceMessages,
  pixInvoicePayload,
  cycleDate,
  nextCycle,
  nextFutureDueDate,
  normalizeCpf,
  saoPauloDay,
  validBillingAmount,
  validDate,
  validDocument,
  verifiedOpenPixInvoice,
  verifiedPaid,
} from "../supabase/functions/_shared/cora-billing.mjs";

const subscription = { status: "enabled", first_due_date: "2026-01-31" };

test("validates Brazilian documents and calendar dates", () => {
  assert.equal(validDocument("529.982.247-25"), true);
  assert.equal(validDocument("11.222.333/0001-81"), true);
  for (const value of ["", "11111111111", "12345678901", "00000000000000"]) {
    assert.equal(validDocument(value), false);
  }
  assert.equal(validDate("2026-02-28"), true);
  assert.equal(validDate("2026-02-30"), false);
});

test("normalizes only valid CPF values and allows an empty field", () => {
  assert.equal(normalizeCpf("529.982.247-25"), "52998224725");
  assert.equal(normalizeCpf(""), "");
  assert.equal(normalizeCpf("  "), "");
  assert.throws(() => normalizeCpf("123.456.789-00"), /Invalid CPF/);
  assert.throws(() => normalizeCpf("11.222.333/0001-81"), /Invalid CPF/);
});

test("validates and normalizes manual Cora credential uploads", () => {
  const certificate = "-----BEGIN CERTIFICATE-----\nY2VydA==\n-----END CERTIFICATE-----";
  const privateKey = "-----BEGIN PRIVATE KEY-----\na2V5\n-----END PRIVATE KEY-----";
  assert.deepEqual(normalizeCoraCredentials(" client-id ", ` ${certificate} `, ` ${privateKey} `), {
    clientId: "client-id",
    certificatePem: certificate,
    privateKeyPem: privateKey,
  });
  assert.throws(() => normalizeCoraCredentials("", certificate, privateKey), /Invalid Cora client ID/);
  assert.throws(() => normalizeCoraCredentials("client-id", "invalid", privateKey), /Invalid Cora certificate/);
  assert.throws(() => normalizeCoraCredentials("client-id", certificate, "invalid"), /Invalid Cora private key/);
  assert.throws(() => normalizeCoraCredentials(
    "client-id",
    certificate,
    "-----BEGIN RSA PRIVATE KEY-----\na2V5\n-----END PRIVATE KEY-----",
  ), /Invalid Cora private key/);
  assert.throws(() => normalizeCoraCredentials(
    "client-id",
    certificate,
    "-----BEGIN ENCRYPTED PRIVATE KEY-----\na2V5\n-----END ENCRYPTED PRIVATE KEY-----",
  ), /Invalid Cora private key/);
  assert.throws(() => normalizeCoraCredentials(
    "client-id",
    certificate,
    "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nY2lwaGVy\n-----END RSA PRIVATE KEY-----",
  ), /Invalid Cora private key/);
  assert.throws(() => normalizeCoraCredentials(
    "client-id",
    certificate,
    `-----BEGIN PRIVATE KEY-----\n${"x".repeat(131_073)}\n-----END PRIVATE KEY-----`,
  ), /Invalid Cora private key/);
});

test("normalizes customer names for Cora and allows clearing an unused name", () => {
  assert.equal(normalizeCustomerName("  José   da Silva  "), "José da Silva");
  assert.equal(normalizeCustomerName(""), "");
  assert.throws(() => normalizeCustomerName("12345"), /Invalid customer name/);
  assert.throws(() => normalizeCustomerName("A".repeat(61)), /Invalid customer name/);
});

test("billing identity verification requires the phone snapshot from the subscription row", () => {
  const subscription = {
    customer_document_last4: "2472",
    customer_name_snapshot: "Simone Pereira Silva",
    customer_phone_last4: "1234",
  };
  const customer = {
    document_last4: "2472",
    name: "Simone Pereira Silva",
    phone_last4: "1234",
  };
  assert.equal(billingIdentityMatches(subscription, customer), true);
  assert.equal(billingIdentityMatches({ ...subscription, customer_phone_last4: undefined }, customer), false);
  assert.equal(billingIdentityMatches(subscription, { ...customer, phone_last4: "9999" }), false);
});

test("monthly cycles preserve the anchor day and clamp at month end", () => {
  assert.equal(cycleDate("2026-01-31", 1), "2026-02-28");
  assert.equal(cycleDate("2026-01-31", 2), "2026-03-31");
  assert.equal(cycleDate("2028-01-31", 1), "2028-02-29");
});

test("suggests the next due date that still allows the configured lead time", () => {
  assert.equal(nextFutureDueDate("2026-12-04", "2026-12-02", 1), "2026-12-04");
  assert.equal(nextFutureDueDate("2026-11-11", "2026-12-02", 1), "2026-12-11");
  assert.equal(nextFutureDueDate("2026-12-04", "2026-12-03", 2), "2027-01-04");
});

test("same-day recovery issues only today's invoice outside the normal lead time", () => {
  assert.equal(invoiceIssueDate("2026-12-04", 1, "2026-12-04", true), "2026-12-04");
  assert.equal(invoiceIssueDate("2026-12-04", 1, "2026-12-04"), "2026-12-05");
  assert.equal(invoiceIssueDate("2026-12-04", 1, "2026-12-11", true), "2026-12-05");
});

test("keeps missed first cycles visible for review without backfilling", () => {
  assert.deepEqual(nextCycle(subscription, [], "2026-01-30"), {
    cycle: 0,
    due_date: "2026-01-31",
  });
  assert.deepEqual(nextCycle(subscription, [], "2026-01-31"), {
    cycle: 0,
    due_date: "2026-01-31",
  });
  assert.deepEqual(nextCycle(subscription, [], "2026-02-01"), {
    cycle: 0,
    due_date: "2026-01-31",
  });
  assert.equal(nextCycle(subscription, [], "2026-01-29"), null);
});

test("renewal waits for every earlier invoice to be paid", () => {
  assert.deepEqual(nextCycle(subscription, [{ cycle: 0, status: "paid" }], "2026-02-27"), {
    cycle: 1,
    due_date: "2026-02-28",
  });
  assert.deepEqual(nextCycle(subscription, [{ cycle: 0, status: "paid" }], "2026-02-28"), {
    cycle: 1,
    due_date: "2026-02-28",
  });
  assert.equal(nextCycle(subscription, [{ cycle: 0, status: "open" }], "2026-02-27"), null);
  assert.equal(nextCycle(subscription, [
    { cycle: 0, status: "paid" },
    { cycle: 1, status: "cancelled" },
  ], "2026-03-30"), null);
});

test("the Cora payload uses the customer's identity and requests Pix only", () => {
  const invoice = {
    id: "46f7a6bb-6418-4bc8-96ad-4a6257aef171",
    amount_cents: 14990,
    due_date: "2026-12-10",
  };
  const payer = { customer_name: "Cliente de teste", customer_document: "529.982.247-25" };
  const payload = pixInvoicePayload(invoice, payer);
  assert.equal(payload.customer.name, payer.customer_name);
  assert.equal(payload.customer.document.identity, "52998224725");
  assert.deepEqual(payload.payment_forms, ["PIX"]);
  assert.equal(payload.services[0].name, "Plano mensal 2PEER");
  assert.throws(() => pixInvoicePayload(invoice, {
    ...payer,
    customer_document: "11111111111",
  }));
});

test("Pix invoice response must include a copy-and-paste code", () => {
  assert.equal(pixCopyPasteFromInvoice({ pix: { emv: " 000201pix-code " } }), "000201pix-code");
  assert.throws(() => pixCopyPasteFromInvoice({ pix: { emv: " " } }), /Copia e Cola/);
  assert.throws(() => pixCopyPasteFromInvoice({}), /Copia e Cola/);
});

test("Pix payment code is isolated from invoice details for easy copying", () => {
  const messages = pixInvoiceMessages(
    { amount_cents: 3000, due_date: "2026-12-05" },
    "Cliente de teste",
    " 000201pix-code ",
  );
  assert.equal(messages.pixCopyPaste, "000201pix-code");
  assert.match(messages.details, /Valor: R\$ 30,00/);
  assert.match(messages.details, /Vencimento: 05\/12\/2026/);
  assert.doesNotMatch(messages.details, /000201pix-code/);
  assert.throws(() => pixInvoiceMessages(
    { amount_cents: 3000, due_date: "2026-02-30" },
    "Cliente de teste",
    "000201pix-code",
  ));
});

test("payment status must match the Cora invoice, reference, amount, and total paid", () => {
  const invoice = { id: "local", cora_invoice_id: "cora", amount_cents: 11900 };
  const remote = {
    id: "cora",
    code: "local",
    status: "PAID",
    total_amount: 11900,
    total_paid: 11900,
  };
  assert.equal(verifiedPaid(invoice, remote), true);
  for (const changes of [
    { id: "wrong" },
    { code: "wrong" },
    { status: "OPEN" },
    { total_amount: 1 },
    { total_paid: 100 },
  ]) {
    assert.equal(verifiedPaid(invoice, { ...remote, ...changes }), false);
  }
});

test("separated Pix resend requires the same unpaid open Cora invoice", () => {
  const invoice = {
    id: "local",
    cora_invoice_id: "cora",
    amount_cents: 3000,
    due_date: "2026-12-05",
  };
  const remote = {
    id: "cora",
    code: "local",
    status: "OPEN",
    total_amount: 3000,
    total_paid: 0,
    payment_terms: { due_date: "2026-12-05" },
  };
  assert.equal(verifiedOpenPixInvoice(invoice, remote), true);
  for (const changes of [
    { id: "wrong" },
    { code: "wrong" },
    { status: "PAID" },
    { total_amount: 1 },
    { total_paid: 3000 },
    { payment_terms: { due_date: "2026-12-06" } },
  ]) {
    assert.equal(verifiedOpenPixInvoice(invoice, { ...remote, ...changes }), false);
  }
});

test("billing dates use Sao Paulo and amount limits are explicit", () => {
  assert.equal(saoPauloDay(new Date("2026-09-23T01:00:00Z")), "2026-09-22");
  assert.equal(billingIssueDate("2026-02-27", 1), "2026-02-28");
  assert.equal(billingIssueDate("2026-12-29", 3), "2027-01-01");
  assert.equal(validBillingAmount(100), true);
  assert.equal(validBillingAmount(100000000), true);
  assert.equal(validBillingAmount(99), false);
  assert.equal(validBillingAmount(100000001), false);
});
