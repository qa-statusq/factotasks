/**
 * Google Gemini (AI Studio API keys — the free tier works) for meeting action items and the MOM
 * mail. Server-only: the keys never reach a browser. Plain REST, no SDK.
 *
 *   GEMINI_API_KEY   required: one key, or several separated by commas (secret FACTOTASKS_GEMINI_API_KEY).
 *                    Google's free allowance is PER PROJECT and per model, so keys from DIFFERENT Google
 *                    Cloud projects add up: a key whose allowance is used up is skipped for the next one.
 *   GEMINI_MODEL     optional: a model to try first.
 *   GEMINI_FALLBACK_MODELS  optional, comma-separated: the model order (see modelOrder()). A model that is
 *                    busy (503), too slow, gone (404) or used up on every key (429) hands over to the next.
 *
 * Order of tries: the first model on every key, then the next model on every key, … Thinking is kept
 * to the minimum each model accepts (speed; this work needs none). A 429 comes back as GeminiError
 * with `retryAfterSec` and `daily` (true when every key's DAY allowance is used up).
 */
const BASE = "https://generativelanguage.googleapis.com";

/** Every configured key, in order (duplicates and blanks dropped). */
function keys(): string[] {
  const raw = process.env.GEMINI_API_KEY ?? "";
  return [...new Set(raw.split(/[\s,]+/).map((k) => k.trim()).filter(Boolean))];
}

export function geminiConfigured(): boolean {
  return keys().length > 0;
}

/** The first model tried (recorded on a job; the answer may come from a later one). */
export function geminiModel(): string {
  return modelOrder()[0];
}

export class GeminiError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryAfterSec: number | null = null,
    public daily = false,
    /** Refused before anything was sent (every pair waiting out its minute): not a failed attempt. */
    public skipped = false
  ) {
    super(message);
  }
}

function keyAt(i: number): string {
  const k = keys()[i];
  if (!k) throw new GeminiError("Action items aren't set up yet (no Gemini API key on the server)", 503);
  return k;
}

/** When Google's free daily allowance resets: midnight Pacific time (08:00 UTC in winter, 07:00 in summer → use 08:00). */
export function nextQuotaReset(now = new Date()): Date {
  const r = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 5));
  if (r.getTime() <= now.getTime()) r.setUTCDate(r.getUTCDate() + 1);
  return r;
}

/**
 * Key × model pairs known to be out of allowance, and until when (per instance): skipped without a
 * request — so a used-up key costs nothing after Google said so once.
 */
const exhausted = new Map<string, { until: number; daily: boolean }>();
const pairKey = (k: number, model: string) => `${k}:${model}`;
const exhaustedEntry = (k: number, model: string) => {
  const e = exhausted.get(pairKey(k, model));
  return e && e.until > Date.now() ? e : null;
};
const isExhausted = (k: number, model: string) => exhaustedEntry(k, model) !== null;

/** Turn a failed response into a GeminiError with the retry hints Google sends. */
async function toError(res: Response): Promise<GeminiError> {
  let body: { error?: { message?: string; details?: { "@type"?: string; retryDelay?: string; violations?: { quotaId?: string }[] }[] } } = {};
  try {
    body = await res.json();
  } catch {
    /* not json */
  }
  const details = body.error?.details ?? [];
  const delay = details.find((d) => d["@type"]?.endsWith("RetryInfo"))?.retryDelay;
  const retryAfterSec = delay ? Math.ceil(parseFloat(delay)) || null : Number(res.headers.get("retry-after")) || null;
  const daily = details.some((d) => d.violations?.some((v) => /PerDay/i.test(v.quotaId ?? "")));
  const msg =
    res.status === 429
      ? daily
        ? "Today's free AI allowance is used up — it continues tomorrow"
        : "The free AI allowance is busy for a moment"
      : res.status === 400 && /API key/i.test(body.error?.message ?? "")
        ? "A Gemini API key on the server isn't valid"
        : body.error?.message || `The AI service answered ${res.status}`;
  return new GeminiError(msg, res.status, retryAfterSec, daily);
}

export type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } } | { file_data: { mime_type: string; file_uri: string } };

export interface GenerateOptions {
  system?: string;
  /** Ask for JSON back; with a schema Google enforces its shape. */
  json?: boolean;
  schema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
  /** Longest wait for ONE answer; a slower one is dropped and the next model / key is asked. */
  attemptMs?: number;
  /** Absolute time (ms since epoch) by which ALL attempts must be over — so a request always ends in time. */
  deadline?: number;
  /** Use only this key (index) — an uploaded file belongs to the project of the key that uploaded it. */
  keyIndex?: number;
  /** Start with this key (parallel calls spread over the keys); the others follow in turn. */
  startKey?: number;
  /** Ask other models first (a second opinion): these go last. */
  avoidModels?: string[];
  /** Never use the "lite" models: they mishear audio and make points up. Better to wait for a good one. */
  noLite?: boolean;
  /** Don't start another try with less time than this left (default 12 s — long jobs; quick answers pass ~2 s). */
  minLeftMs?: number;
  /** Told which model gave the answer. */
  onModel?: (model: string) => void;
}

/**
 * Models in the order they are tried. Default: the current Flash models (fast, good at Gujarati
 * audio), Flash-Lite last. GEMINI_MODEL goes first when set.
 */
export function modelOrder(): string[] {
  const list = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.5-flash,gemini-3.6-flash,gemini-3.7-flash,gemini-3.5-flash-lite,gemini-3.8-flash,gemini-3.1-flash-lite").split(",").map((s) => s.trim()).filter(Boolean);
  const main = process.env.GEMINI_MODEL?.trim();
  return [...new Set(main ? [main, ...list] : list)];
}

/**
 * Models that just answered "busy" (503) or too slowly, and until when (per instance): the next calls
 * — e.g. the other parts running in parallel — go to the next model at once instead of waiting too.
 */
const busy = new Map<string, number>();
/** Models Google doesn't offer to these keys (404): skipped for the day. */
const missing = new Map<string, number>();
/**
 * Per model, the lightest thinking it accepts: "minimal" → a zero budget → "low" → its default.
 * Measured: 20 minutes of audio answers in ~6 s with minimal thinking and not within 150 s with
 * "low" — thinking is what made parts time out.
 */
type Think = "minimal" | "budget0" | "low" | null;
const thinkLevel = new Map<string, Think>();
const lighter = (t: Think, msg: string): Think | undefined => (t === "minimal" ? (/thinking/i.test(msg) ? "budget0" : undefined) : t === "budget0" ? "low" : t === "low" && /thinking/i.test(msg) ? null : undefined);

/**
 * One generateContent call; returns the text of the first candidate. Models are tried in order — a
 * model that is busy right now is moved to the end — and every key per model: a key out of allowance
 * (429) moves to the next key; busy (503) or too slow moves straight to the next model; a model that
 * isn't offered (404) is skipped. No waiting between tries: the first model that answers wins.
 */
export async function generate(parts: GeminiPart[], opts: GenerateOptions = {}): Promise<string> {
  const now = Date.now();
  const order = modelOrder();
  const good = opts.noLite ? order.filter((m) => !/lite/i.test(m)) : order;
  const all = (good.length ? good : order).filter((m) => (missing.get(m) ?? 0) <= now);
  const ready = [...all.filter((m) => (busy.get(m) ?? 0) <= now), ...all.filter((m) => (busy.get(m) ?? 0) > now)];
  const avoid = new Set(opts.avoidModels ?? []);
  const models = [...ready.filter((m) => !avoid.has(m)), ...ready.filter((m) => avoid.has(m))];
  const n = keys().length;
  if (!n) throw new GeminiError("Action items aren't set up yet (no Gemini API key on the server)", 503);
  const keyList = opts.keyIndex != null ? [opts.keyIndex] : Array.from({ length: n }, (_, i) => ((opts.startKey ?? 0) + i) % n);
  const deadline = opts.deadline ?? Date.now() + (opts.attemptMs ?? 120_000);
  let last: unknown = null;
  let allDaily = true;
  // Pairs skipped for a MINUTE limit only: soonest one back (so "nothing tried" isn't mistaken for the day being used up).
  let minuteSkipUntil: number | null = null;
  for (const model of models) {
    for (const k of keyList) {
      const skip = exhaustedEntry(k, model);
      if (skip) {
        if (!skip.daily) minuteSkipUntil = Math.min(minuteSkipUntil ?? Infinity, skip.until);
        continue;
      }
      const left = deadline - Date.now();
      // Not enough time left for a real answer: give up now (the caller retries later) rather than be cut off.
      if (left < (opts.minLeftMs ?? 12_000)) throw last instanceof GeminiError ? last : new GeminiError("The AI is slow right now", 504);
      try {
        const text = await generateWith(model, k, parts, { ...opts, attemptMs: Math.min(opts.attemptMs ?? 120_000, left - 2000) });
        opts.onModel?.(model);
        return text;
      } catch (e) {
        last = e;
        if (!(e instanceof GeminiError) || ![429, 404, 500, 502, 503, 504].includes(e.status)) throw e;
        if (e.status === 429) {
          // This key's allowance for this model: skipped until it resets (the day) or for the wait Google gives (the minute).
          if (exhausted.size > 200) exhausted.clear();
          exhausted.set(pairKey(k, model), { until: e.daily ? nextQuotaReset().getTime() : Date.now() + Math.max(20, e.retryAfterSec ?? 60) * 1000, daily: e.daily });
          if (!e.daily) allDaily = false;
          continue; // next key, same model
        }
        allDaily = false;
        if (e.status === 404) missing.set(model, nextQuotaReset().getTime());
        // A bad answer (cut off, unreadable) is that answer's luck, not a busy model: next model without marking it.
        else if (e.status !== 502) busy.set(model, Date.now() + 3 * 60_000);
        break; // next model
      }
    }
  }
  // Nothing tried (or only day-exhausted pairs), but some pair is only waiting out a per-minute limit: a short wait, not the day.
  if (minuteSkipUntil !== null && (last === null || (last instanceof GeminiError && last.status === 429 && last.daily))) {
    throw new GeminiError("The free AI allowance is busy for a moment", 429, Math.max(1, Math.ceil((minuteSkipUntil - Date.now()) / 1000)), false, last === null);
  }
  // Nothing was even tried (every pair known to be used up for the day), or every key's DAY allowance is gone.
  if (last === null || (allDaily && last instanceof GeminiError && last.status === 429)) {
    throw new GeminiError("Today's free AI allowance is used up — it continues after it resets (1:30 pm India time)", 429, Math.ceil((nextQuotaReset().getTime() - Date.now()) / 1000), true);
  }
  throw last;
}

async function generateWith(model: string, k: number, parts: GeminiPart[], opts: GenerateOptions): Promise<string> {
  for (;;) {
    const level = thinkLevel.has(model) ? thinkLevel.get(model)! : "minimal";
    try {
      return await generateOnce(model, k, parts, opts, level);
    } catch (e) {
      // "Thinking level MINIMAL is not supported for this model": step to the next lightest (remembered).
      const next = e instanceof GeminiError && e.status === 400 ? lighter(level, e.message) : undefined;
      if (next !== undefined) {
        thinkLevel.set(model, next);
        continue;
      }
      throw e;
    }
  }
}

async function generateOnce(model: string, k: number, parts: GeminiPart[], opts: GenerateOptions, level: Think): Promise<string> {
  const generationConfig: Record<string, unknown> = {
    temperature: opts.temperature ?? 0.2,
    maxOutputTokens: opts.maxOutputTokens ?? 8192,
  };
  if (opts.json) generationConfig.responseMimeType = "application/json";
  if (opts.schema) generationConfig.responseSchema = opts.schema;
  // Thinking only costs time and allowance for this work: as little as the model allows.
  if (/2\.5/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: /pro/.test(model) ? 128 : 0 };
  else if (level === "budget0") generationConfig.thinkingConfig = { thinkingBudget: 0 };
  else if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
  const apiKey = keyAt(k);
  let res: Response;
  try {
    res = await fetch(`${BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        ...(opts.system ? { systemInstruction: { parts: [{ text: opts.system }] } } : {}),
        contents: [{ role: "user", parts }],
        generationConfig,
      }),
      signal: AbortSignal.timeout(opts.attemptMs ?? 120_000),
    });
  } catch (e) {
    // Timed out or the connection dropped: Google was slow, not wrong — the next model is asked.
    const name = (e as { name?: string } | null)?.name;
    throw new GeminiError(name === "TimeoutError" || name === "AbortError" ? "The AI took too long to answer" : "Couldn't reach the AI service", 504);
  }
  if (!res.ok) throw await toError(res);
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };
  if (j.promptFeedback?.blockReason) throw new GeminiError(`The AI declined this audio (${j.promptFeedback.blockReason})`, 422);
  const c = j.candidates?.[0];
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? "").join("");
  if (!text && c?.finishReason && c.finishReason !== "STOP") throw new GeminiError(`The AI stopped early (${c.finishReason})`, 502);
  // A JSON answer cut off (a model that got stuck repeating itself) or unreadable: the next model is asked.
  if (opts.json && parseJson(text) === undefined) throw new GeminiError("The AI's answer was cut off", 502);
  return text;
}

/** generate() + JSON.parse, tolerating a ```json fence. */
export async function generateJson<T>(parts: GeminiPart[], opts: GenerateOptions = {}): Promise<T> {
  const out = parseJson(await generate(parts, { ...opts, json: true }));
  if (out === undefined) throw new GeminiError("The AI's answer couldn't be read", 502);
  return out as T;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, ""));
  } catch {
    return undefined;
  }
}

/**
 * Upload bytes to the Files API (free; kept 48 h by Google) for audio too large to send inline
 * (> ~14 MB). The file belongs to the project of the key used: pass the returned `keyIndex` to
 * generate() and deleteFile().
 */
export async function uploadFile(bytes: Uint8Array, mime: string, displayName: string, startKey = 0): Promise<{ uri: string; name: string; keyIndex: number }> {
  // The first key (from startKey) with some model still in allowance — the generate call that follows needs it.
  const n = keys().length;
  const order = Array.from({ length: n }, (_, i) => (startKey + i) % n);
  const k = order.find((i) => modelOrder().some((m) => !isExhausted(i, m))) ?? order[0] ?? 0;
  const apiKey = keyAt(k);
  const start = await fetch(`${BASE}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.length),
      "X-Goog-Upload-Header-Content-Type": mime,
      "content-type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: displayName.slice(0, 120) } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!start.ok) throw await toError(start);
  const url = start.headers.get("x-goog-upload-url");
  if (!url) throw new GeminiError("The AI service didn't accept the audio upload", 502);
  const up = await fetch(url, {
    method: "POST",
    headers: { "X-Goog-Upload-Command": "upload, finalize", "X-Goog-Upload-Offset": "0", "content-length": String(bytes.length) },
    body: bytes as unknown as BodyInit,
    signal: AbortSignal.timeout(180_000),
  });
  if (!up.ok) throw await toError(up);
  const j = (await up.json()) as { file?: { uri?: string; name?: string; state?: string } };
  if (!j.file?.uri || !j.file.name) throw new GeminiError("The AI service didn't accept the audio upload", 502);
  // Audio is usually ACTIVE at once; give a processing file a few seconds.
  let state = j.file.state;
  for (let i = 0; state === "PROCESSING" && i < 15; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const s = await fetch(`${BASE}/v1beta/${j.file.name}`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(15_000) });
    state = s.ok ? ((await s.json()) as { state?: string }).state : state;
  }
  if (state === "FAILED") throw new GeminiError("The AI service couldn't read the audio", 422);
  return { uri: j.file.uri, name: j.file.name, keyIndex: k };
}

export async function deleteFile(name: string, keyIndex = 0): Promise<void> {
  const apiKey = keys()[keyIndex];
  if (!apiKey) return;
  await fetch(`${BASE}/v1beta/${name}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
}
