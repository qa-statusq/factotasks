/**
 * Google Gemini (AI Studio API keys — the free tier works) for meeting action items and the MOM
 * mail. Server-only: the keys never reach a browser. Plain REST, no SDK.
 *
 *   GEMINI_API_KEY   required: one key, or several separated by commas (secret FACTOTASKS_GEMINI_API_KEY).
 *                    Google's free allowance is PER PROJECT and per model, so keys from DIFFERENT Google
 *                    Cloud projects add up: a key whose allowance is used up is skipped for the next one.
 *   GEMINI_MODEL     optional, default "gemini-flash-latest" (Google's alias for its current Flash)
 *   GEMINI_FALLBACK_MODELS  optional, comma-separated; tried in turn when the main model is busy (503),
 *                    gone (404) or used up on every key (429). Default: stronger Flash models first, Flash-Lite last.
 *
 * Order of tries: the best model on every key, then the next model on every key, … A 429 comes back
 * as GeminiError with `retryAfterSec` and `daily` (true when every key's DAY allowance is used up).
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

export function geminiModel(): string {
  return (process.env.GEMINI_MODEL || "gemini-flash-latest").trim();
}

export class GeminiError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryAfterSec: number | null = null,
    public daily = false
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
const exhausted = new Map<string, number>();
const pairKey = (k: number, model: string) => `${k}:${model}`;
const isExhausted = (k: number, model: string) => (exhausted.get(pairKey(k, model)) ?? 0) > Date.now();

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
  timeoutMs?: number;
  /** Absolute time (ms since epoch) by which ALL attempts must be over — so a request always ends in time. */
  deadline?: number;
  /** Use only this key (index) — an uploaded file belongs to the project of the key that uploaded it. */
  keyIndex?: number;
}

export function fallbackModels(): string[] {
  return (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.5-flash,gemini-flash-lite-latest").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * One generateContent call; returns the text of the first candidate. Tries the best model on every
 * key, then the next model: a key out of allowance (429) moves to the next key; a busy model (503)
 * gets one short second try, then the next; a model that isn't offered (404) is skipped.
 */
export async function generate(parts: GeminiPart[], opts: GenerateOptions = {}): Promise<string> {
  const models = [geminiModel(), ...fallbackModels().filter((m) => m !== geminiModel())];
  const keyList = opts.keyIndex != null ? [opts.keyIndex] : keys().map((_, i) => i);
  if (!keyList.length) throw new GeminiError("Action items aren't set up yet (no Gemini API key on the server)", 503);
  const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? 240_000);
  let last: unknown = null;
  let allDaily = true;
  for (const [n, model] of models.entries()) {
    let busyRetried = false;
    for (let ki = 0; ki < keyList.length; ki++) {
      const k = keyList[ki];
      if (isExhausted(k, model)) continue;
      const left = deadline - Date.now();
      // Not enough time left for a real answer: give up now (the caller retries later) rather than be cut off.
      if (left < 15_000) throw last instanceof GeminiError ? last : new GeminiError("The AI is slow right now — it will try again", 504);
      try {
        return await generateWith(model, k, parts, { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? 240_000, left) });
      } catch (e) {
        last = e;
        if (!(e instanceof GeminiError) || ![429, 404, 500, 503, 504].includes(e.status)) throw e;
        if (e.status === 429) {
          // This key's allowance for this model: skipped until it resets (the day) or for the wait Google gives (the minute).
          exhausted.set(pairKey(k, model), e.daily ? nextQuotaReset().getTime() : Date.now() + Math.max(20, e.retryAfterSec ?? 60) * 1000);
          if (exhausted.size > 200) exhausted.clear();
          if (!e.daily) allDaily = false;
          continue; // next key, same model
        }
        allDaily = false;
        if (e.status === 404) break; // the model isn't offered: next model
        // Busy / slow: the main model gets ONE short second try (same key), then the next model.
        if (n === 0 && !busyRetried && e.status !== 504) {
          busyRetried = true;
          await new Promise((r) => setTimeout(r, 4000));
          ki--;
          continue;
        }
        break;
      }
    }
  }
  // Nothing was even tried (every pair known to be used up), or every key's DAY allowance is gone.
  if (last === null || (allDaily && last instanceof GeminiError && last.status === 429)) {
    throw new GeminiError("Today's free AI allowance is used up — it continues after it resets (1:30 pm India time)", 429, Math.ceil((nextQuotaReset().getTime() - Date.now()) / 1000), true);
  }
  throw last;
}

async function generateWith(model: string, k: number, parts: GeminiPart[], opts: GenerateOptions): Promise<string> {
  const generationConfig: Record<string, unknown> = {
    temperature: opts.temperature ?? 0.2,
    maxOutputTokens: opts.maxOutputTokens ?? 32_768,
  };
  if (opts.json) generationConfig.responseMimeType = "application/json";
  if (opts.schema) generationConfig.responseSchema = opts.schema;
  // 2.5-series models "think" by default, which only costs time and allowance for this work.
  if (/2\.5/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: /pro/.test(model) ? 128 : 0 };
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
      signal: AbortSignal.timeout(opts.timeoutMs ?? 240_000),
    });
  } catch (e) {
    // Timed out or the connection dropped: Google was slow, not wrong — the caller tries again later.
    const name = (e as { name?: string } | null)?.name;
    throw new GeminiError(name === "TimeoutError" || name === "AbortError" ? "The AI took too long to answer — it will try again" : "Couldn't reach the AI service — it will try again", 504);
  }
  if (!res.ok) throw await toError(res);
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };
  if (j.promptFeedback?.blockReason) throw new GeminiError(`The AI declined this audio (${j.promptFeedback.blockReason})`, 422);
  const c = j.candidates?.[0];
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? "").join("");
  if (!text && c?.finishReason && c.finishReason !== "STOP") throw new GeminiError(`The AI stopped early (${c.finishReason})`, 502);
  return text;
}

/** generate() + JSON.parse, tolerating a ```json fence. */
export async function generateJson<T>(parts: GeminiPart[], opts: GenerateOptions = {}): Promise<T> {
  const raw = await generate(parts, { ...opts, json: true });
  const s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(s) as T;
  } catch {
    throw new GeminiError("The AI's answer couldn't be read — try again", 502);
  }
}

/**
 * Upload bytes to the Files API (free; kept 48 h by Google) for audio too large to send inline
 * (> ~14 MB). The file belongs to the project of the key used: pass the returned `keyIndex` to
 * generate() and deleteFile().
 */
export async function uploadFile(bytes: Uint8Array, mime: string, displayName: string): Promise<{ uri: string; name: string; keyIndex: number }> {
  // The first key not known to be used up on the main model (the generate call that follows needs it).
  const all = keys().map((_, i) => i);
  const k = all.find((i) => !isExhausted(i, geminiModel())) ?? 0;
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
