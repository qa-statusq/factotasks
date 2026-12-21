import { ga4, gcsCsv, gcsList, ledgerDays, ledgerDoc, type GaRow } from "./google";
import { istToday, shiftYmd } from "../ist";
import type { DayEntry, LedgerApp } from "./report";

/**
 * Raw reads for Insights, cached per server instance (the ledger itself only changes a few times a day):
 * the ledger's app list + source mappings + daily numbers (10 min), Play Console reports (30 min),
 * Firebase Analytics (5 min; realtime 1 min). Concurrent callers share one read.
 */

const memo = new Map<string, { at: number; ttl: number; p: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p as Promise<T>;
  const p = load();
  memo.set(key, { at: Date.now(), ttl: ttlMs, p });
  p.catch(() => memo.delete(key));
  if (memo.size > 400) for (const [k, v] of memo) if (Date.now() - v.at > v.ttl) memo.delete(k);
  return p;
}

/** When the ledger's daily numbers were last read on this instance (the page shows it as "Updated"). */
export function readAt(): number {
  let t = 0;
  for (const [k, v] of memo) if (k.startsWith("days:") && v.at > t) t = v.at;
  return t || Date.now();
}

/** "Refresh": read everything again, at most once a minute per instance. */
let lastClear = 0;
export function forgetReads(): boolean {
  if (Date.now() - lastClear < 60_000) return false;
  lastClear = Date.now();
  memo.clear();
  return true;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The ledger's apps with what each one is read from. */
export function ledgerApps(): Promise<LedgerApp[]> {
  return cached("apps", 10 * 60_000, async () => {
    const [reg, maps] = await Promise.all([ledgerDoc("config/apps"), ledgerDoc("config/sourceMappings")]);
    const list = ((reg?.apps as Record<string, unknown>[]) ?? []).filter((a) => typeof a.slug === "string");
    const sm = (maps?.apps ?? {}) as Record<string, Record<string, unknown>>;
    return list.map((a) => {
      const m = sm[a.slug as string] ?? {};
      const pkg = (typeof a.packageName === "string" && a.packageName) || (typeof m.playPackage === "string" && m.playPackage) || null;
      const iosId = typeof a.appStoreId === "string" && a.appStoreId ? a.appStoreId : null;
      const ga = ((m.ga4Properties as { propertyId?: string; streamIds?: string[] }[]) ?? [])
        .filter((g) => g?.propertyId)
        .map((g) => ({ propertyId: String(g.propertyId), streamIds: (g.streamIds ?? []).map(String) }));
      return {
        slug: a.slug as string,
        name: String(a.name ?? a.slug),
        kind: a.kind === "ads-only" ? "ads-only" : "subscription",
        platform: pkg ? "android" : "ios",
        pkg,
        iosId,
        ga,
        buckets: ((m.playBuckets as string[]) ?? []).map(String),
      } satisfies LedgerApp;
    });
  });
}

/** Daily numbers per app from `from` to today, oldest first. */
export function ledgerSeries(from: string): Promise<{ bySlug: Map<string, DayEntry[]>; lastDate: string | null }> {
  return cached(`days:${from}`, 10 * 60_000, async () => {
    const docs = await ledgerDays(from, istToday());
    docs.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const bySlug = new Map<string, DayEntry[]>();
    let lastDate = null as string | null;
    for (const d of docs) {
      const date = String(d.date);
      for (const [slug, raw] of Object.entries((d.apps ?? {}) as Record<string, Record<string, unknown>>)) {
        const dau = num(raw.dau);
        const e: DayEntry = {
          date,
          sub: num(raw.subscriptionNetINR),
          ads: num(raw.adsINR),
          spend: num(raw.adSpendINR),
          gpu: num(raw.runpodINR),
          net: num(raw.netINR),
          imps: num(raw.adImpressions),
          adInst: num(raw.adInstalls),
          dau: dau && dau > 0 && !raw.dauNA ? dau : null,
          inst: num(raw.installs),
          uninst: num(raw.uninstalls),
          d1: num(raw.retentionD1),
          mau: num(raw.mau),
        };
        if (!bySlug.has(slug)) bySlug.set(slug, []);
        bySlug.get(slug)!.push(e);
        if (e.ads != null || e.net != null) lastDate = !lastDate || date > lastDate ? date : lastDate;
      }
    }
    return { bySlug, lastDate };
  });
}

/* ------------------------------ Play Console ------------------------------- */

const ym = (d: string) => d.slice(0, 7).replace("-", "");

async function playFile(app: LedgerApp, prefix: string, test: (name: string) => boolean): Promise<Record<string, string>[]> {
  const out: Record<string, string>[] = [];
  for (const b of app.buckets) {
    const names = (await gcsList(b, prefix)).filter(test);
    for (const n of names) out.push(...(await gcsCsv(b, n)));
    if (names.length) break;
  }
  return out;
}

/** Play report rows for the months covering [from, to]: kind = store traffic | subscriptions | crashes | ratings. */
export function playReport(app: LedgerApp, kind: "traffic" | "subs" | "crashes" | "ratings", from: string, to: string): Promise<Record<string, string>[]> {
  if (!app.pkg || !app.buckets.length) return Promise.resolve([]);
  const months = new Set<string>();
  for (let d = from.slice(0, 7) + "-01"; d <= to; d = shiftYmd(d.slice(0, 7) + "-28", 5).slice(0, 7) + "-01") months.add(ym(d));
  const pkg = app.pkg;
  return cached(`play:${app.slug}:${kind}:${[...months].join(",")}`, 30 * 60_000, async () => {
    const parts = await Promise.all(
      [...months].map((m) => {
        if (kind === "traffic") return playFile(app, `stats/store_performance/store_performance_${pkg}_${m}_traffic_source`, () => true);
        if (kind === "crashes") return playFile(app, `stats/crashes/crashes_${pkg}_${m}_overview`, () => true);
        if (kind === "ratings") return playFile(app, `stats/ratings/ratings_${pkg}_${m}_overview`, () => true);
        return playFile(app, `financial-stats/subscriptions/subscriptions_${pkg}_`, (n) => n.endsWith(`_${m}_country.csv`));
      }),
    );
    return parts.flat().filter((r) => r.Date >= from && r.Date <= to);
  });
}

/* ---------------------------- Firebase Analytics --------------------------- */

const streamFilter = (ids: string[]) => (ids.length ? { filter: { fieldName: "streamId", inListFilter: { values: ids } } } : null);

/** One report summed over the app's Analytics properties (clones read two). */
export function gaReport(app: LedgerApp, body: Record<string, unknown>, ttlMs = 5 * 60_000): Promise<GaRow[]> {
  if (!app.ga.length) return Promise.resolve([]);
  return cached(`ga:${app.slug}:${JSON.stringify(body)}`, ttlMs, async () => {
    const all = await Promise.all(
      app.ga.map((p) => {
        const f = streamFilter(p.streamIds);
        return ga4(p.propertyId, "runReport", f ? { ...body, dimensionFilter: f } : body);
      }),
    );
    // Several date ranges come back with an extra leading dimension (date_range_0, _1…).
    const dims = ((body.dimensions as unknown[]) ?? []).length + (((body.dateRanges as unknown[]) ?? []).length > 1 ? 1 : 0);
    return mergeRows(all.flat(), dims);
  });
}

/** People on each version in the last 30 minutes (Firebase Realtime), this app's streams only. */
export function gaRealtime(app: LedgerApp): Promise<GaRow[]> {
  if (!app.ga.length) return Promise.resolve([]);
  return cached(`rt:${app.slug}`, 60_000, async () => {
    const all = await Promise.all(
      app.ga.map((p) => {
        const f = streamFilter(p.streamIds);
        return ga4(p.propertyId, "runRealtimeReport", { dimensions: [{ name: "appVersion" }], metrics: [{ name: "activeUsers" }], limit: 50, ...(f ? { dimensionFilter: f } : {}) });
      }),
    );
    return mergeRows(all.flat(), 1);
  });
}

function mergeRows(rows: GaRow[], dims: number): GaRow[] {
  const m = new Map<string, GaRow>();
  for (const r of rows) {
    const k = r.slice(0, dims).join("\u0001");
    const cur = m.get(k);
    if (!cur) m.set(k, [...r]);
    else for (let i = dims; i < r.length; i++) cur[i] = Number(cur[i]) + Number(r[i]);
  }
  return [...m.values()];
}
