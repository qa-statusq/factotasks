import { getSupabase } from "./supabase";
import { convertToPdf, ensureFolder, fileSize } from "./google-drive";

/**
 * Word, Excel and PowerPoint files can't be shown by a browser. The first time
 * one is opened the panel has Google convert it to a PDF (lib/google-drive
 * convertToPdf), keeps that PDF in the "Previews" folder and remembers it on
 * the attachment (preview_file_id, 036); every later view is that PDF, shown
 * like any PDF. The preview is deleted with its file.
 */
export const PREVIEWS_FOLDER = "Previews";

const GOOGLE_TYPE: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "application/vnd.google-apps.document",
  "application/msword": "application/vnd.google-apps.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "application/vnd.google-apps.spreadsheet",
  "application/vnd.ms-excel": "application/vnd.google-apps.spreadsheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "application/vnd.google-apps.presentation",
  "application/vnd.ms-powerpoint": "application/vnd.google-apps.presentation",
};
export const isOfficeDoc = (mime: string) => Object.hasOwn(GOOGLE_TYPE, mime);

/**
 * A document Google can't turn into a PDF (its PDF would be over Google's 10 MB export limit). Expected,
 * not a fault: the viewer offers the download. `quiet` keeps it out of the error log.
 */
export class PreviewUnavailable extends Error {
  readonly quiet = true;
}
/** Attachments found too large to preview on this instance: not converted again on every open. */
const tooLarge = new Set<string>();

/** Preview sizes, so serving a range doesn't ask Drive every time. */
const sizes = new Map<string, number>();
/** One conversion per file at a time on this instance (two viewers opening it share it). */
const running = new Map<string, Promise<{ id: string; size: number }>>();

/**
 * The PDF preview of an office attachment: the one made before, or made now.
 * `table` is task_attachments or meeting_attachments.
 */
export async function officePreview(table: "task_attachments" | "meeting_attachments" | "chat_attachments", att: { id: string; mime: string; file_name: string; drive_file_id: string; preview_file_id?: string | null }): Promise<{ id: string; size: number }> {
  if (att.preview_file_id) {
    const known = sizes.get(att.preview_file_id);
    if (known !== undefined) return { id: att.preview_file_id, size: known };
    try {
      const size = await fileSize(att.preview_file_id);
      sizes.set(att.preview_file_id, size);
      return { id: att.preview_file_id, size };
    } catch {
      // The kept preview is gone (removed by hand in Drive): make it again below.
    }
  }
  if (tooLarge.has(att.id)) throw new PreviewUnavailable("This document is too large to preview");
  let job = running.get(att.id);
  if (!job) {
    job = (async () => {
      const folder = await ensureFolder(PREVIEWS_FOLDER);
      const made = await convertToPdf(att.drive_file_id, GOOGLE_TYPE[att.mime], att.file_name.replace(/\.[^.]+$/, ""), folder).catch((e) => {
        // Google's refusal (DriveError 403 "This file is too large to be exported"): no use trying again.
        if ((e as { status?: number }).status === 403 && /too large/i.test((e as Error).message)) {
          tooLarge.add(att.id);
          throw new PreviewUnavailable("This document is too large to preview");
        }
        throw e;
      });
      await getSupabase().from(table).update({ preview_file_id: made.id }).eq("id", att.id);
      sizes.set(made.id, made.size);
      return made;
    })().finally(() => running.delete(att.id));
    running.set(att.id, job);
  }
  return job;
}
