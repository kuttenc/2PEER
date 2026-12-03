function pemFromSecret(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error("Credenciais Cora incompletas");
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
  } catch {
    throw new Error("Credenciais Cora inválidas");
  }
}

export type CoraCredentials = {
  clientId: string;
  certificatePem: string;
  privateKeyPem: string;
};

export async function coraClient(credentials?: CoraCredentials | null) {
  const clientId = credentials ? credentials.clientId : Deno.env.get("CORA_CLIENT_ID");
  if (!clientId) throw new Error("Credenciais Cora ausentes");

  const cert = credentials
    ? credentials.certificatePem
    : pemFromSecret("CORA_CERTIFICATE_PEM_B64");
  const key = credentials
    ? credentials.privateKeyPem
    : pemFromSecret("CORA_PRIVATE_KEY_PEM_B64");
  const httpClient = Deno.createHttpClient({
    cert,
    key,
    certChain: cert,
    privateKey: key,
  });
  const base = "https://matls-clients.api.cora.com.br";

  try {
    const response = await fetch(`${base}/token`, {
      client: httpClient,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Cora recusou autenticação (HTTP ${response.status})`);
    const token = String((await response.json()).access_token || "");
    if (!token) throw new Error("Cora não retornou token de acesso");

    return {
      close: () => httpClient.close(),
      async request(path: string, body?: unknown, idempotencyKey?: string) {
        const result = await fetch(`${base}${path}`, {
          client: httpClient,
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        if (!result.ok) throw new Error(`Cora recusou a operação (HTTP ${result.status})`);
        return await result.json();
      },
    };
  } catch (error) {
    httpClient.close();
    throw error;
  }
}
