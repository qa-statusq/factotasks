import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A 429 the way Google sends it: a per-minute (or per-day) quota violation with a retry delay.
const quota429 = (perDay: boolean) =>
  new Response(
    JSON.stringify({
      error: {
        message: "quota",
        details: [
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" },
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: perDay ? "GenerateRequestsPerDayPerProjectPerModel" : "GenerateRequestsPerMinutePerProjectPerModel" }] },
        ],
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } },
  );

describe("generate: skipped key × model pairs", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("GEMINI_API_KEY", "k1");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "m1");
    vi.stubEnv("GEMINI_MODEL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("a pair skipped only for the minute is a short wait, not the day used up", async () => {
    const fetchMock = vi.fn(async () => quota429(false));
    vi.stubGlobal("fetch", fetchMock);
    const { generate, GeminiError } = await import("@/lib/gemini");
    await expect(generate([{ text: "hi" }])).rejects.toMatchObject({ status: 429, daily: false });
    // Second call: nothing is sent (the pair waits out its minute) and it still isn't a daily pause.
    const e = await generate([{ text: "hi" }]).catch((x) => x);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(e).toBeInstanceOf(GeminiError);
    expect(e.status).toBe(429);
    expect(e.daily).toBe(false);
    expect(e.retryAfterSec).toBeGreaterThan(0);
    expect(e.retryAfterSec).toBeLessThanOrEqual(30);
  });

  it("noLite: a lite model is never asked, even when the others are busy", async () => {
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "m1,m1-lite");
    const fetchMock = vi.fn(async () => quota429(false));
    vi.stubGlobal("fetch", fetchMock);
    const { generate } = await import("@/lib/gemini");
    await expect(generate([{ text: "hi" }], { noLite: true })).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a pair skipped for the day still pauses until the reset", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => quota429(true)));
    const { generate } = await import("@/lib/gemini");
    await expect(generate([{ text: "hi" }])).rejects.toMatchObject({ status: 429, daily: true });
    await expect(generate([{ text: "hi" }])).rejects.toMatchObject({ status: 429, daily: true });
  });
});
