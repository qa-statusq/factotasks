import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, opArgs, type Call } from "../helpers/fake-supabase";

const st = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, status: vi.fn(), chunk: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => st.sb!.client }));
vi.mock("@/lib/google-drive", async (orig) => ({ ...(await orig<typeof import("@/lib/google-drive")>()), uploadStatus: st.status, uploadChunk: st.chunk }));

let calls: Call[];
let row: Record<string, unknown>;
const sweep = async () => {
  vi.resetModules(); // the once-a-minute mark
  await (await import("@/lib/recording-uploads")).expireStaleUploads();
};
const did = (op: string) => calls.filter((c) => c.table === "meeting_recordings" && c.ops[0]?.[0] === op);
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  calls = [];
  st.status.mockReset();
  st.chunk.mockReset();
  row = { id: "r1", meeting_id: "m1", status: "uploading", upload_uri: "https://up.test/1", size_bytes: 0, duration_sec: null, updated_at: new Date(Date.now() - 2 * 3600_000).toISOString(), created_at: new Date().toISOString() };
  st.sb = fakeSupabase((c) => {
    calls.push(c);
    return c.ops.some(([op]) => op === "limit") ? { data: [row] } : { data: c.ops[0]?.[0] === "update" ? [{ id: "r1" }] : row };
  });
});

describe("tidying uploads nobody feeds any more", () => {
  it("looks only at rows idle for over an hour, whatever their size says", async () => {
    st.status.mockResolvedValue({ done: false, received: 0 });
    await sweep();
    const q = calls.find((c) => c.ops.some(([op]) => op === "limit"))!;
    expect(Date.now() - Date.parse(String(opArgs(q, "lt")?.[1]))).toBeGreaterThan(60 * 60_000);
    expect(q.ops.some(([op]) => op === "gt")).toBe(false);
  });
  it("a row saying 0 bytes whose sound did arrive is kept, not deleted", async () => {
    st.status.mockResolvedValue({ done: false, received: 786_432 });
    st.chunk.mockResolvedValue({ done: true, file: { id: "f1", size: "786432" } });
    await sweep();
    expect(did("delete")).toHaveLength(0);
    expect(opArgs(did("update")[0], "update")?.[0]).toMatchObject({ status: "ready", size_bytes: 786_432 });
  });
  it("really nothing arrived: the row goes", async () => {
    st.status.mockResolvedValue({ done: false, received: 0 });
    await sweep();
    expect(did("delete")).toHaveLength(1);
  });
  it("the storage is down: left alone now, given up after a week", async () => {
    st.status.mockRejectedValue(new Error("503"));
    await sweep();
    expect(did("update").length + did("delete").length).toBe(0);
    row.updated_at = new Date(Date.now() - 9 * 86_400_000).toISOString();
    await sweep();
    expect(opArgs(did("update")[0], "update")?.[0]).toMatchObject({ status: "failed" });
  });
});
