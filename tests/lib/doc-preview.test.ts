import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has } from "../helpers/fake-supabase";

const env = vi.hoisted(() => ({ sb: null as null | { client: unknown; calls: unknown[] } }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => env.sb!.client }));
vi.mock("@/lib/google-drive", () => ({
  ensureFolder: vi.fn(async () => "folder-previews"),
  convertToPdf: vi.fn(async () => ({ id: "pdf-new", size: 4321 })),
  fileSize: vi.fn(async () => 1234),
}));

import { PREVIEWS_FOLDER, isOfficeDoc, officePreview } from "@/lib/doc-preview";
import { convertToPdf, ensureFolder, fileSize } from "@/lib/google-drive";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const att = (extra: Record<string, unknown> = {}) => ({ id: `att-${Math.random()}`, mime: DOCX, file_name: "Spec v2.final.docx", drive_file_id: "drv-1", ...extra });

beforeEach(() => {
  env.sb = fakeSupabase();
  vi.mocked(convertToPdf).mockClear();
  vi.mocked(fileSize).mockClear();
  vi.mocked(ensureFolder).mockClear();
});

describe("isOfficeDoc", () => {
  it.each([
    [DOCX, true],
    ["application/msword", true],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", true],
    ["application/vnd.ms-excel", true],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", true],
    ["application/vnd.ms-powerpoint", true],
    ["application/pdf", false],
    ["text/csv", false],
    ["", false],
  ])("%s -> %s", (mime, ok) => {
    expect(isOfficeDoc(mime)).toBe(ok);
  });

  // Was a bug (fixed): isOfficeDoc uses `mime in GOOGLE_TYPE`, so inherited Object.prototype
  // keys count as office types; officePreview would then hand a function to convertToPdf.
  it("Object.prototype keys are not office types", () => {
    for (const k of ["toString", "constructor", "__proto__", "hasOwnProperty"]) expect(isOfficeDoc(k)).toBe(false);
  });
});

describe("officePreview", () => {
  it("converts the first time, names it without the extension, and remembers it", async () => {
    const a = att();
    expect(await officePreview("task_attachments", a)).toEqual({ id: "pdf-new", size: 4321 });
    expect(ensureFolder).toHaveBeenCalledWith(PREVIEWS_FOLDER);
    expect(convertToPdf).toHaveBeenCalledWith("drv-1", "application/vnd.google-apps.document", "Spec v2.final", "folder-previews");
    const upd = (env.sb!.calls as Parameters<typeof has>[0][])[0];
    expect(upd.table).toBe("task_attachments");
    expect(upd.ops[0]).toEqual(["update", [{ preview_file_id: "pdf-new" }]]);
    expect(has(upd, "eq", "id", a.id)).toBe(true);
  });

  it("reuses a kept preview, asking its size once", async () => {
    const a = att({ preview_file_id: "pdf-kept" });
    expect(await officePreview("meeting_attachments", a)).toEqual({ id: "pdf-kept", size: 1234 });
    expect(await officePreview("meeting_attachments", a)).toEqual({ id: "pdf-kept", size: 1234 });
    expect(fileSize).toHaveBeenCalledTimes(1);
    expect(convertToPdf).not.toHaveBeenCalled();
  });

  it("makes the preview again when the kept one is gone", async () => {
    vi.mocked(fileSize).mockRejectedValueOnce(new Error("404"));
    const a = att({ preview_file_id: "pdf-deleted" });
    expect(await officePreview("task_attachments", a)).toEqual({ id: "pdf-new", size: 4321 });
    expect(convertToPdf).toHaveBeenCalledTimes(1);
  });

  it("two viewers opening the same file share one conversion", async () => {
    let release!: (v: { id: string; size: number }) => void;
    vi.mocked(convertToPdf).mockImplementationOnce(() => new Promise((r) => (release = r)));
    const a = att();
    const p1 = officePreview("task_attachments", a);
    const p2 = officePreview("task_attachments", a);
    await new Promise((r) => setTimeout(r, 0));
    release({ id: "pdf-shared", size: 9 });
    expect(await p1).toEqual({ id: "pdf-shared", size: 9 });
    expect(await p2).toEqual({ id: "pdf-shared", size: 9 });
    expect(convertToPdf).toHaveBeenCalledTimes(1);
  });

  it("a document too large for Google to export: a quiet refusal, not converted again on every open", async () => {
    vi.mocked(convertToPdf).mockRejectedValueOnce(Object.assign(new Error("Making the preview failed (403): This file is too large to be exported."), { status: 403 }));
    const a = { ...att(), id: "att-big" };
    await expect(officePreview("task_attachments", a)).rejects.toMatchObject({ quiet: true });
    await expect(officePreview("task_attachments", a)).rejects.toMatchObject({ quiet: true });
    expect(convertToPdf).toHaveBeenCalledTimes(1);
  });

  it("a failed conversion is not cached: the next view tries again", async () => {
    vi.mocked(convertToPdf).mockRejectedValueOnce(new Error("drive down"));
    const a = att();
    await expect(officePreview("task_attachments", a)).rejects.toThrow("drive down");
    expect(await officePreview("task_attachments", a)).toEqual({ id: "pdf-new", size: 4321 });
  });
});
