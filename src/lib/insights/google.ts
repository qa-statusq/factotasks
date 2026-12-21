import { createDecipheriv, createSign } from "node:crypto";
import { fetchWithin } from "../fetch-timeout";

/**
 * Insights reads the revenue ledger's own data with the ledger's own access — nobody signs in twice:
 * - the ledger's Firestore (daily numbers, app list, source mappings) with its service account
 *   (`FIREBASE_ADMIN_CREDENTIALS`, the same Secret Manager secret the ledger uses);
 * - Play Console reports (Cloud Storage) and Firebase Analytics / Crashlytics (GA4 Data API) with the
 *   Google sign-in the ledger already keeps for its syncs: the "sources" connection in its Firestore,
 *   sealed with `CREDENTIALS_KEY`, refreshed with the ledger's OAuth client
 *   (`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`).
 * Everything here is read-only.
 */

export class InsightsSetupError extends Error {}

const env = (k: string) => process.env[k]?.trim() || "";

export function insightsConfigured(): boolean {
  return !!(env("FIREBASE_ADMIN_CREDENTIALS") && env("CREDENTIALS_KEY") && env("GOOGLE_OAUTH_CLIENT_ID") && env("GOOGLE_OAUTH_CLIENT_SECRET"));
}

interface SaKey {
  client_email: string;
  private_key: string;
  project_id: string;
}
let saKey: SaKey | null = null;
function ledgerKey(): SaKey {
  if (saKey) return saKey;
  const raw = env("FIREBASE_ADMIN_CREDENTIALS");
  if (!raw) throw new InsightsSetupError("The revenue ledger's access is not set up on this server");
  const k = JSON.parse(raw) as Partial<SaKey>;
  if (!k.client_email || !k.private_key || !k.project_id) throw new InsightsSetupError("The revenue ledger's access is incomplete");
  return (saKey = { client_email: k.client_email, private_key: k.private_key.replace(/\\n/g, "\n"), project_id: k.project_id });
}

let saToken: { value: string; exp: number } | null = null;
async function ledgerToken(): Promise<string> {
  if (saToken && saToken.exp - 60_000 > Date.now()) return saToken.value;
  const key = ledgerKey();
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  const r = await fetchWithin("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }) }, 10_000);
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Ledger token: ${j.error_description || r.status}`);
  saToken = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return saToken.value;
}

/* ------------------------------- Firestore -------------------------------- */

type FsValue = Record<string, unknown>;
/** A Firestore REST value → plain JS. */
export function fsDecode(v: FsValue | undefined): unknown {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("mapValue" in v) return fsFields((v.mapValue as { fields?: Record<string, FsValue> }).fields);
  if ("arrayValue" in v) return ((v.arrayValue as { values?: FsValue[] }).values ?? []).map(fsDecode);
  return null;
}
function fsFields(f: Record<string, FsValue> | undefined): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f ?? {})) o[k] = fsDecode(v);
  return o;
}

const fsBase = () => `https://firestore.googleapis.com/v1/projects/${ledgerKey().project_id}/databases/(default)/documents`;

async function fsFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const r = await fetchWithin(url, { ...init, headers: { authorization: `Bearer ${await ledgerToken()}`, "content-type": "application/json" } }, 20_000);
  const j = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!r.ok) throw new Error(`Ledger read ${r.status}: ${(j as { error?: { message?: string } }).error?.message ?? ""}`);
  return j;
}

export async function ledgerDoc(path: string): Promise<Record<string, unknown> | null> {
  try {
    const j = await fsFetch<{ fields?: Record<string, FsValue> }>(`${fsBase()}/${path}`);
    return fsFields(j.fields);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Ledger read 404")) return null;
    throw e;
  }
}

export async function ledgerCollection(name: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let page = "";
  for (let i = 0; i < 20; i++) {
    const j = await fsFetch<{ documents?: { fields?: Record<string, FsValue> }[]; nextPageToken?: string }>(`${fsBase()}/${name}?pageSize=300${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    for (const d of j.documents ?? []) out.push(fsFields(d.fields));
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return out;
}

/** dailyEntries with `date` in [from, to] (YYYY-MM-DD strings). */
export async function ledgerDays(from: string, to: string): Promise<Record<string, unknown>[]> {
  const body = {
    structuredQuery: {
      from: [{ collectionId: "dailyEntries" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "date" }, op: "GREATER_THAN_OR_EQUAL", value: { stringValue: from } } },
            { fieldFilter: { field: { fieldPath: "date" }, op: "LESS_THAN_OR_EQUAL", value: { stringValue: to } } },
          ],
        },
      },
    },
  };
  const j = await fsFetch<{ document?: { fields?: Record<string, FsValue> } }[]>(`${fsBase()}:runQuery`, { method: "POST", body: JSON.stringify(body) });
  return j.filter((x) => x.document).map((x) => fsFields(x.document!.fields));
}

/* --------------------------- the ledger's sign-in -------------------------- */

let srcToken: { value: string; exp: number } | null = null;
let srcPending: Promise<string> | null = null;

/** Decrypt a value sealed by the ledger (AES-256-GCM, `{ v, iv, tag, data }`, base64). */
export function unseal(sealed: { iv: string; tag: string; data: string }, keyB64: string): string {
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), Buffer.from(sealed.iv, "base64"));
  d.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(sealed.data, "base64")), d.final()]).toString("utf8");
}

async function sourcesToken(): Promise<string> {
  if (srcToken && srcToken.exp - 60_000 > Date.now()) return srcToken.value;
  if (srcPending) return srcPending;
  srcPending = (async () => {
    const conns = await ledgerCollection("sourceConnections");
    const c = conns.find((x) => x.purpose === "sources") as { token?: { iv: string; tag: string; data: string } } | undefined;
    if (!c?.token) throw new InsightsSetupError("The ledger has no Google sign-in for Play Console and Firebase");
    const refresh = unseal(c.token, env("CREDENTIALS_KEY"));
    const r = await fetchWithin("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env("GOOGLE_OAUTH_CLIENT_ID"), client_secret: env("GOOGLE_OAUTH_CLIENT_SECRET"), refresh_token: refresh, grant_type: "refresh_token" }) }, 10_000);
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!r.ok || !j.access_token) throw new InsightsSetupError(`The ledger's Google sign-in was refused (${j.error || r.status}); reconnect it in the ledger`);
    srcToken = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return srcToken.value;
  })().finally(() => (srcPending = null));
  return srcPending;
}

/* --------------------------- Play Console reports -------------------------- */

/** One CSV line → cells (quotes respected). */
export function csvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === "," && !q) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Play report bytes (UTF-16LE with a BOM, or UTF-8) → rows of objects keyed by the header. */
export function parsePlayCsv(buf: Buffer): Record<string, string>[] {
  const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString("utf16le") : buf.toString("utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = csvLine(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((l) => {
    const c = csvLine(l);
    const o: Record<string, string> = {};
    head.forEach((h, i) => (o[h] = (c[i] ?? "").trim()));
    return o;
  });
}

export async function gcsList(bucket: string, prefix: string): Promise<string[]> {
  const tok = await sourcesToken();
  const names: string[] = [];
  let page = "";
  for (let i = 0; i < 10; i++) {
    const r = await fetchWithin(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?fields=items(name),nextPageToken&maxResults=1000&prefix=${encodeURIComponent(prefix)}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`, { headers: { authorization: `Bearer ${tok}` } }, 15_000);
    const j = (await r.json().catch(() => ({}))) as { items?: { name: string }[]; nextPageToken?: string };
    if (!r.ok) throw new Error(`Play reports list ${r.status}`);
    for (const it of j.items ?? []) names.push(it.name);
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return names;
}

export async function gcsCsv(bucket: string, name: string): Promise<Record<string, string>[]> {
  const tok = await sourcesToken();
  const r = await fetchWithin(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`, { headers: { authorization: `Bearer ${tok}` } }, 20_000);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`Play report ${r.status}`);
  return parsePlayCsv(Buffer.from(await r.arrayBuffer()));
}

/* ------------------------ Firebase Analytics (GA4) ------------------------- */

export type GaRow = (string | number)[];

/** runReport / runRealtimeReport → rows of [...dimension values, ...metric numbers]. */
export async function ga4(propertyId: string, kind: "runReport" | "runRealtimeReport", body: object): Promise<GaRow[]> {
  const tok = await sourcesToken();
  const r = await fetchWithin(`https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:${kind}`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) }, 20_000);
  const j = (await r.json().catch(() => ({}))) as { rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[]; error?: { message?: string } };
  if (!r.ok) throw new Error(`Firebase Analytics ${r.status}: ${j.error?.message ?? ""}`);
  return (j.rows ?? []).map((x) => [...(x.dimensionValues ?? []).map((d) => d.value), ...(x.metricValues ?? []).map((m) => Number(m.value))]);
}
