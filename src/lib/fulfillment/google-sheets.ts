import { createSign } from "node:crypto";

export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function parseServiceAccountJson(raw: string): GoogleServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Service Account JSON không hợp lệ (không parse được JSON).");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Service Account JSON không hợp lệ.");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.client_email !== "string" || !obj.client_email.includes("@")) {
    throw new Error("Thiếu trường client_email trong Service Account JSON.");
  }
  if (typeof obj.private_key !== "string" || !obj.private_key.includes("PRIVATE KEY")) {
    throw new Error("Thiếu trường private_key hợp lệ trong Service Account JSON.");
  }
  return {
    client_email: obj.client_email,
    private_key: obj.private_key,
    token_uri: typeof obj.token_uri === "string" ? obj.token_uri : DEFAULT_TOKEN_URI,
  };
}

async function getAccessToken(sa: GoogleServiceAccount): Promise<string> {
  const cached = tokenCache.get(sa.client_email);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: SHEETS_SCOPE,
      aud: sa.token_uri || DEFAULT_TOKEN_URI,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );

  const unsigned = `${header}.${claim}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = base64Url(signer.sign(sa.private_key));
  const assertion = `${unsigned}.${signature}`;

  const resp = await fetch(sa.token_uri || DEFAULT_TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Google OAuth token error (${resp.status}): ${text}`);
  }

  const data = (await resp.json()) as { access_token: string; expires_in?: number };
  tokenCache.set(sa.client_email, {
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  });
  return data.access_token;
}

export class GoogleSheetsClient {
  constructor(private readonly sa: GoogleServiceAccount) {}

  private async request<T>(url: string, init?: RequestInit): Promise<T> {
    const token = await getAccessToken(this.sa);
    const resp = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Google Sheets API (${resp.status}): ${text}`);
    }
    return (await resp.json()) as T;
  }

  async getSpreadsheetMeta(spreadsheetId: string): Promise<{
    title: string;
    sheets: Array<{ sheetId: number; title: string; rowCount: number }>;
  }> {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties(sheetId,title,gridProperties.rowCount)`;
    const data = await this.request<{
      properties: { title: string };
      sheets: Array<{
        properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number } };
      }>;
    }>(url);
    return {
      title: data.properties?.title ?? "",
      sheets: (data.sheets ?? []).map((s) => ({
        sheetId: s.properties.sheetId,
        title: s.properties.title,
        rowCount: s.properties.gridProperties?.rowCount ?? 0,
      })),
    };
  }

  async readRange(spreadsheetId: string, range: string): Promise<string[][]> {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS`;
    const data = await this.request<{ values?: unknown[][] }>(url);
    return (data.values ?? []).map((row) => row.map((cell) => String(cell ?? "")));
  }

  async appendRows(
    spreadsheetId: string,
    range: string,
    rows: Array<Array<string | number | boolean>>,
  ): Promise<{ updatedRows: number; updatedRange: string }> {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
    const data = await this.request<{
      updates?: { updatedRows?: number; updatedRange?: string };
    }>(url, {
      method: "POST",
      body: JSON.stringify({ values: rows }),
    });
    return {
      updatedRows: data.updates?.updatedRows ?? rows.length,
      updatedRange: data.updates?.updatedRange ?? range,
    };
  }

  async updateRange(
    spreadsheetId: string,
    range: string,
    rows: Array<Array<string | number | boolean>>,
  ): Promise<{ updatedRows: number }> {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
    const data = await this.request<{ updatedRows?: number }>(url, {
      method: "PUT",
      body: JSON.stringify({ values: rows }),
    });
    return { updatedRows: data.updatedRows ?? rows.length };
  }
}
