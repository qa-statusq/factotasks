import { GeminiError, generateJson, modelOrder, type GeminiPart, type GenerateOptions } from "@/lib/gemini";

/**
 * A short answer someone is waiting for: each model gets a few seconds (they answer in ~1 s), and
 * if the first hasn't answered after `hedgeMs` a second model is asked at the same time — the
 * first good answer wins, so one busy or stuck model never holds the person up.
 */
export async function quickJson<T>(parts: GeminiPart[], opts: GenerateOptions, hedgeMs = 3500): Promise<T> {
  let settled = false;
  const first = generateJson<T>(parts, opts).finally(() => {
    settled = true;
  });
  const second = new Promise<T>((resolve, reject) =>
    setTimeout(() => {
      if (settled) return reject(new Error("not needed"));
      generateJson<T>(parts, { ...opts, avoidModels: [modelOrder()[0]], startKey: (opts.startKey ?? 0) + 1 }).then(resolve, reject);
    }, hedgeMs),
  );
  try {
    return await Promise.any([first, second]);
  } catch (e) {
    const errs = e instanceof AggregateError ? e.errors : [e];
    throw errs.find((x) => x instanceof GeminiError) ?? errs[0];
  }
}
