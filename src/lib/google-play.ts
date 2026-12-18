import { createSign } from "node:crypto";
import { serviceKey } from "./google-drive";
import { fetchWithin } from "./fetch-timeout";

/**
 * Google Play Console, read with a service account that Play Console has invited (Users and permissions:
 * "View app information" for crash / ANR rates, "Reply to reviews" for reviews). It is
 * `PLAY_SERVICE_ACCOUNT_JSON` when set — the team's existing Play robot, the one FactoReviews uses and
 * every app already trusts — else the panel's own Drive robot (`GOOGLE_SERVICE_ACCOUNT_JSON`).
 * Without access every call answers `PlayAccessError` and the panel says what to do; nothing breaks.
 */
const SCOPES = "https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/playdeveloperreporting";

export class PlayAccessError extends Error {}

let token: { value: string; exp: number } | null = null;

let playKeyCache: { client_email: string; private_key: string } | null | undefined;
/** The Play robot's key: PLAY_SERVICE_ACCOUNT_JSON, else the Drive robot. */
function playKey(): { client_email: string; private_key: string } | null {
  if (playKeyCache !== undefined) return playKeyCache;
  const raw = process.env.PLAY_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) {
    try {
      const k = JSON.parse(raw) as { client_email?: string; private_key?: string };
      if (k.client_email && k.private_key) return (playKeyCache = { client_email: k.client_email, private_key: k.private_key.replace(/\\n/g, "\n") });
    } catch {
      console.error("[google-play] PLAY_SERVICE_ACCOUNT_JSON is not valid JSON; using the Drive service account");
    }
  }
  return (playKeyCache = serviceKey());
}

export function playConfigured(): boolean {
  return !!playKey();
}

async function playToken(): Promise<string> {
  const key = playKey();
  if (!key) throw new PlayAccessError("No Google service account is set up");
  if (token && token.exp - 60_000 > Date.now()) return token.value;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: SCOPES, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  const r = await fetchWithin("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }) }, 10_000);
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Google token: ${j.error_description || r.status}`);
  token = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return token.value;
}

async function playFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const r = await fetchWithin(url, { ...init, headers: { authorization: `Bearer ${await playToken()}`, "content-type": "application/json", ...(init.headers ?? {}) } }, 15_000);
  const j = (await r.json().catch(() => ({}))) as T & { error?: { message?: string; status?: string } };
  if (r.status === 401 || r.status === 403 || r.status === 404) throw new PlayAccessError(j.error?.message || `No access (${r.status})`);
  if (!r.ok) throw new Error(`Google Play ${r.status}: ${j.error?.message ?? ""}`);
  return j;
}

export interface PlayReview {
  id: string;
  author: string | null;
  rating: number;
  text: string;
  version: string | null;
  at: string | null;
}

/** Reviews from the last week (all Google keeps for the API), newest first. */
export async function playReviews(pkg: string, max = 200): Promise<PlayReview[]> {
  type Raw = { reviewId: string; authorName?: string; comments?: { userComment?: { text?: string; starRating?: number; appVersionName?: string; lastModified?: { seconds?: string } } }[] };
  const out: PlayReview[] = [];
  let page: string | undefined;
  do {
    const q = new URLSearchParams({ maxResults: "100", ...(page ? { token: page } : {}) });
    const j = await playFetch<{ reviews?: Raw[]; tokenPagination?: { nextPageToken?: string } }>(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/reviews?${q}`);
    for (const r of j.reviews ?? []) {
      const c = r.comments?.find((x) => x.userComment)?.userComment;
      if (!c?.starRating) continue;
      const secs = Number(c.lastModified?.seconds);
      out.push({ id: r.reviewId, author: r.authorName?.trim() || null, rating: c.starRating, text: (c.text ?? "").trim(), version: c.appVersionName ?? null, at: Number.isFinite(secs) ? new Date(secs * 1000).toISOString() : null });
    }
    page = j.tokenPagination?.nextPageToken;
  } while (page && out.length < max);
  return out;
}

type Ymd = { year: number; month: number; day: number };
const ymdOf = (d: Ymd) => `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
const toYmd = (s: string): Ymd => ({ year: +s.slice(0, 4), month: +s.slice(5, 7), day: +s.slice(8, 10) });
const PT = { id: "America/Los_Angeles" };

export interface VitalRow {
  day: string;
  versionCode: string;
  rate: number;
  users: number | null;
}

/** One Android vitals metric (crash or ANR rate) per version code and day, for the last `days` days Google has. */
export async function playVitals(pkg: string, metric: "crash" | "anr", days = 21): Promise<VitalRow[]> {
  const set = metric === "crash" ? "crashRateMetricSet" : "anrRateMetricSet";
  const base = `https://playdeveloperreporting.googleapis.com/v1beta1/apps/${encodeURIComponent(pkg)}/${set}`;
  // The newest day Google has data for (a day or two behind).
  const info = await playFetch<{ freshnessInfo?: { freshnesses?: { aggregationPeriod?: string; latestEndTime?: Ymd }[] } }>(base);
  const end = info.freshnessInfo?.freshnesses?.find((f) => f.aggregationPeriod === "DAILY")?.latestEndTime;
  if (!end) return [];
  const endYmd = ymdOf(end);
  const startYmd = new Date(Date.parse(`${endYmd}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const name = metric === "crash" ? "crashRate" : "anrRate";
  const j = await playFetch<{ rows?: { startTime: Ymd; dimensions?: { dimension: string; stringValue?: string }[]; metrics?: { metric: string; decimalValue?: { value?: string } }[] }[] }>(`${base}:query`, {
    method: "POST",
    body: JSON.stringify({ timelineSpec: { aggregationPeriod: "DAILY", startTime: { ...toYmd(startYmd), timeZone: PT }, endTime: { ...toYmd(endYmd), timeZone: PT } }, dimensions: ["versionCode"], metrics: [name, "distinctUsers"], pageSize: 5000 }),
  });
  const out: VitalRow[] = [];
  for (const r of j.rows ?? []) {
    const vc = r.dimensions?.find((d) => d.dimension === "versionCode")?.stringValue;
    const rate = Number(r.metrics?.find((m) => m.metric === name)?.decimalValue?.value);
    const users = Number(r.metrics?.find((m) => m.metric === "distinctUsers")?.decimalValue?.value);
    if (!vc || !Number.isFinite(rate)) continue;
    out.push({ day: ymdOf(r.startTime), versionCode: vc, rate, users: Number.isFinite(users) ? Math.round(users) : null });
  }
  return out;
}

/** App Store reviews from Apple's public feed (no keys), newest first. The numeric app id comes from the store link. */
export function appStoreId(url: string | null | undefined): string | null {
  const m = url ? /\/id(\d{5,12})(?:\b|\?|$)/.exec(url) : null;
  return m ? m[1] : null;
}

export async function appStoreReviews(appId: string, countries = ["in", "us"]): Promise<PlayReview[]> {
  const out = new Map<string, PlayReview>();
  for (const cc of countries) {
    try {
      const r = await fetchWithin(`https://itunes.apple.com/${cc}/rss/customerreviews/page=1/id=${appId}/sortby=mostrecent/json`, { cache: "no-store" }, 10_000);
      if (!r.ok) continue;
      type L = { label?: string };
      const j = (await r.json()) as { feed?: { entry?: { id?: L; author?: { name?: L }; "im:rating"?: L; title?: L; content?: L; "im:version"?: L; updated?: L }[] | object } };
      const entries = Array.isArray(j.feed?.entry) ? j.feed!.entry : [];
      for (const e of entries as { id?: L; author?: { name?: L }; "im:rating"?: L; title?: L; content?: L; "im:version"?: L; updated?: L }[]) {
        const rating = Number(e["im:rating"]?.label);
        const id = e.id?.label;
        if (!id || !(rating >= 1 && rating <= 5)) continue;
        const title = e.title?.label?.trim() ?? "";
        const body = e.content?.label?.trim() ?? "";
        out.set(id, { id, author: e.author?.name?.label?.trim() || null, rating, text: title && body ? `${title}\n${body}` : title || body, version: e["im:version"]?.label ?? null, at: e.updated?.label && !Number.isNaN(Date.parse(e.updated.label)) ? new Date(e.updated.label).toISOString() : null });
      }
    } catch {
      /* one country failing is fine */
    }
  }
  return [...out.values()];
}
