import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, opArgs, verb, type Handler } from "../helpers/fake-supabase";

const s = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, role: "admin", video: "rec-file" as string | null, later: [] as (() => unknown)[] }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (f: () => unknown) => void s.later.push(f) }));
vi.mock("@/lib/supabase", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase")>()), getSupabase: () => s.sb!.client }));
vi.mock("@/lib/guard", () => ({ requireAccessUser: async () => ({ uid: "u1", role: s.role }) }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: async () => null }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock("@/lib/recordings", async (orig) => ({ ...(await orig<typeof import("@/lib/recordings")>()), loadRecording: async () => ({ status: "ready", duration_sec: 600, mime: "video/webm", drive_file_id: s.video, meeting: { title: "Weekly" } }) }));
const drive = vi.hoisted(() => ({ uploadBytes: vi.fn(async (..._a: unknown[]) => "file-1"), deleteFile: vi.fn(async (_id: string) => "deleted"), ensureFolder: vi.fn(async () => "folder") }));
vi.mock("@/lib/google-drive", () => drive);

import { DELETE, GET, POST } from "@/app/api/recordings/[id]/clips/route";
import { liveClip, removeEndedClips } from "@/lib/clips";
import { hashToken, newToken } from "@/lib/share-links";

const ID = "2b0c1c1e-1111-4222-8333-444455556666";
const at = { params: Promise.resolve({ id: ID }) };
const clip = readFileSync(join(__dirname, "../fixtures/fragmented.mp4"));
const url = `http://localhost/api/recordings/${ID}/clips`;
const post = (ask: unknown, body: Uint8Array = clip, type = "video/mp4") => POST(new NextRequest(url, { method: "POST", headers: { "content-type": type, "x-clip": encodeURIComponent(JSON.stringify(ask)) }, body: new Uint8Array(body) }), at);
const ask = { title: "The decision", from: 10, to: 70, days: 30 };
const withDb = (h: Handler) => (s.sb = fakeSupabase(h));
const row = { id: "c1", title: "The decision", from_sec: "10", to_sec: "70", created_at: "", expires_at: null, views: 0, last_viewed_at: null };

beforeEach(() => {
  s.role = "admin";
  s.video = "rec-file";
  s.later = [];
  Object.values(drive).forEach((f) => f.mockClear());
  withDb((c) => (verb(c) === "insert" ? { data: row } : { data: [], count: 0 }));
});

describe("making a public link", () => {
  it("saves the part as its own ordinary file and stores only the link's hash", async () => {
    const res = await post(ask);
    expect(res.status).toBe(200);
    const { path } = (await res.json()) as { path: string };
    const token = path.replace("/share/clip/", "");
    const saved = opArgs(s.sb!.calls.find((c) => verb(c) === "insert")!, "insert")![0] as Record<string, unknown>;
    expect(saved).toMatchObject({ recording_id: ID, drive_file_id: "file-1", token_hash: hashToken(token), from_sec: 10, to_sec: 70 });
    expect(JSON.stringify(saved)).not.toContain(token);
    expect(Date.parse(saved.expires_at as string) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const bytes = drive.uploadBytes.mock.calls[0][2] as Uint8Array;
    expect(Buffer.from(bytes).includes(Buffer.from("moof"))).toBe(false);
  });
  it("is for admins only: nothing is read or saved for a member", async () => {
    s.role = "member";
    for (const r of [await post(ask), await GET(new NextRequest(url), at), await DELETE(new NextRequest(`${url}?clip=${ID}`), at)]) expect(r.status).toBe(403);
    expect(s.sb!.calls).toHaveLength(0);
    expect(drive.uploadBytes).not.toHaveBeenCalled();
  });
  it("refuses a bad part, a wrong kind of file and bytes that aren't a video", async () => {
    expect((await post({ ...ask, to: 700 })).status).toBe(400);
    expect((await post(ask, clip, "text/html")).status).toBe(400);
    expect((await post(ask, new Uint8Array(5000))).status).toBe(400);
    expect(drive.uploadBytes).not.toHaveBeenCalled();
  });
  it("says the database update is needed before 071, saving nothing", async () => {
    withDb(() => ({ error: { code: "PGRST205", message: "Could not find the table 'public.recording_clips' in the schema cache" } }));
    const res = await post(ask);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain("071");
    expect(drive.uploadBytes).not.toHaveBeenCalled();
    expect(await removeEndedClips()).toBe(0);
  });
  it("removes the file again when the row can't be saved", async () => {
    withDb((c) => (verb(c) === "insert" ? { error: { message: "boom" } } : { count: 0 }));
    expect((await post(ask)).status).toBe(500);
    for (const f of s.later) await f();
    expect(drive.deleteFile).toHaveBeenCalledWith("file-1");
  });
});

describe("a public link to the whole recording", () => {
  const whole = { title: "Weekly meeting", whole: true, days: 7 };
  const ask072 = () => POST(new NextRequest(url, { method: "POST", headers: { "x-clip": encodeURIComponent(JSON.stringify(whole)) } }), at);
  const noColumn = { error: { code: "PGRST204", message: "Could not find the 'whole' column of 'recording_clips' in the schema cache" } };
  it("copies nothing and never puts the recording's own file on the row", async () => {
    const res = await ask072();
    expect(res.status).toBe(200);
    const saved = opArgs(s.sb!.calls.find((c) => verb(c) === "insert")!, "insert")![0] as Record<string, unknown>;
    expect(saved).toMatchObject({ whole: true, from_sec: 0, to_sec: 600, mime: "video/webm" });
    expect(JSON.stringify(saved)).not.toContain("rec-file");
    expect(drive.uploadBytes).not.toHaveBeenCalled();
  });
  it("is refused to members, once the video is gone, and before 072", async () => {
    s.role = "member";
    expect((await ask072()).status).toBe(403);
    s.role = "admin";
    s.video = null;
    expect((await ask072()).status).toBe(410);
    s.video = "rec-file";
    withDb((c) => (verb(c) === "insert" ? noColumn : { count: 0 }));
    const res = await ask072();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain("072");
  });
  it("still lists the links before 072 and says whole ones aren't ready", async () => {
    withDb((c) => (String(opArgs(c, "select")?.[0]).includes("whole") ? { error: { code: "42703", message: "column recording_clips.whole does not exist" } } : { data: [row] }));
    expect(await (await GET(new NextRequest(url), at)).json()).toMatchObject({ whole_ready: false, clips: [{ id: "c1", whole: false }] });
  });
  it("turning it off deletes no file", async () => {
    withDb(() => ({ data: { title: "x", drive_file_id: null } }));
    expect((await DELETE(new NextRequest(`${url}?clip=${ID}`), at)).status).toBe(200);
    for (const f of s.later) await f();
    expect(drive.deleteFile).not.toHaveBeenCalled();
  });
});

describe("a link's life", () => {
  const token = newToken();
  const live = { ...row, mime: "video/mp4", size_bytes: 10, drive_file_id: "f", revoked_at: null, recording: { created_at: "2026-12-01T00:00:00Z", meeting: { held_at: "2026-12-01T05:00:00Z" } } };
  it("opens while it is on, and not once ended, turned off or without its file", async () => {
    withDb(() => ({ data: live }));
    expect(await liveClip(token)).toMatchObject({ title: "The decision", seconds: 60, heldAt: "2026-12-01T05:00:00Z" });
    for (const off of [{ revoked_at: "2026-12-02T00:00:00Z" }, { expires_at: "2020-01-01T00:00:00Z" }, { drive_file_id: null }]) {
      withDb(() => ({ data: { ...live, ...off } }));
      expect(await liveClip(token)).toBeNull();
    }
    expect(await liveClip("../etc")).toBeNull();
  });
  it("a part whose file is gone never falls back to the recording", async () => {
    const recording = { id: ID, status: "ready", mime: "video/webm", size_bytes: 99, drive_file_id: "rec-file", created_at: "2026-12-01T00:00:00Z", meeting: null };
    withDb(() => ({ data: { ...live, whole: false, drive_file_id: null, recording } }));
    expect(await liveClip(token)).toBeNull();
    const whole = { ...live, whole: true, drive_file_id: null, recording };
    withDb(() => ({ data: whole }));
    expect(await liveClip(token)).toMatchObject({ wholeOf: ID, fileId: "rec-file", size: 99 });
    for (const off of [{ revoked_at: "2026-12-02T00:00:00Z" }, { expires_at: "2020-01-01T00:00:00Z" }, { recording: { ...recording, drive_file_id: null } }, { recording: null }]) {
      withDb(() => ({ data: { ...whole, ...off } }));
      expect(await liveClip(token)).toBeNull();
    }
  });
  it("turning it off stops the link first, then deletes the file", async () => {
    withDb((c) => (has(c, "is", "revoked_at", null) ? { data: { title: "x", drive_file_id: "f" } } : {}));
    expect((await DELETE(new NextRequest(`${url}?clip=${ID}`), at)).status).toBe(200);
    expect(drive.deleteFile).not.toHaveBeenCalled();
    for (const f of s.later) await f();
    expect(drive.deleteFile).toHaveBeenCalledWith("f");
  });
});
