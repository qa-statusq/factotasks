/**
 * A tiny stand-in for the supabase-js query builder.
 *
 * Every `sb.from(table)` / `sb.rpc(name, args)` call is recorded with the chain
 * of builder methods applied to it (select, eq, in, update, maybeSingle, ...).
 * Awaiting the chain asks `handler` for the response, so a test answers each
 * query by looking at what was asked — no real database, no network.
 */
export type Op = [name: string, args: unknown[]];

export interface Call {
  table?: string;
  rpc?: string;
  args?: unknown;
  ops: Op[];
}

export interface Resp {
  data?: unknown;
  error?: unknown;
  count?: number | null;
}

export type Handler = (call: Call) => Resp | undefined | Promise<Resp | undefined>;

/** The first op of a call (select / insert / update / delete / upsert). */
export const verb = (c: Call) => c.ops[0]?.[0];
/** Argument list of the first op named `name`, if any. */
export const opArgs = (c: Call, name: string) => c.ops.find((o) => o[0] === name)?.[1];
/** Whether the chain applied `.name(...args)` (args compared loosely by JSON). */
export const has = (c: Call, name: string, ...args: unknown[]) =>
  c.ops.some((o) => o[0] === name && args.every((a, i) => JSON.stringify(o[1][i]) === JSON.stringify(a)));

export function fakeSupabase(handler: Handler = () => undefined) {
  const calls: Call[] = [];
  const builder = (call: Call): unknown => {
    const proxy: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") {
            return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve()
                .then(() => handler(call))
                .then((r) => ({ data: null, error: null, count: null, ...(r ?? {}) }))
                .then(resolve, reject);
          }
          return (...args: unknown[]) => {
            call.ops.push([String(prop), args]);
            return proxy;
          };
        },
      },
    );
    return proxy;
  };
  const client = {
    from(table: string) {
      const call: Call = { table, ops: [] };
      calls.push(call);
      return builder(call);
    },
    rpc(name: string, args?: unknown) {
      const call: Call = { rpc: name, args, ops: [] };
      calls.push(call);
      return builder(call);
    },
  };
  return { client, calls };
}
